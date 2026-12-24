'use strict';
// Playbooks that do not touch a phone's screen: a web session (its stale lock: playbook_web.js), a rest, and three
// directive files under runtime/brain/ that others read and that all expire by themselves (directives.js):
//   standby.json       which standby covers for which phone      (service/pacer.js, config)
//   reroute.json       whose follows may move, and where to      (service/activity_reroute.js)
//   backpressure.json  which platform a collector should leave   (Loop 1 collectors)
const { readDirective, writeDirective, readPower } = require('./directives');
const { shouldParkAll, shouldShedNonCampaign } = require('./phone_power_fsm');
const { settledAway } = require('../../service/fleet_roles');
const { localDay, BAD_ACCOUNT_AUTH } = require('../watcher/common');
const { has, deviceById, sameFailureSince } = require('./playbook_phone');
const { detectProxyCollisions } = require('../watcher/phone_proxy');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const STANDBY_TTL = DAY;
const REROUTE_TTL = DAY;
const STALE_DM_MS = 72 * HOUR;
const TARGET_QUARANTINE_MS = 7 * DAY;
const BAD_TARGET = ['TARGET_ACCOUNT_RESTRICTED', 'XHS_ACCESS_RESTRICTED'];
const XHS = 'xiaohongshu';
const parse = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };
const fail = (code, extra = {}) => ({ ok: false, code, ...extra });

// ---- who can work ----
const pacingOf = (ctx, id) => (has(ctx.db, 'device_pacing') ? ctx.db.prepare('SELECT brake_until,stopped_day,reason FROM device_pacing WHERE device_id=?').get(id) : null) || {};
// Out for longer than the next self-fix: a brake, a platform fault, a quarantine or a stopped day.
function outReason(ctx, d) {
  const now = ctx.now();
  const p = pacingOf(ctx, d.id);
  if (Object.keys(parse(d.faults, {})).length) return 'FAULTED';
  if (d.quarantined) return 'QUARANTINED';
  if (p.brake_until > now) return 'BRAKED';
  return p.stopped_day === localDay(now) ? 'STOPPED_TODAY' : null;
}
// Why a standby may cover for this phone: it is out, or it cannot be relied on. Its USB link has been gone for ten
// minutes and is not yet back for thirty, or its battery is nearly empty. Its follows stay with it in those cases.
function coverReason(ctx, d) {
  return outReason(ctx, d) || (settledAway(ctx.db, d, ctx.now()) ? 'DISCONNECTED' : null)
    || (['battery', 'cover'].some((field) => shouldShedNonCampaign(readPower(ctx, field)[d.id])) ? 'LOW_BATTERY' : null);
}
function notReady(ctx, d) {
  const out = outReason(ctx, d);
  if (out) return out;
  if (d.health !== 'ready') return 'UNAVAILABLE';
  if (shouldParkAll(readPower(ctx, 'battery')[d.id])) return 'BATTERY_PARKED';
  const mode = has(ctx.db, 'device_modes') ? ctx.db.prepare('SELECT mode,until FROM device_modes WHERE device_id=?').get(d.id) : null;
  return mode?.mode === 'off' && (mode.until === null || mode.until > ctx.now()) ? 'MODE_OFF' : null;
}
const serves = (d, platform) => parse(d.capabilities, []).some((c) => c.platform === platform);
const devicesFor = (ctx, platform) => ctx.db.prepare('SELECT * FROM devices ORDER BY id').all().filter((d) => serves(d, platform));
// The devices a wait is about: every one that serves the platform, or only its phones ('android_only').
const heldTier = (ctx, platform, scope) => devicesFor(ctx, platform).filter((d) => scope !== 'android_only' || d.kind === 'android');
const anyReady = (ctx, devices) => devices.some((d) => !notReady(ctx, d));

const recoverWeb = {
  params: { device_id: 'web', mode: ['soft', 'worker_restart'] }, device: (a) => a.device_id, max: 3, per_ms: DAY,
  check({ device_id }, ctx) {
    const d = deviceById(ctx, device_id);
    if (d.quarantined || Object.keys(parse(d.faults, {})).length) return 'PERSON_REQUIRED';
    const auth = has(ctx.db, 'accounts') && ctx.db.prepare('SELECT auth_state FROM accounts WHERE device_id=?').all(device_id);
    return auth && auth.some((a) => BAD_ACCOUNT_AUTH.has(a.auth_state)) ? 'PERSON_REQUIRED' : null;
  },
  async run({ device_id, mode }, ctx, { code }) {
    if (mode === 'worker_restart') {
      const taken = await ctx.api('/v1/device-leases', { device_id, owner: 'brain-playbook' });
      if (!taken.ok) return fail(taken.code);
      const { lease } = taken.body;
      let closed;
      try { closed = await ctx.api('/v1/desktop/close', { lease }); } finally { await ctx.api('/v1/device-leases/release', { lease }); }
      if (!closed.ok) return fail(closed.code);
    }
    const r = await ctx.api(`/v1/devices/${encodeURIComponent(device_id)}/recover`, { clear_faults: false, unquarantine: false, by: 'crawler-watcher', reason: 'transient_' + code.toLowerCase() });
    return r.ok && r.body.device?.health === 'ready' ? { ok: true } : fail(r.code || 'WEB_NOT_READY');
  },
  verify: ({ device_id }, ctx, { code, since }) => deviceById(ctx, device_id)?.health === 'ready' && !sameFailureSince(ctx, device_id, code, since),
};

const softRest = {
  params: { device_id: 'device', minutes: [30, 120], reason: 'code' }, device: (a) => a.device_id, max: 6, per_ms: DAY,
  check: (args, ctx) => (ctx.guard ? null : 'GUARD_UNAVAILABLE'),
  async run({ device_id, minutes, reason }, ctx) {
    const r = await ctx.guard.restAtLeast(device_id, minutes, [reason], ctx.now());
    return r.ok ? { ok: true, until: r.until, changed: r.changed } : fail(r.code);
  },
  verify({ device_id }, ctx, { result }) {
    if (!result?.until || ctx.now() >= result.until) return true;
    const mode = ctx.db.prepare('SELECT mode FROM device_modes WHERE device_id=?').get(device_id);
    return mode?.mode === 'off';
  },
};

function standbyProxySafe(ctx, standbyId, excludeDeviceId = null) {
  if (!ctx?.proxyAudit && !ctx?.proxyConfig) return true;
  const audit = ctx.proxyAudit || detectProxyCollisions(ctx.proxyConfig);
  const hard = audit?.hard_collisions || [];
  if (!hard.length) return true;
  const readyPhones = new Set(
    ctx.db.prepare("SELECT * FROM devices WHERE kind='android'").all()
      .filter((d) => d.id !== standbyId && d.id !== excludeDeviceId && !notReady(ctx, d))
      .map((d) => d.id),
  );
  return !hard.some((c) => c.devices.includes(standbyId) && c.devices.some((id) => id !== standbyId && readyPhones.has(id)));
}

const promoted = (ctx) => readDirective(ctx, 'standby', 'promoted');
const promote = {
  params: { standby_id: 'phone', for_device_id: 'phone', reason: 'code' }, device: (a) => a.for_device_id, max: 4, per_ms: DAY,
  check({ standby_id, for_device_id }, ctx) {
    if (standby_id === for_device_id || !ctx.standbys().includes(standby_id)) return 'NOT_A_STANDBY';
    // The service lets no nearly empty standby cover (fleet_roles.js): the next one is asked instead.
    if (notReady(ctx, deviceById(ctx, standby_id)) || shouldShedNonCampaign(readPower(ctx, 'battery')[standby_id])) return 'STANDBY_NOT_READY';
    if (!standbyProxySafe(ctx, standby_id, for_device_id)) return 'PROXY_IP_COLLISION';
    return coverReason(ctx, deviceById(ctx, for_device_id)) ? null : 'COVER_NOT_NEEDED';
  },
  async run({ standby_id, for_device_id, reason }, ctx) {
    const expires_at = ctx.now() + STANDBY_TTL;
    writeDirective(ctx, 'standby', 'promoted', standby_id, { for_device_id, reason, since: ctx.now(), expires_at });
    return { ok: true, expires_at };
  },
  verify: ({ standby_id }, ctx, { result }) => !!promoted(ctx)[standby_id] || ctx.now() >= result.expires_at,
};
const demote = {
  params: { standby_id: 'phone' }, device: (a) => a.standby_id, max: 4, per_ms: DAY,
  check: ({ standby_id }, ctx) => (promoted(ctx)[standby_id] ? null : 'NOT_PROMOTED'),
  async run({ standby_id }, ctx) { writeDirective(ctx, 'standby', 'promoted', standby_id, null); return { ok: true }; },
  verify: ({ standby_id }, ctx, { since }) => !(promoted(ctx)[standby_id]?.since <= since),
};

const waiting = (ctx, id) => ctx.db.prepare("SELECT count(*) n FROM activities WHERE device_id=? AND kind='follow' AND state IN ('approved','proposed')").get(id).n;
const reroute = {
  params: { from_device_id: 'device' }, device: (a) => a.from_device_id, max: 4, per_ms: DAY,
  check: ({ from_device_id }, ctx) => (!has(ctx.db, 'activities') ? 'NO_ACTIVITIES' : outReason(ctx, deviceById(ctx, from_device_id)) ? null : 'DEVICE_NOT_OUT'),
  async run({ from_device_id: from }, ctx, { code }) {
    const now = ctx.now();
    const cover = Object.entries(promoted(ctx)).filter(([, e]) => e.for_device_id === from).map(([id]) => id);
    const to = devicesFor(ctx, XHS).filter((d) => d.id !== from && !notReady(ctx, d)).map((d) => d.id)
      .sort((a, b) => cover.includes(b) - cover.includes(a) || waiting(ctx, a) - waiting(ctx, b));
    const stale_dms = ctx.db.prepare("SELECT id FROM activities WHERE device_id=? AND kind='dm' AND state='approved' AND coalesce(decided,created)<=? ORDER BY id")
      .all(from, now - STALE_DM_MS).map((r) => r.id);
    const quarantined_targets = ctx.db.prepare(`SELECT DISTINCT lower(json_extract(payload,'$.user_id')) uid FROM activities WHERE state='failed' AND kind IN ('follow','dm')
      AND done_at>? AND json_extract(result,'$.code') IN (SELECT value FROM json_each(?))`).all(now - TARGET_QUARANTINE_MS, JSON.stringify(BAD_TARGET)).map((r) => r.uid).filter(Boolean);
    // With nowhere to go the follows stay where they are: an empty list parks them.
    writeDirective(ctx, 'reroute', 'sources', from, { to, reason: code, since: now, expires_at: now + REROUTE_TTL, quarantined_targets, stale_dms });
    return { ok: true, to, waiting: waiting(ctx, from), stale_dms, quarantined: quarantined_targets.length, parked: !to.length };
  },
  // Held when the service took the directive up, or there was nothing to move.
  verify({ from_device_id: from }, ctx, { since, result, last }) {
    if (!last || result.parked || !result.waiting || !waiting(ctx, from) || !outReason(ctx, deviceById(ctx, from))) return true;
    return !!ctx.db.prepare("SELECT 1 FROM events WHERE type='activity.reroute_applied' AND json_extract(payload,'$.device_id')=? AND created>=?").get(from, since);
  },
};

const CLEAR_WAIT = 'fleet.clear_backpressure';
const holds = (ctx) => readDirective(ctx, 'backpressure', 'platforms');
// An entry from before there were scopes is about the whole platform.
const scopeOf = (entry) => entry?.scope || 'all';
const backpressure = {
  params: { platform: 'platform', pause_min: [5, 60], reason: 'code', scope: ['all', 'android_only'] }, optional: ['scope'],
  device: (a) => 'fleet:' + a.platform, max: 60, per_ms: DAY,
  // The model cannot stop a collector: code counts the ready devices itself. 'android_only' is for the XHS phones, while
  // web:xhs goes on working; no other platform is read by phones and by a web session.
  check({ platform, scope = 'all' }, ctx) {
    if (scope === 'android_only' && platform !== XHS) return 'SCOPE_NOT_FOR_PLATFORM';
    const devices = heldTier(ctx, platform, scope);
    return !devices.length ? 'NO_DEVICE_FOR_PLATFORM' : anyReady(ctx, devices) ? 'PLATFORM_HAS_READY_DEVICE' : null;
  },
  async run({ platform, pause_min, reason, scope = 'all' }, ctx) {
    const now = ctx.now();
    const expires_at = now + pause_min * MIN;
    // The same wait, asked for again while it lasts, only gets a later end: nothing new was done.
    const before = holds(ctx)[platform];
    const again = before?.reason === reason && scopeOf(before) === scope;
    writeDirective(ctx, 'backpressure', 'platforms', platform, {
      pause_min, reason, scope, ready_devices: 0, ...(scope === 'android_only' ? { android_ready: 0 } : {}), since: again ? before.since : now, expires_at, until: new Date(expires_at).toISOString(),
    });
    return again ? { ok: true, noop: true, refreshed: true, expires_at } : { ok: true, expires_at };
  },
  // A wait that was taken back early, because a device returned, did its work as well.
  verify: ({ platform }, ctx, { since, result }) => ctx.now() >= result.expires_at || !!holds(ctx)[platform]
    || ctx.brain().countActions('fleet:' + platform, CLEAR_WAIT, since - 1) > 0,
};
// The other end of it: collectors are told at once that they can go on, and not when the wait runs out.
const clearBackpressure = {
  params: { platform: 'platform' }, device: (a) => 'fleet:' + a.platform, max: 60, per_ms: DAY,
  check({ platform }, ctx) {
    const entry = holds(ctx)[platform];
    return !entry ? 'NO_BACKPRESSURE' : anyReady(ctx, heldTier(ctx, platform, scopeOf(entry))) ? null : 'STILL_NO_READY_DEVICE';
  },
  async run({ platform }, ctx) { writeDirective(ctx, 'backpressure', 'platforms', platform, null); return { ok: true }; },
  // Gone; or there again because the devices went out once more after it.
  verify: ({ platform }, ctx, { since }) => !(holds(ctx)[platform]?.since <= since),
};

module.exports = {
  PLAYBOOKS: {
    'device.recover_web_session': recoverWeb,
    'device.soft_rest': softRest,
    'fleet.promote_hot_standby': promote,
    'fleet.demote_hot_standby': demote,
    'fleet.reroute_or_park_activities': reroute,
    'fleet.apply_collector_backpressure': backpressure,
    [CLEAR_WAIT]: clearBackpressure,
  },
  readDirective, outReason, coverReason, notReady, devicesFor, heldTier, anyReady, scopeOf, serves, standbyProxySafe, XHS,
};
