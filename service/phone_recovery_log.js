'use strict';
const {heldUntil} = require('./charge_hold');
const FIRST_DELAY = 5000;
const MAX_DELAY = 24 * 60 * 60 * 1000;

class PhoneRecoveryLog {
  constructor(store) {
    this.store = store;
    this.online = new Map();
    this.back = new Map();
    // All paths that restore normal operation publish one of these receipts.
    store.db.exec(`CREATE TRIGGER IF NOT EXISTS clear_resolved_phone_retries
      AFTER INSERT ON events WHEN NEW.type IN ('device.recovered','device.connection_verified','device.presence')
      AND EXISTS (SELECT 1 FROM devices WHERE id=json_extract(NEW.payload,'$.device_id')
                  AND kind='android' AND quarantined=0 AND health='ready' AND faults='{}')
      BEGIN
        DELETE FROM events WHERE type IN ('device.repair_started','device.repair_failed')
          AND json_extract(payload,'$.device_id')=json_extract(NEW.payload,'$.device_id');
      END`);
  }
  // The tries made while adb did not show the phone say nothing about it now that it is back: the next
  // one comes at once, not after a wait that had doubled all that time.
  seen(id, online) {
    if (online && this.online.get(id) === false) this.back.set(id, this.store.now());
    this.online.set(id, online);
  }
  schedule(id) {
    const db = this.store.db;
    let incident = db.prepare(`SELECT seq,created,type,json_extract(payload,'$.reason') reason FROM events
      WHERE json_extract(payload,'$.device_id')=? AND request_id IS NULL
      AND type IN ('device.quarantined','lease.expired','device.recovered') ORDER BY seq DESC LIMIT 1`).get(id);
    if (!incident || incident.type === 'device.recovered') {
      // An older isolation without a timestamp is already due.
      incident = {seq:0, created:0, reason:'DEVICE_QUARANTINED'};
    }
    const latest = db.prepare(`SELECT created,payload FROM events WHERE json_extract(payload,'$.device_id')=?
      AND seq>? AND type IN ('device.repair_started','device.repair_failed')
      AND json_extract(payload,'$.quarantine_seq')=? ORDER BY seq DESC LIMIT 1`).get(id, incident.seq, incident.seq);
    const prior = latest && JSON.parse(latest.payload);
    const next = prior?.next_retry_at ?? incident.created + FIRST_DELAY, back = this.back.get(id);
    const again = back > incident.created && !(latest?.created >= back);
    return {incident:incident.seq, reason:incident.reason || 'LEASE_EXPIRED', attempts:again ? 0 : prior?.attempt || 0,
      next:again ? Math.min(next, back + FIRST_DELAY) : next};
  }
  start(id, manual, schedule, extra = {}) {
    const attempt = schedule ? schedule.attempts + 1 : null;
    const delay = schedule ? Math.min(MAX_DELAY, FIRST_DELAY * 2 ** Math.min(attempt, 15)) : null;
    const entry = {device_id:id, manual, ...extra, attempt, quarantine_seq:schedule?.incident ?? null, delay_ms:delay,
      next_retry_at:delay === null ? null : this.store.now() + delay};
    this.store.event(null,'device.repair_started',entry);
    return entry;
  }
  failed(entry, code, next) {
    const next_retry_at = entry.delay_ms === null ? next : this.store.now() + entry.delay_ms;
    this.store.event(null,'device.repair_failed',{...entry, code, next_retry_at});
  }
  view(device, running, offlineRetry) {
    const isolated = Boolean(device.quarantined);
    const problem = isolated || device.health !== 'ready' || Object.keys(device.faults).length ||
      ['offline','unauthorized'].includes(device.connection_state) || device.last_error;
    if (!problem) return null;
    const schedule = isolated ? this.schedule(device.id) : null;
    const rows = this.store.db.prepare(`SELECT seq,created,type,payload FROM events WHERE json_extract(payload,'$.device_id')=?
      AND seq>coalesce((SELECT max(seq) FROM events WHERE json_extract(payload,'$.device_id')=? AND
        (type='device.recovered' OR (type='device.connection_verified' AND json_extract(payload,'$.healthy')=1))),0)
      AND type IN ('device.quarantined','unit.failed','lease.expired','device.repair_started','device.repair_failed','device.presence','device.connection_verified')
      AND (type!='lease.expired' OR request_id IS NULL) ORDER BY seq DESC LIMIT 50`).all(device.id,device.id);
    const history = rows.map(row => {
      const p = JSON.parse(row.payload);
      const diag = p.diagnostics && typeof p.diagnostics === 'object' ? p.diagnostics : null;
      const ui_labels = Array.isArray(p.ui_labels) ? p.ui_labels : (Array.isArray(diag?.ui_labels) ? diag.ui_labels : undefined);
      const http_status = p.http_status ?? diag?.http_status;
      const biz_code = p.biz_code ?? diag?.biz_code;
      return {seq:row.seq, at:row.created, type:row.type, code:p.code || p.reason ||
        (row.type==='lease.expired'?'LEASE_EXPIRED':row.type==='device.presence'?p.health:null),
        manual:p.manual, attempt:p.attempt, next_retry_at:p.next_retry_at,
        ...(ui_labels?.length ? {ui_labels} : {}),
        ...(http_status !== undefined && http_status !== null ? {http_status} : {}),
        ...(biz_code !== undefined && biz_code !== null ? {biz_code} : {})};
    });
    return {reason:schedule?.reason || (device.health==='disconnected'&&heldUntil(this.store.db,device.id,this.store.now())?'CHARGE_HOLD':null) ||
      device.last_error || Object.values(device.faults)[0] ||
      (device.connection_state==='unauthorized'?'ADB_AUTHORIZATION_REQUIRED':device.connection_state==='offline'?'PHONE_OFFLINE':device.health==='disconnected'?'PHONE_NOT_DETECTED':device.health),
      running, next_retry_at:running ? null : schedule?.next ?? offlineRetry, history};
  }
}
module.exports = {PhoneRecoveryLog};
