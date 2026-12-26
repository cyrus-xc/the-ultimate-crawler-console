'use strict';
// Lean deterministic per-device pacer: seeded daily caps, single rolling hourly cap,
// per-op caps, log-normal gaps with Android 8-15s floor, burst->break, staggered sleep,
// 3-class safety brake, and a single flat 24h 0.65x post-Class-C cap.
const fs = require('node:fs'), path = require('node:path');
const { problem } = require('./contract');
const { isAuthCode } = require('./auth_risk');
const { classifyBrakeSignal, readOverflowGrant } = require('./brake_policy');
const { UNLISTED, resolveRoleStatus, defaultStandbyFile, readPowerBattery } = require('./fleet_roles');
const { shouldParkAll, shouldShedNonCampaign } = require('../tools/brain/phone_power_fsm');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, OFFSET = 8 * HOUR;
const localDay = (now) => Math.floor((now + OFFSET) / DAY) * DAY - OFFSET;
const clock = (text) => { const [h, m] = String(text).split(':').map(Number); return (h * 60 + m) * MIN; };
const PHONE_GAP_FLOOR_S = [8, 15];
const HEADLESS_DEFAULT = { gap_s: { median: 1, sigma: 0.3, min: 0.5, max: 3 }, burst: [50, 100], break_s: [5, 15], daily_cap: 5000, start_stagger_s: [0, 1] };

function seeded(key) {
  let h = 2166136261;
  for (const c of key) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  h += 0x6D2B79F5; h = Math.imul(h ^ h >>> 15, h | 1); h ^= h + Math.imul(h ^ h >>> 7, h | 61);
  return ((h ^ h >>> 14) >>> 0) / 4294967296;
}
function loadProfile(name, file = path.join(__dirname, '..', 'config', 'pacing.json')) {
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!all[name]) throw Object.assign(Error('PACING_PROFILE_UNKNOWN'), { code: 'PACING_PROFILE_UNKNOWN' });
  return all[name];
}

class Pacer {
  constructor(store, profile, { random = Math.random, now = () => store.now(), rhythmPlanFile = null, standbyFile = undefined, overflowFile = undefined, sharedExits = undefined } = {}) {
    const resolvedStandby = standbyFile === undefined ? defaultStandbyFile(store) : standbyFile;
    const resolvedOverflow = overflowFile !== undefined ? overflowFile : (resolvedStandby ? path.join(path.dirname(resolvedStandby), 'overflow.json') : null);
    Object.assign(this, { store, profile, random, now, sharedExits, rhythmPlanFile: rhythmPlanFile ?? null, standbyFile: resolvedStandby, overflowFile: resolvedOverflow });
    this.brakeCodes = new Set(profile?.brake?.codes || []);
    this.rateLimitCodes = new Set(profile?.rate_limit_backoff?.codes || ['RATE_LIMITED']);
    // Preserve live queue.db schema compatibility without destructive migrations; dead columns are never written.
    store.db.exec(`CREATE TABLE IF NOT EXISTS device_pacing (
      device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
      day INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, burst_left INTEGER NOT NULL,
      next_at INTEGER NOT NULL DEFAULT 0, break_until INTEGER NOT NULL DEFAULT 0,
      brake_until INTEGER NOT NULL DEFAULT 0, slow_until INTEGER NOT NULL DEFAULT 0,
      last_brake_at INTEGER, stopped_day INTEGER, reason TEXT)`);
    const cols = new Set(store.db.pragma('table_info(device_pacing)').map((c) => c.name));
    for (const [name, type] of [['hour_times', 'TEXT'], ['op_times', 'TEXT'], ['op_next', 'TEXT'], ['last_rate_limit_at', 'INTEGER'],
      ['last_brake_reason', 'TEXT'], ['last_hard_brake_at', 'INTEGER'], ['last_soft_brake_at', 'INTEGER'],
      ['brake_class', 'TEXT'], ['cooldown_until', 'INTEGER'], ['gap_until', 'INTEGER']]) {
      if (!cols.has(name)) store.db.exec(`ALTER TABLE device_pacing ADD COLUMN ${name} ${type}`);
    }
  }
  section(id) {
    const kind = this.store.db.prepare('SELECT kind FROM devices WHERE id=?').get(id)?.kind;
    return kind === 'android' ? this.profile.android : kind === 'headless' ? (this.profile.headless || HEADLESS_DEFAULT) : this.profile.web;
  }
  roleStatus(id, now = this.now()) {
    const kind = this.store.db.prepare('SELECT kind FROM devices WHERE id=?').get(id)?.kind;
    return resolveRoleStatus({ db: this.store.db, profile: this.profile, deviceId: id, kind, now, standbyFile: this.standbyFile, sharedExits: this.sharedExits, asleep: (other) => !!this.sleepWindow(other, now) });
  }
  between([min, max]) { return min + this.random() * (max - min); }
  gap(settings) {
    const u = Math.max(1e-9, this.random()), v = this.random();
    const s = settings.median * Math.exp(settings.sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
    return Math.min(settings.max, Math.max(settings.min, s)) * 1000;
  }
  pace() { return 1; }
  postBrakeSpec() {
    const cfg = this.profile?.post_brake_cap || {};
    return { hours: Number(cfg.hours) > 0 ? Number(cfg.hours) : 24, factor: Number(cfg.factor) > 0 && Number(cfg.factor) <= 1 ? Number(cfg.factor) : 0.65 };
  }
  // Flat 24h 0.65x post-Class-C cap (also after Class B repeat <12h); never stacked with pace degradation.
  inPostBrakeCap(id, now = this.now()) {
    const row = this.store.db.prepare('SELECT last_brake_at,last_hard_brake_at,brake_until,brake_class FROM device_pacing WHERE device_id=?').get(id);
    if (!row) return false;
    const hardRef = Math.max(row.last_hard_brake_at || 0, row.last_brake_at || 0);
    if (!hardRef) return false;
    const ref = row.brake_class === 'B' ? hardRef : Math.max(hardRef, row.brake_until || 0);
    return ref > 0 && now - ref < this.postBrakeSpec().hours * HOUR;
  }
  inRecoveryTier(id, now = this.now()) { return this.inPostBrakeCap(id, now); }
  probation(id, now = this.now()) { const p = this.section(id)?.probation?.[id]; return p && now < Date.parse(p.until) ? p : null; }
  settings(id, now = this.now()) {
    const profile = this.section(id);
    const mergeOps = (b, x) => { const o = { ...(b || {}) }; for (const [k, v] of Object.entries(x)) o[k] = { ...(o[k] || {}), ...v }; return o; };
    const pick = (o, b) => (o ? { ...(o.daily_cap ? { daily_cap: o.daily_cap } : {}), ...(Array.isArray(o.daily_cap_range) ? { daily_cap_range: o.daily_cap_range } : {}), ...(o.hourly_cap ? { hourly_cap: o.hourly_cap } : {}), ...(o.op_caps ? { op_caps: mergeOps(b, o.op_caps) } : {}), ...(o.night_exclude_ops ? { night_exclude_ops: o.night_exclude_ops } : {}) } : {});
    const own = { ...profile, ...pick(profile?.devices?.[id], profile?.op_caps) };
    const prob = this.probation(id, now);
    const merged = { ...own, ...pick(prob, own.op_caps) };
    const inRec = this.inPostBrakeCap(id, now) || Boolean(prob && (prob.daily_cap || prob.daily_cap_range));
    return { ...merged, _tier: inRec ? 'recovery' : 'steady' };
  }
  overflowGrant(id, now = this.now()) { return readOverflowGrant(this.overflowFile, id, now); }
  campaignHourlyBurst() { const n = Number(this.profile?.campaign_hourly_burst); return Number.isInteger(n) && n >= 0 ? n : 4; }
  hasHardAuthFault(id, platform = null) {
    try {
      const faults = JSON.parse(this.store.db.prepare('SELECT faults FROM devices WHERE id=?').get(id)?.faults || 'null');
      return faults ? (platform ? isAuthCode(faults[platform]) : Object.values(faults).some((c) => isAuthCode(c))) : false;
    } catch { return false; }
  }
  // Seeded daily cap inside [lo, hi] (~±10% daily jitter); applies flat 0.65x during 24h post-Class-C window.
  effectiveDailyCap(id, now = this.now()) {
    const s = this.settings(id, now), range = Array.isArray(s.daily_cap_range) && s.daily_cap_range.length === 2 ? s.daily_cap_range : null;
    let cap = s.daily_cap, source = 'fixed';
    if (range) {
      const lo = Math.min(range[0], range[1]), hi = Math.max(range[0], range[1]), day = localDay(now);
      const u = (seeded(`${id}:dcap:${day}`) + seeded(`${id}:dcap:${day}:b`)) / 2;
      cap = Math.max(lo, Math.min(hi, Math.round(lo + u * (hi - lo))));
      source = 'seeded';
    }
    if (this.inPostBrakeCap(id, now)) return { cap: Math.max(1, Math.round(cap * this.postBrakeSpec().factor)), source, tier: 'recovery' };
    const tier = s._tier || 'steady';
    if (tier === 'steady' && this.overflowGrant(id, now)) {
      const hi = range ? Math.max(range[0], range[1]) : Infinity;
      return { cap: Math.max(cap, Math.min(hi, Math.round(cap * 1.10))), source, tier, overflow_active: true };
    }
    return { cap, source, tier };
  }
  effectiveHourlyCap(id, now = this.now()) {
    let base = this.settings(id, now).hourly_cap || 0;
    if (!base) return 0;
    if (this.inPostBrakeCap(id, now)) return Math.max(1, Math.round(base * this.postBrakeSpec().factor));
    if (this.settings(id, now)._tier === 'steady' && this.overflowGrant(id, now)) base += 2;
    return base;
  }
  hourTimes(id, now) {
    const row = this.store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(id);
    let times = [];
    if (row?.hour_times != null) { try { times = JSON.parse(row.hour_times) || []; } catch {} }
    else if (row?.hour_start > now - HOUR) times = Array(row.hour_count || 0).fill(row.hour_start);
    return times.filter((t) => t > now - HOUR);
  }
  hourly(id, now = this.now(), { priority = 'normal' } = {}) {
    const base = this.effectiveHourlyCap(id, now), cap = base ? base + (priority === 'campaign' ? this.campaignHourlyBurst() : 0) : 0;
    const times = this.hourTimes(id, now), used = times.length;
    return { cap, used, remaining: cap ? Math.max(0, cap - used) : null, reset_at: cap && used ? times[Math.max(0, used - cap)] + HOUR : null };
  }
  deviceExcludes(id, op) { return !!this.section(id)?.devices?.[id]?.exclude_ops?.includes(op); }
  nightExcludes(id, op, now = this.now()) {
    const rule = this.settings(id, now).night_exclude_ops;
    if (!rule || !Array.isArray(rule.hours) || rule.hours.length !== 2 || !Array.isArray(rule.ops) || !rule.ops.includes(op)) return false;
    const hour = Math.floor((now - localDay(now)) / HOUR) % 24, [start, end] = rule.hours;
    return start < end ? (hour >= start && hour < end) : (hour >= start || hour < end);
  }
  reserveSpec(id) {
    const prof = this.section(id), r = prof?.devices?.[id]?.reserve || prof?.reserve || {};
    const daily = (v) => (Number.isFinite(v) ? v : (Number.isFinite(v?.daily) ? v.daily : 0));
    return { campaign: daily(r.campaign), normal: daily(r.normal) };
  }
  kept(id, priority = 'normal') { if (priority === 'campaign') return 0; const r = this.reserveSpec(id); return r.campaign + (priority === 'background' ? r.normal : 0); }
  reserved(id, now = this.now(), priority = 'normal') { const n = this.kept(id, priority); return n > 0 && this.row(id, now).count >= this.effectiveDailyCap(id, now).cap - n; }
  batteryState(id, now = this.now()) { const e = readPowerBattery(this.standbyFile, now)[id]; return shouldShedNonCampaign(e) ? e.state : null; }
  parked(id, now = this.now()) { return shouldParkAll({ state: this.batteryState(id, now) }); }
  excludes(id, op, now = this.now(), { pinned = false, priority = 'normal' } = {}) {
    const rs = this.roleStatus(id, now);
    if (rs.role === UNLISTED) return true;
    const battery = this.batteryState(id, now);
    if (battery && (priority !== 'campaign' || shouldParkAll({ state: battery }))) return true;
    if (rs.role === 'hot_standby' && !(rs.standby_promoted ? rs.standby_promoted_priorities : rs.standby_allow_idle_priorities).includes(priority)) return true;
    if (this.reserved(id, now, priority)) return true;
    if (priority === 'campaign' && String(id).startsWith('android:')) {
      try {
        const w = this.store.db.prepare("SELECT max(a.finished) t FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.started>? AND a.device_id LIKE 'web:xhs:%' AND json_extract(r.payload,'$.priority')='campaign' AND a.finished IS NOT NULL").get(now - DAY - MIN);
        if (w?.t && now - w.t >= 0 && now - w.t < 45000) return true;
      } catch {}
    }
    const crossStaggerS = Number(this.profile?.android?.phone_cross_stagger_s || 0);
    if (crossStaggerS > 0 && String(id).startsWith('android:') && op !== 'place.posts') {
      try {
        if (this.store.db.prepare("SELECT 1 FROM attempts a JOIN devices d ON d.id=a.device_id JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE d.kind='android' AND a.device_id<>? AND json_extract(r.payload,'$.platform')='xiaohongshu' AND ((a.finished IS NULL AND a.started>? AND a.started<=?) OR (a.finished IS NOT NULL AND a.finished>? AND a.finished<=?)) LIMIT 1").get(id, now - 10 * MIN, now, now - crossStaggerS * 1000, now)) return true;
      } catch {}
    }
    if (this.nightExcludes(id, op, now) || this.probation(id, now)?.exclude_ops?.includes(op) || (!pinned && this.deviceExcludes(id, op))) return true;
    const cap = this.opCap(id, op, now);
    if (!cap) return false;
    if (now < (this.opNext(id)[op] || 0)) return true;
    const times = this.opTimes(id, now)[op] || [];
    return (cap.daily != null && times.filter((t) => t >= localDay(now)).length >= cap.daily) || (cap.hourly != null && times.filter((t) => t > now - HOUR).length >= cap.hourly);
  }
  opCap(id, op, now = this.now()) { return op ? (this.settings(id, now).op_caps?.[op] || null) : null; }
  opNext(id) { try { return JSON.parse(this.store.db.prepare('SELECT op_next FROM device_pacing WHERE device_id=?').get(id)?.op_next || '{}') || {}; } catch { return {}; } }
  spaceOp(id, op, code, now) {
    const cap = this.opCap(id, op, now);
    if (!cap) return;
    const rest = !!(code && cap.rest_after?.codes?.includes(code)), span = rest ? cap.rest_after.min : cap.gap_min;
    if (!Array.isArray(span)) return;
    const next = this.opNext(id);
    next[op] = Math.max(next[op] || 0, Math.round(now + this.between(span) * MIN));
    this.store.db.prepare('UPDATE device_pacing SET op_next=? WHERE device_id=?').run(JSON.stringify(next), id);
    if (rest) this.store.event(null, 'device.op_rest', { device_id: id, operation: op, code, until: next[op] });
  }
  opTimes(id, now) {
    let all = {};
    try { all = JSON.parse(this.store.db.prepare('SELECT op_times FROM device_pacing WHERE device_id=?').get(id)?.op_times || '{}'); } catch {}
    const keep = Math.min(localDay(now), now - HOUR);
    return Object.fromEntries(Object.entries(all).map(([op, times]) => [op, (Array.isArray(times) ? times : []).filter((t) => t >= keep)]));
  }
  opHeadroom(id, now = this.now()) {
    const times = this.opTimes(id, now), next = this.opNext(id), out = {};
    for (const op of Object.keys(this.settings(id, now).op_caps || {})) {
      const cap = this.opCap(id, op, now);
      if (!cap) continue;
      const runs = [...(times[op] || [])].sort((a, b) => a - b), hour = runs.filter((t) => t > now - HOUR), day = runs.filter((t) => t >= localDay(now));
      const h = cap.hourly ?? null, d = cap.daily ?? null, waits = [next[op] || 0];
      if (h !== null && hour.length >= h) waits.push((h > 0 ? hour[hour.length - h] : now) + HOUR);
      if (d !== null && day.length >= d) waits.push(localDay(now) + DAY);
      const until = Math.max(...waits);
      out[op] = { hourly_used: hour.length, hourly_cap: h, hourly_remaining: h === null ? null : Math.max(0, h - hour.length), daily_used: day.length, daily_cap: d, daily_remaining: d === null ? null : Math.max(0, d - day.length), next_allowed_at: until > now ? until : null };
    }
    return out;
  }
  row(id, now = this.now()) {
    const settings = this.settings(id, now), day = localDay(now);
    let row = this.store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(id);
    if (!row) {
      row = { device_id: id, day, count: 0, burst_left: Math.round(this.between(settings.burst)), next_at: now + this.between(settings.start_stagger_s) * 1000, break_until: 0, brake_until: 0, last_brake_at: null, stopped_day: null, reason: null, brake_class: null, cooldown_until: 0, gap_until: 0 };
      this.store.db.prepare('INSERT INTO device_pacing(device_id,day,count,burst_left,next_at) VALUES (?,?,?,?,?)').run(id, day, 0, row.burst_left, row.next_at);
    } else if (row.day !== day) {
      row.day = day; row.count = 0;
      this.store.db.prepare('UPDATE device_pacing SET day=?,count=0 WHERE device_id=?').run(day, id);
    }
    if (row.reason && now >= row.brake_until && row.stopped_day !== day) {
      row.last_brake_reason ??= row.reason; row.reason = null;
      this.store.db.prepare('UPDATE device_pacing SET reason=NULL,last_brake_reason=? WHERE device_id=?').run(row.last_brake_reason, id);
    }
    return row;
  }
  night(id, day, waiting = []) {
    const settings = this.section(id), spec = settings?.sleep?.[id];
    if (!spec) return null;
    const j = (salt, span) => Math.round((seeded(`${id}:${day}:${salt}`) * 2 - 1) * span * MIN);
    const shift = j('shift', settings.sleep_shift_min || 0), edge = settings.sleep_jitter_min || 0;
    let from = day + clock(spec[0]) + shift + j('from', edge), to = day + clock(spec[1]) + shift + j('to', edge);
    if (clock(spec[1]) <= clock(spec[0])) to += DAY;
    const partner = settings.sleep_after?.[id], chain = [...waiting, id];
    if (partner && !chain.includes(partner)) {
      for (const d of [day, day - DAY]) { const p = this.night(partner, d, chain); if (p && p[0] < to && p[1] > from) from = Math.max(from, p[1]); }
    }
    return from < to ? [from, to] : null;
  }
  sleepWindow(id, now = this.now()) { for (const day of [localDay(now), localDay(now) - DAY]) { const w = this.night(id, day); if (w && now >= w[0] && now < w[1]) return w; } return null; }
  awake(id, now = this.now()) {
    const nights = [];
    for (let d = localDay(now) - 2 * DAY; d <= localDay(now) + DAY; d += DAY) { const w = this.night(id, d); if (w) nights.push(w); }
    if (!nights.length) return null;
    nights.sort((a, b) => a[0] - b[0]);
    const prev = nights.filter((w) => w[1] <= now).pop(), next = nights.find((w) => w[0] > now);
    return prev && next ? [prev[1], next[0]] : null;
  }
  nextWake(id, now = this.now()) {
    const ends = [];
    for (let d = localDay(now) - DAY; d <= localDay(now) + 2 * DAY; d += DAY) { const w = this.night(id, d); if (w && w[1] > now) ends.push(w[1]); }
    return ends.length ? Math.min(...ends) : null;
  }
  state(id, now = this.now(), { priority = 'normal', platform = null, anonymous = false, checkFault = true } = {}) {
    const row = this.row(id, now);
    if (checkFault && !anonymous && priority === 'campaign' && this.hasHardAuthFault(id, platform)) return { state: 'fault', until: null, reason: 'CLASS_C_FAULT' };
    if (row.stopped_day === localDay(now) || now < row.brake_until) return { state: 'brake', until: row.brake_until, reason: row.reason };
    const sleep = this.sleepWindow(id, now);
    if (sleep) return { state: 'sleep', until: sleep[1] };
    const rs = this.roleStatus(id, now);
    if (rs.role === UNLISTED) return { state: 'standby', until: null, reason: this.section(id)?.devices?.[id] ? 'PACING_SLEEP_MISSING' : 'PACING_ENTRY_MISSING' };
    if (rs.effective_role === 'hot_standby' && !rs.standby_promoted && !rs.standby_allow_idle_priorities.length) return { state: 'standby', until: null };
    if (this.parked(id, now)) return { state: 'rest', until: null, reason: 'CRITICAL_BATTERY_PARK' };
    if (row.count >= this.effectiveDailyCap(id, now).cap) return { state: 'daily_cap', until: localDay(now) + DAY };
    const hour = this.hourly(id, now, { priority });
    if (hour.remaining === 0) return { state: 'hourly_cap', until: hour.reset_at };
    if (row.cooldown_until && now < row.cooldown_until) return { state: 'break', until: row.cooldown_until, reason: 'safety_cooldown' };
    if (now < row.break_until) {
      if (priority !== 'campaign') return { state: 'break', until: row.break_until };
      return now < (row.gap_until || 0) ? { state: 'gap', until: row.gap_until } : { state: 'ready', until: null };
    }
    if (now < row.next_at) {
      if (priority === 'campaign') { const f = row.gap_until || row.next_at; return now < f ? { state: 'gap', until: f } : { state: 'ready', until: null }; }
      return { state: 'gap', until: row.next_at };
    }
    return { state: 'ready', until: null };
  }
  ready(id, now = this.now(), opts = {}) { return this.state(id, now, opts).state === 'ready'; }
  inBreak(id, now = this.now()) { return this.state(id, now).state === 'break'; }
  coolDown(id, ms, now = this.now()) {
    if (!ms || ms <= 0) return;
    this.row(id, now);
    const until = Math.round(now + ms);
    this.store.db.prepare('UPDATE device_pacing SET break_until=max(break_until,?),next_at=max(next_at,?) WHERE device_id=?').run(until, until, id);
    this.store.event(null, 'device.cooldown', { device_id: id, until, reason: 'activity_cooldown' });
  }
  started(id, op = null, now = this.now()) {
    this.row(id, now);
    this.store.db.prepare('UPDATE device_pacing SET count=count+1,burst_left=burst_left-1,hour_times=? WHERE device_id=?').run(JSON.stringify([...this.hourTimes(id, now), now]), id);
    if (this.opCap(id, op, now)) {
      const times = this.opTimes(id, now); times[op] = [...(times[op] || []), now];
      this.store.db.prepare('UPDATE device_pacing SET op_times=? WHERE device_id=?').run(JSON.stringify(times), id);
    }
  }
  finished(id, code = null, now = this.now(), op = null) {
    const settings = this.settings(id, now), row = this.row(id, now);
    let gap = Math.max(3000, Math.round(this.gap(settings.gap_s)));
    if (this.store.db.prepare('SELECT kind FROM devices WHERE id=?').get(id)?.kind === 'android') gap = Math.max(gap, Math.round(this.between(PHONE_GAP_FLOOR_S) * 1000));
    const gapUntil = Math.round(now + gap);
    let nextAt = gapUntil, burstLeft = row.burst_left, breakUntil = row.break_until;
    if (row.burst_left <= 0) {
      breakUntil = Math.round(now + this.between(settings.break_s) * 1000);
      burstLeft = Math.max(2, Math.round(this.between(settings.burst)));
      nextAt = Math.max(nextAt, Math.round(breakUntil + this.between(settings.resume_s || [0, 0]) * 1000));
    }
    this.store.db.prepare('UPDATE device_pacing SET next_at=?,gap_until=?,burst_left=?,break_until=? WHERE device_id=?').run(nextAt, gapUntil, burstLeft, breakUntil, id);
    this.spaceOp(id, op, code, now);
    if (!code) return;
    const cls = classifyBrakeSignal({ profile: this.profile, deviceId: id, op, code });
    if (cls?.kind === 'class_a') this.transientCooldown(id, code, cls.cooldown_min, row, now);
    else if (cls?.kind === 'class_b_rate_limit') this.rateLimitBackoff(id, code, row, now, cls.cfg);
    else if (cls?.kind === 'class_b_op_cooldown') this.opCooldown(id, cls.op, code, cls.cooldown_min, row, now);
    else if (cls?.kind === 'class_b_soft_brake') this.softBrake(id, code, cls, row, now);
    else if (cls?.kind === 'class_c') this.brake(id, code, row, now, cls);
  }
  transientCooldown(id, code, span, row, now) {
    const curCool = Math.max(row.cooldown_until || 0, Math.round(now + this.between(span || [2, 5]) * MIN));
    this.store.db.prepare('UPDATE device_pacing SET cooldown_until=?,next_at=? WHERE device_id=?').run(curCool, Math.max(row.next_at || 0, curCool), id);
    this.store.event(null, 'device.transient_cooldown', { device_id: id, code, until: curCool, brake_class: 'A' });
  }
  opCooldown(id, op, code, span, row, now) {
    const prior = this.store.db.prepare("SELECT 1 FROM events WHERE type='device.op_cooldown' AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.operation')=? AND created>=? LIMIT 1").get(id, op, now - 12 * HOUR);
    if (prior) { this.brake(id, code, row, now); return; }
    const next = this.opNext(id); next[op] = Math.max(next[op] || 0, Math.round(now + this.between(span || [30, 90]) * MIN));
    this.store.db.prepare('UPDATE device_pacing SET op_next=? WHERE device_id=?').run(JSON.stringify(next), id);
    this.store.event(null, 'device.op_cooldown', { device_id: id, operation: op, code, until: next[op], brake_class: 'B' });
  }
  softBrake(id, code, cls, row, now) {
    const repeat = row.last_soft_brake_at != null && now - row.last_soft_brake_at < (cls.repeat_window_h || 12) * HOUR;
    const until = Math.max(row.brake_until || 0, Math.round(now + this.between(repeat ? (cls.repeat_hours || [6, 10]) : (cls.first_hours || [2, 4])) * HOUR));
    if (repeat || cls.recovery_tier_on_first) this.store.db.prepare("UPDATE device_pacing SET brake_until=?,last_brake_at=?,last_hard_brake_at=?,last_soft_brake_at=?,brake_class='B_REPEAT',reason=?,last_brake_reason=? WHERE device_id=?").run(until, now, now, now, code, code, id);
    else this.store.db.prepare("UPDATE device_pacing SET brake_until=?,last_soft_brake_at=?,brake_class='B',reason=?,last_brake_reason=? WHERE device_id=?").run(until, now, code, code, id);
    this.store.event(null, 'device.pacing_brake', { device_id: id, code, until, repeat, brake_class: 'B' });
  }
  rateLimitBackoff(id, code, row, now, cfgOverride = null) {
    const cfg = cfgOverride || this.profile.rate_limit_backoff || { cooldown_min: [15, 30], repeat_window_h: 2, repeat_cooldown_min: [60, 120] };
    const repeat = row.last_rate_limit_at != null && now - row.last_rate_limit_at < (cfg.repeat_window_h || 2) * HOUR;
    const curCool = Math.max(row.cooldown_until || 0, Math.round(now + this.between(repeat ? (cfg.repeat_cooldown_min || [60, 120]) : (cfg.cooldown_min || [15, 30])) * MIN));
    this.store.db.prepare('UPDATE device_pacing SET cooldown_until=?,next_at=?,last_rate_limit_at=? WHERE device_id=?').run(curCool, Math.max(row.next_at || 0, curCool), now, id);
    this.store.event(null, 'device.rate_limit_backoff', { device_id: id, code, until: curCool, repeat, brake_class: 'B' });
  }
  brake(id, code, row, now, cls = null) {
    const cfg = cls || this.profile.brake || {}, repeatRef = row.last_hard_brake_at ?? row.last_brake_at ?? null;
    const repeat = repeatRef != null && now - repeatRef < (cfg.repeat_window_h ?? 24) * HOUR;
    const hasFirst = Array.isArray(cfg.first_hours) && cfg.first_hours.length === 2, hasRepeat = Array.isArray(cfg.repeat_hours) && cfg.repeat_hours.length === 2;
    let until;
    if (hasFirst || hasRepeat) {
      until = Math.max(row.brake_until || 0, Math.round(now + this.between(repeat ? (hasRepeat ? cfg.repeat_hours : [18, 24]) : (hasFirst ? cfg.first_hours : [8, 12])) * HOUR));
    } else {
      let back = this.nextWake(id, now) ?? localDay(now) + DAY;
      if (repeat) back = this.nextWake(id, back + MIN) ?? back + DAY;
      until = Math.max(row.brake_until || 0, Math.round(back + this.between(cfg.after_wake_min || [10, 40]) * MIN));
    }
    this.store.db.prepare("UPDATE device_pacing SET brake_until=?,last_brake_at=?,last_hard_brake_at=?,brake_class='C',reason=?,last_brake_reason=? WHERE device_id=?").run(until, now, now, code, code, id);
    this.store.event(null, 'device.pacing_brake', { device_id: id, code, until, repeat, brake_class: 'C' });
  }
  clearBrake(id, { by = 'operator', reason = 'manual_unbrake', now = this.now() } = {}) {
    if (!this.store.db.prepare('SELECT id FROM devices WHERE id=?').get(id)) throw problem('DEVICE_NOT_FOUND', 404);
    const row = this.row(id, now), had_active_brake = Boolean(row && (row.stopped_day === localDay(now) || now < (row.brake_until || 0)));
    const previous_brake_until = row?.brake_until > 0 ? row.brake_until : null, previous_reason = row?.reason || null;
    this.store.db.prepare(row.stopped_day === localDay(now) ? 'UPDATE device_pacing SET brake_until=0,stopped_day=NULL,reason=NULL WHERE device_id=?' : 'UPDATE device_pacing SET brake_until=0,reason=NULL WHERE device_id=?').run(id);
    this.store.event(null, 'device.brake_cleared', { device_id: id, by, reason, had_active_brake, previous_brake_until, previous_reason, reset_history: false, preserved_last_brake_at: row?.last_brake_at ?? null });
    return { ok: true, device_id: id, cleared: had_active_brake, previous_brake_until, preserved_last_brake_at: row?.last_brake_at ?? null, pacing: this.view(id, now) };
  }
  view(id, now = this.now()) {
    const row = this.row(id, now), state = this.state(id, now), dc = this.effectiveDailyCap(id, now), hour = this.hourly(id, now), rs = this.roleStatus(id, now), battery = this.batteryState(id, now);
    return {
      ...state, count: row.count, cap: dc.cap, cap_source: dc.source, tier: dc.tier,
      hourly_cap: hour.cap, hourly_used: hour.used, hourly_remaining: hour.remaining, hourly_reset_at: hour.reset_at,
      role: rs.role, effective_role: rs.effective_role, warm_in_progress: null, ramp_factor: rs.ramp_factor,
      standby_promoted: rs.standby_promoted, promoted_reason: rs.promoted_reason,
      ...(rs.promoted_for ? { promoted_for: rs.promoted_for } : {}), ...(battery ? { battery_state: battery } : {}),
      stopped: row.stopped_day === localDay(now), reason: state.reason ?? null,
      brake_until: row.brake_until > 0 ? row.brake_until : null, brake_class: row.brake_class ?? null,
      last_brake_at: row.last_brake_at ?? null, last_brake: row.last_brake_at ? { reason: row.last_brake_reason ?? row.reason, at: row.last_brake_at } : null,
      pace: 1, reserve: this.reserveSpec(id), overflow_active: Boolean(dc.overflow_active || this.overflowGrant(id, now)), op_caps: this.opHeadroom(id, now),
    };
  }
  plan(id, now = this.now()) {
    const awake = this.awake(id, now), sleep = this.sleepWindow(id, now) || (awake && [awake[1], null]);
    const resting = Object.fromEntries(Object.entries(this.opNext(id)).filter(([, t]) => t > now));
    return { now, state: this.state(id, now), sleep, wake: awake?.[0] ?? null, bed: awake?.[1] ?? null, blocks: [], target_ms: null, speed_level: 1, count: this.row(id, now).count, ...(Object.keys(resting).length ? { ops_resting: resting } : {}) };
  }
}

function applyWebAccountPacing(profile, webAccountsConfig) {
  if (!profile || !webAccountsConfig || !Array.isArray(webAccountsConfig.accounts)) return profile;
  const enabled = webAccountsConfig.accounts.filter((a) => a && a.enabled === true && typeof a.id === 'string');
  if (!enabled.length) return profile;
  const out = JSON.parse(JSON.stringify(profile));
  out.web = out.web || {}; out.web.devices = out.web.devices || {}; out.web.sleep = out.web.sleep || {}; out.web.probation = out.web.probation || {};
  const def = out.web.devices['web:xhs:default'] || {};
  const steadyBase = { daily_cap: def.daily_cap || 160, hourly_cap: def.hourly_cap || 20, ...(def.reserve ? { reserve: def.reserve } : {}) };
  for (const acct of enabled) {
    if (!out.web.devices[acct.id]) out.web.devices[acct.id] = { ...steadyBase, ...(acct.pacing || {}) };
    if (Array.isArray(acct.sleep) && acct.sleep.length === 2 && !out.web.sleep[acct.id]) out.web.sleep[acct.id] = acct.sleep;
    if (acct.warmup_until && !out.web.probation[acct.id]) out.web.probation[acct.id] = { until: acct.warmup_until, ...(webAccountsConfig.warmup_defaults || {}), ...(acct.warmup || {}) };
  }
  return out;
}

module.exports = { Pacer, loadProfile, applyWebAccountPacing, localDay, seeded };
