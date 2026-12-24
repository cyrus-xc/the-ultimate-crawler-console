'use strict';
// Qwen 3.8FN Anti-Bot Daily Rhythm Planner:
// Generates persona-shaped, anti-repeat daily caps, hourly activity curves, burst styles,
// and proactive friction pre-brakes within code-enforced hard bounds from config/pacing.json
// across all 5 active devices (65% XHS / 25% Douyin / 10% Bilibili fleet target).
const fs = require('node:fs');
const path = require('node:path');
const { configuredRoleConfig, computeWarmIn, scaleCap, readStandbyDirective } = require('../../service/fleet_roles');
const { seeded } = require('../../service/pacer');

const HOUR = 3600000, DAY = 24 * HOUR, OFFSET = 8 * HOUR;
const localDay = ms => Math.floor((ms + OFFSET) / DAY) * DAY - OFFSET;

// Code forces post-brake protection while a brake is active and this long after it ends.
const FORCED_PREBRAKE_HOURS = 48;
const needsBrakeProtection = (brakeActive, hoursSinceBrake) =>
  Boolean(brakeActive) || (hoursSinceBrake !== null && hoursSinceBrake < FORCED_PREBRAKE_HOURS);

const FLEET_TARGET_SHARE = { xiaohongshu: 65, douyin: 25, bili: 10 };

const PERSONAS = {
  'android:7e9c701e': { name: 'Redmi (阿杰)', profile: 'Shanghai tech worker / night owl; zero-warmup XHS crawl+social mode (follow/DM/post active), active lunch 12-13 and late evening 20-24 CST, sleeps 05-10' },
  'android:c7dee0b3': { name: 'OPPO (小满)', profile: 'Shanghai foodie on isolated Unicom IP; zero-warmup XHS crawl+social mode (follow/DM/post active), active morning 08-10, lunch 12-14, evening 19-23 CST, sleeps 23:30-04:30' },
  'web:xhs:default': { name: 'Web XHS (林夏)', profile: '24/7 conditional XHS web account (zero /browse warmup, strict daily/hourly/search caps); active daytime 09-18 and evening 19-23 CST with light overnight trickle' },
  'web:douyin:default': { name: 'Web Douyin', profile: '24/7 Shanghai F&B Douyin browser (25% fleet share); daytime discovery+profiles 08-22 CST, overnight 02-07 CST profile-refresh-only (search.posts hard-blocked at night)' },
  'web:bili:default': { name: 'Web Bilibili', profile: '24/7 Shanghai F&B Bilibili HTTP+WBI crawler (10% fleet share, zero phone contention, escalating backoff on RATE_LIMITED); steady daytime discovery+metrics and light overnight refresh' },
};

// Fallback only: the live sleep windows come from config/pacing.json human_v1.android.sleep.
const PHONE_SLEEP_HOURS = {
  'android:7e9c701e': [5, 6, 7, 8, 9],
  'android:c7dee0b3': [23, 0, 1, 2, 3, 4],
};

const hhmm = (s) => {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return h >= 0 && h < 24 && mi >= 0 && mi < 60 ? h * 60 + mi : null;
};

// ["23:30","04:30"] -> every clock hour the window touches: [23,0,1,2,3,4].
function sleepWindowHours(win) {
  if (!Array.isArray(win) || win.length !== 2) return null;
  const a = hhmm(win[0]), b = hhmm(win[1]);
  if (a === null || b === null || a === b) return null;
  const hours = [];
  const span = (b - a + 1440) % 1440;
  for (let t = Math.floor(a / 60) * 60; t < a + span; t += 60) hours.push(((t / 60) % 24 + 24) % 24);
  return [...new Set(hours)];
}

function phoneSleepHours(pacingCfg) {
  const out = { ...PHONE_SLEEP_HOURS };
  const cfg = pacingCfg?.human_v1?.android?.sleep;
  if (cfg && typeof cfg === 'object') {
    for (const [id, win] of Object.entries(cfg)) {
      const hours = sleepWindowHours(win);
      if (hours && hours.length) out[id] = hours;
    }
  }
  return out;
}

const round1 = (v) => Math.round(v * 10) / 10;

function computeShareStatus(platform, fleetShare) {
  if (!Number.isFinite(FLEET_TARGET_SHARE[platform])) return null;
  const excluded = new Set(Array.isArray(fleetShare?.excluded_platforms) ? fleetShare.excluded_platforms : []);
  // A platform whose every device waits for human verification is not part of the split.
  if (excluded.has(platform)) return null;
  const healthy = Object.keys(FLEET_TARGET_SHARE).filter((p) => !excluded.has(p));
  const targetSum = healthy.reduce((s, p) => s + FLEET_TARGET_SHARE[p], 0);
  const target = excluded.size && targetSum > 0 ? round1(FLEET_TARGET_SHARE[platform] / targetSum * 100) : FLEET_TARGET_SHARE[platform];
  const actualOf = (w) => {
    if (!w) return { total: 0, pct: null };
    if (!excluded.size) return { total: Number(w.core_total || 0), pct: Number.isFinite(w.pct?.[platform]) ? w.pct[platform] : null };
    const total = healthy.reduce((s, p) => s + Number(w.counts?.[p] || 0), 0);
    return { total, pct: total > 0 ? round1(Number(w.counts?.[platform] || 0) / total * 100) : null };
  };
  const a24 = actualOf(fleetShare?.actual_24h);
  const a7 = actualOf(fleetShare?.actual_7d);
  const use24 = a24.total >= 30 && Number.isFinite(a24.pct);
  const actual = use24 ? a24.pct : (Number.isFinite(a7.pct) ? a7.pct : null);
  if (!Number.isFinite(actual)) return null;
  const deltaPp = round1(actual - target);
  const status = deltaPp >= 10 ? 'OVER_TARGET' : (deltaPp <= -10 ? 'UNDER_TARGET' : 'ON_TARGET');
  return {
    platform, actual_pct: actual, target_pct: target, delta_pp: deltaPp, status,
    ...(excluded.size ? { renormalized: true, excluded_platforms: [...excluded] } : {}),
  };
}

// Same rule as the store's healthy(): ready, not quarantined, no fault for that platform.
// A platform is excluded only when it has registered fleet devices and none is usable;
// it rejoins the 65/25/10 split as soon as one device is resumed.
function collectFaultedPlatforms(db, deviceIds = Object.keys(PERSONAS)) {
  let rows = [];
  try { rows = db.prepare('SELECT id, health, quarantined, faults FROM devices').all(); } catch { return []; }
  const fleet = new Set(deviceIds);
  const byPlat = {};
  for (const r of rows) {
    // Every phone counts, also a new one that has no persona here yet.
    if (!fleet.has(r.id) && !r.id.startsWith('android:')) continue;
    const plat = devicePlatform(r.id);
    if (!Number.isFinite(FLEET_TARGET_SHARE[plat])) continue;
    let faults = {};
    try { faults = JSON.parse(r.faults || '{}') || {}; } catch { faults = {}; }
    const usable = r.health === 'ready' && !r.quarantined && !faults[plat];
    (byPlat[plat] ??= []).push(usable);
  }
  return Object.entries(byPlat).filter(([, list]) => list.length && !list.some(Boolean)).map(([p]) => p).sort();
}

function effectiveTargets(excluded) {
  const ex = new Set(excluded || []);
  const healthy = Object.keys(FLEET_TARGET_SHARE).filter((p) => !ex.has(p));
  const sum = healthy.reduce((s, p) => s + FLEET_TARGET_SHARE[p], 0);
  return Object.fromEntries(Object.keys(FLEET_TARGET_SHARE).map((p) => [p, ex.has(p) || !sum ? 0 : (ex.size ? round1(FLEET_TARGET_SHARE[p] / sum * 100) : FLEET_TARGET_SHARE[p])]));
}

function devicePlatform(deviceId) {
  const id = String(deviceId || '');
  if (id.startsWith('fleet:')) return id.slice(6);
  if (id.startsWith('web:douyin:')) return 'douyin';
  if (id.startsWith('web:bili:') || id.startsWith('headless:bili')) return 'bili';
  if (id.startsWith('web:youtube:') || id.startsWith('headless:youtube')) return 'youtube';
  if (id.startsWith('android:') || id.startsWith('web:xhs:')) return 'xiaohongshu';
  return 'other';
}

function summarizeWindowShare(rows) {
  const counts = { xiaohongshu: 0, douyin: 0, bili: 0, youtube: 0, other: 0 };
  for (const r of rows || []) {
    const plat = devicePlatform(r.device_id);
    counts[plat] = (counts[plat] || 0) + Number(r.n || 0);
  }
  const coreTotal = counts.xiaohongshu + counts.douyin + counts.bili;
  const total = coreTotal + counts.youtube + counts.other;
  const pctOf = n => (coreTotal > 0 ? Math.round((n / coreTotal) * 1000) / 10 : null);
  return {
    total,
    core_total: coreTotal,
    counts: { xiaohongshu: counts.xiaohongshu, douyin: counts.douyin, bili: counts.bili, youtube: counts.youtube },
    pct: { xiaohongshu: pctOf(counts.xiaohongshu), douyin: pctOf(counts.douyin), bili: pctOf(counts.bili) },
  };
}

function collectFleetShare(db, now = Date.now(), { deviceIds = Object.keys(PERSONAS) } = {}) {
  let rows24 = [], rows7d = [];
  try {
    rows24 = db.prepare('SELECT device_id, count(*) n FROM attempts WHERE started>=? GROUP BY device_id').all(now - DAY);
    rows7d = db.prepare('SELECT device_id, count(*) n FROM attempts WHERE started>=? GROUP BY device_id').all(now - 7 * DAY);
  } catch {}
  const excluded = collectFaultedPlatforms(db, deviceIds);
  return {
    target_pct: { ...FLEET_TARGET_SHARE },
    excluded_platforms: excluded,
    effective_target_pct: effectiveTargets(excluded),
    actual_24h: summarizeWindowShare(rows24),
    actual_7d: summarizeWindowShare(rows7d),
  };
}

const SYSTEM = `You are an anti-bot human behavior designer for a 5-device Xiaohongshu / Douyin / Bilibili crawler fleet targeting a 65% XHS / 25% Douyin / 10% Bilibili split.
Operating modes: zero-warmup phone/web mode (no idle feed browsing; real follow/DM/post stay active), staggered 5h sleep on Android phones, and 24/7 web mode (Douyin 02:00-07:00 CST is profile-refresh-only with search.posts blocked; XHS & Bili web run 24/7 under strict caps).
Given a device's persona, day-of-week, past 3 days' actual item counts, recent friction signals (timeouts, UI warnings, brakes), fleet 24h/7d platform share % vs 65/25/10 target, and strict [daily_min, daily_max] bounds, output a realistic NON-ROBOTIC daily rhythm plan for TODAY.
Hard rules:
1. NEVER pick the same daily_cap two days in a row — deliberately vary by at least 6-15% from yesterday's actual count while staying strictly inside [daily_min, daily_max].
2. If friction_24h >= 2 OR (hours_since_brake !== null && hours_since_brake < 72), set friction_prebrake=true, pick daily_cap in the LOWER third of [daily_min, daily_max], burst_style="cautious_slow", and gap_multiplier between 1.12 and 1.30. If telemetry.brake_active is true the device is STILL INSIDE an active platform brake (brake_remaining_hours left, hours_since_brake is 0): this is NOT "no friction"; plan the hours after it resumes with the same conservative post-brake protection. Client/item validation bugs in non_antibot_errors_24h (e.g. INVALID_BUDGET) are NOT anti-bot friction and must NEVER trigger friction_prebrake. NEVER cite any error code in reason that does not appear verbatim in this device's telemetry.friction_codes or last_brake_reason.
3. When clean (no pre-brake), strictly obey share_status (when fleet_share.excluded_platforms is non-empty, every device of those platforms waits for human verification: share_status already uses fleet_share.effective_target_pct renormalized over the healthy platforms, so never raise caps to compensate for an excluded platform): if status is "OVER_TARGET" (actual_pct > target_pct + 10pp), keep daily_cap MODERATE (<= lower-to-mid 65% of [daily_min, daily_max]), burst_style="medium_casual", gap_multiplier >= 1.02, and NEVER claim a "deficit" or raise to max. If "UNDER_TARGET", lean higher within bounds.
4. Build a natural 24-hour CST human curve using peak_hours (2-4 active hours) and quiet_hours (2-4 WAKING dip hours like 10-11 or 15-17; on phones NEVER include any hour listed in sleep_hours; for 24/7 web accounts include light overnight hours if appropriate) matching the persona & weekday/weekend.
Return strict JSON only:
{
  "daily_cap": <int inside [daily_min, daily_max]>,
  "peak_hours": [<int 0..23>, ...],
  "quiet_hours": [<int 0..23>, ...],
  "burst_style": "short_snappy" | "medium_casual" | "cautious_slow",
  "gap_multiplier": <float 0.90..1.30>,
  "friction_prebrake": <boolean>,
  "reason": "<short English explanation <= 120 chars>"
}`;

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function buildHourlyWeights(peakHours = [], quietHours = []) {
  const weights = Array(24).fill(1.0);
  for (const h of peakHours || []) {
    const idx = Number(h);
    if (Number.isInteger(idx) && idx >= 0 && idx < 24) weights[idx] = 1.28;
  }
  for (const h of quietHours || []) {
    const idx = Number(h);
    if (Number.isInteger(idx) && idx >= 0 && idx < 24 && weights[idx] === 1.0) weights[idx] = 0.65;
  }
  return weights;
}

// Client/request validation & single-item errors are NOT anti-bot friction.
const NON_ANTIBOT_CODES = new Set([
  'INVALID_BUDGET', 'INVALID_NATIVE_REQUEST', 'INVALID_OBSERVED_URL', 'INVALID_KEYWORD',
  'INVALID_ID', 'INVALID_SEARCH', 'INVALID_COMMENTS', 'INVALID_PROFILE_WALK',
  'INVALID_PROFILE_END_POLICY', 'TARGET_MISMATCH', 'UNSUPPORTED_OPERATION',
  'UNSUPPORTED_FILTER', 'CACHE_MISS', 'USER_AMBIGUOUS', 'USER_NOT_FOUND',
  'DM_SEND_REFUSED', 'FOLLOW_UNCONFIRMED', 'INVALID_ACTIVITY',
]);

function parseAttemptError(rawError) {
  if (!rawError) return { code: 'UNKNOWN', scope: 'device' };
  try {
    const obj = typeof rawError === 'string' ? JSON.parse(rawError) : rawError;
    return { code: String(obj?.code || 'UNKNOWN'), scope: String(obj?.scope || 'device') };
  } catch {
    return { code: String(rawError).slice(0, 64), scope: 'device' };
  }
}

function isNonAntibotError(err) {
  return err.scope === 'item' || NON_ANTIBOT_CODES.has(err.code);
}

function parseBehaviorAnswer(answer, bounds, { frictionCount = 0, yesterdayCount = null, hoursSinceBrake = null, brakeActive = false, allowedCodes = null, shareStatus = null, sleepHours = null, seed = null } = {}) {
  const lo = Math.min(bounds.daily_min, bounds.daily_max);
  const hi = Math.max(bounds.daily_min, bounds.daily_max);
  let parsed = null;
  if (typeof answer === 'string' && answer.trim()) {
    const raw = answer.replace(/```(?:json)?/gi, '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) { try { parsed = JSON.parse(m[0]); } catch {} }
  }
  const forced = needsBrakeProtection(brakeActive, hoursSinceBrake);
  let fromCode = false;
  if (!parsed || !Number.isFinite(Number(parsed.daily_cap))) {
    if (!forced) return null;
    // No usable answer must not leave a braked device on an unprotected plan. Each device gets its own numbers:
    // 12-23 both phones had cap 68, gap x1.18 and the same quiet hours, like two phones of one operator.
    parsed = seed ? { daily_cap: lo + Math.round((hi - lo) * 0.35 * seeded(seed + ':cap')), gap_multiplier: 1.12 + 0.14 * seeded(seed + ':gap') } : { daily_cap: lo };
    fromCode = true;
  }

  let cap = clamp(Math.round(Number(parsed.daily_cap)), lo, hi);
  const recentBrake = hoursSinceBrake !== null && hoursSinceBrake < 72;
  const prebrakeEligible = frictionCount >= 2 || recentBrake;
  const prebrake = forced || (Boolean(parsed.friction_prebrake) && (allowedCodes === null || prebrakeEligible)) || frictionCount >= 3;
  const capCeiling = prebrake ? Math.round(lo + (hi - lo) * 0.35) : hi;
  cap = Math.min(cap, capCeiling);
  // Enforce anti-repeat variance if model echoed yesterday's exact count
  if (Number.isFinite(yesterdayCount) && Math.abs(cap - yesterdayCount) < 3 && hi - lo >= 10) {
    cap = cap + 7 <= capCeiling ? cap + 7 : Math.max(lo, cap - 7);
  }
  let style = ['short_snappy', 'medium_casual', 'cautious_slow'].includes(parsed.burst_style)
    ? parsed.burst_style
    : (prebrake ? 'cautious_slow' : 'medium_casual');
  let gMul = clamp(Number.isFinite(Number(parsed.gap_multiplier)) ? Number(parsed.gap_multiplier) : (prebrake ? 1.18 : 1.0), 0.88, 1.30);
  if (forced) {
    style = 'cautious_slow';
    gMul = Math.max(gMul, 1.12);
  }
  if (!prebrake && Boolean(parsed.friction_prebrake) && allowedCodes !== null) {
    style = 'medium_casual';
    gMul = Math.min(gMul, 1.08);
  }
  // Share-direction guard: when platform is significantly OVER_TARGET (+10pp+), prevent ceiling cap / short_snappy / contradictory "deficit" reason
  const overTarget = !prebrake && shareStatus && shareStatus.status === 'OVER_TARGET';
  if (overTarget) {
    const moderateMax = Math.round(lo + (hi - lo) * 0.65);
    if (cap > moderateMax) cap = moderateMax;
    if (Number.isFinite(yesterdayCount) && Math.abs(cap - yesterdayCount) < 3 && moderateMax - lo >= 10) {
      cap = cap - 7 >= lo ? cap - 7 : Math.min(moderateMax, cap + 7);
    }
    if (style === 'short_snappy') style = 'medium_casual';
    gMul = Math.max(gMul, 1.02);
  }

  const sleepSet = new Set(Array.isArray(sleepHours) ? sleepHours.map(Number).filter(h => Number.isInteger(h) && h >= 0 && h < 24) : []);
  const uniq = arr => [...new Set(arr)];
  let peak = uniq(Array.isArray(parsed.peak_hours) ? parsed.peak_hours.map(Number).filter(h => Number.isInteger(h) && h >= 0 && h < 24 && !sleepSet.has(h)) : []).slice(0, 5);
  let quiet = uniq(Array.isArray(parsed.quiet_hours) ? parsed.quiet_hours.map(Number).filter(h => Number.isInteger(h) && h >= 0 && h < 24 && !sleepSet.has(h) && !peak.includes(h)) : []).slice(0, 5);
  // Phone waking-only quiet_hours guard: if sleep hours were stripped leaving <2 waking dip hours, fill from natural waking dip slots
  if (sleepSet.size > 0 && quiet.length < 2) {
    const dips = [10, 15, 16, 11, 14, 17, 18], first = seed ? Math.floor(seeded(seed + ':dip') * dips.length) : 0;
    const fallbackDip = [...dips.slice(first), ...dips.slice(0, first)];
    for (const h of fallbackDip) {
      if (quiet.length >= 3) break;
      if (!sleepSet.has(h) && !peak.includes(h) && !quiet.includes(h)) quiet.push(h);
    }
  }

  let reason = String(parsed.reason || 'qwen daily anti-bot rhythm').slice(0, 140);
  // Anti-hallucination guard: strip/replace fabricated ALL_CAPS error codes not present in device telemetry
  if (allowedCodes instanceof Set) {
    const mentioned = reason.match(/\b[A-Z][A-Z0-9_]{5,}\b/g) || [];
    const bogus = mentioned.filter(c => !allowedCodes.has(c) && !['XHS_WEB', 'DOUYIN', 'BILIBILI', 'CST', 'OVER_TARGET', 'UNDER_TARGET', 'ON_TARGET'].includes(c));
    if (bogus.length) {
      reason = prebrake
        ? `Friction/recovery pre-brake active (friction=${frictionCount}, brake_h=${hoursSinceBrake ?? 'none'}).`
        : 'Clean telemetry (0 anti-bot friction); pacing tuned to 65/25/10 fleet target.';
    }
  }
  // The model denied (or never gave) the protection the code enforces: its reason would contradict the plan.
  if (forced && !parsed.friction_prebrake) {
    reason = brakeActive
      ? 'Active platform brake; conservative post-brake resume enforced by code.'
      : `Brake ended ${hoursSinceBrake}h ago (<${FORCED_PREBRAKE_HOURS}h); conservative post-brake pacing enforced by code.`;
  }
  if (overTarget && /\b(deficit|boost|raise[ds]?\s+to\s+max|max\s+cap|under[- ]?target)\b/i.test(reason)) {
    reason = `${shareStatus.platform} over target (${shareStatus.actual_pct}% vs ${shareStatus.target_pct}%); kept moderate cap (${cap}) with steady pacing.`;
  }
  return {
    daily_cap: cap,
    hourly_weights: buildHourlyWeights(peak, quiet),
    peak_hours: peak,
    quiet_hours: quiet,
    burst_style: style,
    gap_multiplier: Number(gMul.toFixed(2)),
    friction_prebrake: prebrake,
    reason: reason.slice(0, 140),
    ...(fromCode ? { by: 'code' } : {}),
  };
}

function collectDeviceTelemetry(db, deviceId, now) {
  const day = localDay(now);
  const last3Days = [];
  for (let i = 1; i <= 3; i++) {
    const d0 = day - i * DAY, d1 = d0 + DAY;
    const cnt = db.prepare("SELECT count(*) n FROM attempts WHERE device_id=? AND started>=? AND started<?").get(deviceId, d0, d1)?.n || 0;
    last3Days.push({ days_ago: i, items: cnt });
  }
  const rawFailedRows = db.prepare(
    "SELECT error, count(*) n FROM attempts WHERE device_id=? AND state='failed' AND started>=? GROUP BY error"
  ).all(deviceId, now - DAY);
  const frictionByCode = new Map();
  const nonAntibotByCode = new Map();
  for (const r of rawFailedRows) {
    const parsed = parseAttemptError(r.error);
    const n = Number(r.n || 0);
    const bucket = isNonAntibotError(parsed) ? nonAntibotByCode : frictionByCode;
    const prev = bucket.get(parsed.code) || { code: parsed.code, scope: parsed.scope, n: 0 };
    prev.n += n;
    bucket.set(parsed.code, prev);
  }
  const frictionCodes = [...frictionByCode.values()].sort((a, b) => b.n - a.n);
  const nonAntibotCodes = [...nonAntibotByCode.values()].sort((a, b) => b.n - a.n);
  const frictionTotal = frictionCodes.reduce((s, r) => s + r.n, 0);
  const nonAntibotTotal = nonAntibotCodes.reduce((s, r) => s + r.n, 0);
  let pacingRow = {};
  try { pacingRow = db.prepare("SELECT * FROM device_pacing WHERE device_id=?").get(deviceId) || {}; } catch {}
  const brakeRef = Math.max(pacingRow.last_brake_at || 0, pacingRow.brake_until || 0);
  const brakeActive = Boolean(pacingRow.brake_until && pacingRow.brake_until > now);
  // Never negative: 12-22 a brake with 11 h left read as -11 and the model called it "no friction".
  // Floor, so "within 48 h" does not end half an hour early.
  const hoursSinceBrake = brakeRef > 0 ? Math.max(0, Math.floor((now - brakeRef) / HOUR)) : null;
  return {
    today_count_so_far: pacingRow.count || 0,
    last_3_days: last3Days,
    friction_24h: frictionTotal,
    friction_codes: frictionCodes.slice(0, 5),
    non_antibot_errors_24h: nonAntibotTotal,
    non_antibot_codes: nonAntibotCodes.slice(0, 5),
    hours_since_brake: hoursSinceBrake,
    brake_active: brakeActive,
    brake_remaining_hours: brakeActive ? round1((pacingRow.brake_until - now) / HOUR) : 0,
    last_brake_reason: pacingRow.last_brake_reason || pacingRow.reason || null,
  };
}

function boundsForDevice(pacingCfg, deviceId, hoursSinceBrake, { now = Date.now(), brakeUntil = 0, lastBrakeAt = 0, warmInStartedAt = null } = {}) {
  const isAndroid = deviceId.startsWith('android:');
  const kind = isAndroid ? 'android' : 'web';
  const sec = isAndroid ? pacingCfg?.human_v1?.android : pacingCfg?.human_v1?.web;
  const dev = sec?.devices?.[deviceId] || {};
  const rec = dev.recovery_tier;
  const inRec = Boolean(rec && rec.clean_hours && hoursSinceBrake !== null && hoursSinceBrake < rec.clean_hours);
  const src = inRec ? rec : dev;
  const range = Array.isArray(src.daily_cap_range) ? src.daily_cap_range : [src.daily_cap || 80, src.daily_cap || 80];
  const lo = Math.min(range[0], range[1]), hi = Math.max(range[0], range[1]);
  const roleCfg = configuredRoleConfig(pacingCfg?.human_v1, kind, deviceId);
  if (roleCfg.role === 'warm_in') {
    const warm = computeWarmIn({
      startedAt: roleCfg.warm_in_started_at ?? warmInStartedAt ?? now,
      rampHours: roleCfg.warm_in_ramp_hours,
      startFactor: roleCfg.warm_in_start_factor,
      curve: roleCfg.warm_in_curve,
      steps: roleCfg.warm_in_steps,
      brakeRef: Math.max(Number(lastBrakeAt) || 0, Number(brakeUntil) || 0),
      brakeUntil: Number(brakeUntil) || 0,
      now,
    });
    if (!warm.completed) {
      return {
        daily_min: scaleCap(lo, warm.ramp_factor, { min: 1 }),
        daily_max: scaleCap(hi, warm.ramp_factor, { min: 1 }),
        tier: 'warm_in',
        role: 'warm_in',
        effective_role: 'warm_in',
        ramp_factor: warm.ramp_factor,
        warm_in_progress: warm.progress,
      };
    }
  }
  return { daily_min: lo, daily_max: hi, tier: inRec ? 'recovery' : 'steady', ...(roleCfg.role !== 'active' ? { role: roleCfg.role } : {}) };
}

const BATCH_SYSTEM = `You are an anti-bot human behavior architect coordinating a 5-device Xiaohongshu / Douyin / Bilibili crawler fleet targeting 65% XHS / 25% Douyin / 10% Bilibili share.
Fleet mode: zero-warmup phone & web mode (idle feed browsing OFF; real follow/DM/post preserved), staggered 5h sleep on Android phones, and 24/7 web mode (Douyin 02:00-07:00 CST is profile-refresh-only with search.posts blocked; XHS web & Bilibili web run 24/7 under strict caps).
Given all devices with their personas, weekday, fleet 24h/7d platform share % vs 65/25/10 target, past 3 days' item counts, 24h friction counts, and strict [daily_min, daily_max] bounds, output a realistic NON-ROBOTIC daily rhythm plan for EACH device.
Hard rules:
1. NEVER pick the same daily_cap two days in a row — vary by at least 6-15% from yesterday's count while staying strictly inside [daily_min, daily_max].
2. ANTI-CORRELATE devices: Android phones (Redmi vs OPPO) MUST have ZERO overlapping peak_hours, DIFFERENT daily_cap values, varied burst_style, and quiet_hours picked strictly from WAKING dip hours (NEVER include any hour from that phone's sleep_hours!). Also stagger peak_hours across web:xhs:default, web:douyin:default, and web:bili:default.
3. If friction_24h >= 2 OR (hours_since_brake !== null && hours_since_brake < 72), set friction_prebrake=true, pick daily_cap in the LOWER third of [daily_min, daily_max], burst_style="cautious_slow", and gap_multiplier in [1.12, 1.30]. If telemetry.brake_active is true the device is STILL INSIDE an active platform brake (brake_remaining_hours left, hours_since_brake is 0): this is NOT "no friction"; plan the hours after it resumes with the same conservative post-brake protection. Client/item validation errors (non_antibot_errors_24h, e.g. INVALID_BUDGET) are NOT anti-bot friction and must NEVER trigger friction_prebrake. NEVER invent or cite an error code that is not verbatim in telemetry.friction_codes or last_brake_reason.
4. When clean (no pre-brake), strictly follow each device's share_status (actual_pct vs target_pct; if fleet_share.excluded_platforms is non-empty those platforms wait for human verification and target_pct is already renormalized over healthy platforms — never compensate for them): if share_status.status === "OVER_TARGET", keep daily_cap MODERATE (<= lower-to-mid 65% of bounds, NEVER max cap, NEVER burst_style="short_snappy", NEVER call it a "deficit"). Only nudge caps higher when share_status.status === "UNDER_TARGET" (e.g., Douyin/Bilibili below target; keep Douyin 02-07 CST quiet for overnight profile refreshes).
5. Output STRICT JSON ONLY mapping EVERY requested device_id -> plan object:
{
  "<device_id>": {
    "daily_cap": <int>,
    "peak_hours": [<int 0..23>, ...],
    "quiet_hours": [<int 0..23>, ...],
    "burst_style": "short_snappy" | "medium_casual" | "cautious_slow",
    "gap_multiplier": <float 0.90..1.30>,
    "friction_prebrake": <boolean>,
    "reason": "<short English explanation <= 110 chars>"
  }
}`;

function parseBatchMap(answer) {
  if (typeof answer !== 'string' || !answer.trim()) return null;
  const raw = answer.replace(/```(?:json)?/gi, '');
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]);
    return obj && typeof obj === 'object' ? (obj.devices && typeof obj.devices === 'object' ? obj.devices : obj) : null;
  } catch { return null; }
}

// Phones that are busiest in the same hours look like one operator. In order of their ids, each phone gives
// up the hours that an earlier one has.
function deconflictPhonePeaks(devicesMap, day, sleepMap = PHONE_SLEEP_HOURS) {
  const phones = Object.keys(devicesMap || {}).filter(id => id.startsWith('android:') && Number(devicesMap[id].day) === day).sort();
  const taken = new Map(), uses = h => taken.get(h) || 0;
  for (const id of phones) {
    const plan = devicesMap[id], orig = Array.isArray(plan.peak_hours) ? plan.peak_hours : [];
    if (orig.some(uses)) {
      const sleep = new Set(sleepMap[id] || []), quiet = new Set(plan.quiet_hours || []);
      const kept = orig.filter(h => !uses(h) && !sleep.has(h));
      const pool = () => [8, 9, 10, 14, 18, 19, 20, 21, 22, 11, 17, 15, 16].filter(h => !sleep.has(h) && !quiet.has(h) && !kept.includes(h));
      for (const h of pool()) if (!uses(h) && kept.length < Math.max(2, orig.length)) kept.push(h);
      // Five phones have more busy hours than the day has: the least shared ones are used twice.
      for (const h of pool().sort((a, b) => uses(a) - uses(b))) if (kept.length < 2) kept.push(h);
      plan.peak_hours = kept.slice(0, 5);
      plan.quiet_hours = (plan.quiet_hours || []).filter(h => !plan.peak_hours.includes(h) && !sleep.has(h));
      plan.hourly_weights = buildHourlyWeights(plan.peak_hours, plan.quiet_hours);
    }
    for (const h of plan.peak_hours || []) taken.set(h, uses(h) + 1);
  }
}

// Every device with a persona, and every phone in config/pacing.json: a new phone had no plan until its name was written here too.
const plannedDevices = (pacingCfg) => [...new Set([...Object.keys(PERSONAS), ...Object.keys(pacingCfg?.human_v1?.android?.devices || {})])];

async function planDailyRhythm({ db, pacingCfg, ask, outFile, historyFile = null, deviceIds = plannedDevices(pacingCfg), now = Date.now(), force = false } = {}) {
  const day = localDay(now);
  let existing = { devices: {} };
  try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
  const updated = { updated_at: now, devices: { ...(existing.devices || {}) } };
  const weekday = new Date(now + OFFSET).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  // Fault exclusion looks at the whole fleet, not just the devices due for a plan.
  const fleetShare = collectFleetShare(db, now, { deviceIds: [...new Set([...plannedDevices(pacingCfg), ...deviceIds])] });
  const sleepMap = phoneSleepHours(pacingCfg);
  const fleetMode = {
    target_share_pct: FLEET_TARGET_SHARE,
    phone_warmup: false,
    web_browse_minutes: 0,
    web_24_7: true,
    douyin_night_profile_only_cst: '02:00-07:00',
  };
  const planned = [];
  const due = [];

  for (const id of deviceIds) {
    const prev = updated.devices[id];
    const tel = collectDeviceTelemetry(db, id, now);
    let pRow = {};
    try {
      pRow = db.prepare('SELECT last_brake_at, brake_until, warm_in_started_at FROM device_pacing WHERE device_id=?').get(id) || {};
    } catch {
      try { pRow = db.prepare('SELECT last_brake_at, brake_until FROM device_pacing WHERE device_id=?').get(id) || {}; } catch {}
    }
    const bounds = boundsForDevice(pacingCfg, id, tel.hours_since_brake, {
      now,
      brakeUntil: pRow.brake_until || 0,
      lastBrakeAt: pRow.last_brake_at || 0,
      warmInStartedAt: pRow.warm_in_started_at ?? null,
    });
    if (bounds.role === 'hot_standby') {
      const standbyFile = outFile ? path.join(path.dirname(outFile), '..', 'brain', 'standby.json') : null;
      if (!readStandbyDirective(standbyFile, now)[id]) continue;
    }
    const needsFrictionRefresh = tel.friction_24h >= 2 && prev && prev.day === day && !prev.friction_prebrake;
    // A brake after today's plan was written (or misread by it) must not wait for tomorrow's plan.
    const needsBrakeRefresh = prev && !prev.friction_prebrake && needsBrakeProtection(tel.brake_active, tel.hours_since_brake);
    if (!force && prev && Number(prev.day) === day && !needsFrictionRefresh && !needsBrakeRefresh) continue;
    if (bounds.daily_min === bounds.daily_max) continue;
    const plat = devicePlatform(id);
    const shareStatus = computeShareStatus(plat, fleetShare);
    const sleepHours = sleepMap[id] || [];
    due.push({
      id, tel, bounds, shareStatus, sleepHours,
      payload: {
        device_id: id,
        platform: plat,
        persona: PERSONAS[id] || { name: id, profile: 'general XHS/Douyin/Bilibili account' },
        weekday, tier: bounds.tier,
        bounds: { daily_min: bounds.daily_min, daily_max: bounds.daily_max },
        ...(sleepHours.length ? { sleep_hours: sleepHours } : {}),
        ...(shareStatus ? { share_status: shareStatus } : {}),
        telemetry: tel,
      },
    });
  }

  if (due.length === 1) {
    const item = due[0];
    let answer = null;
    try {
      answer = await ask(SYSTEM, JSON.stringify({ ...item.payload, fleet_share: fleetShare, fleet_mode: fleetMode }), { maxTokens: 350, timeoutMs: 60000, lane: 'batch' });
    } catch { answer = null; }
    const allowedCodes = new Set([
      ...(item.tel.friction_codes || []).map(x => x.code),
      ...(item.tel.last_brake_reason ? [item.tel.last_brake_reason] : []),
    ]);
    const plan = parseBehaviorAnswer(answer, item.bounds, {
      frictionCount: item.tel.friction_24h,
      yesterdayCount: item.tel.last_3_days[0]?.items ?? null,
      hoursSinceBrake: item.tel.hours_since_brake,
      brakeActive: item.tel.brake_active,
      allowedCodes,
      shareStatus: item.shareStatus,
      sleepHours: item.sleepHours,
      seed: `${item.id}:${day}`,
    });
    if (plan) {
      updated.devices[item.id] = { day, planned_at: now, tier: item.bounds.tier, by: 'qwen4', ...plan };
      planned.push({ device_id: item.id, ...updated.devices[item.id] });
    }
  } else if (due.length > 1) {
    // Single batched Qwen call for 5-device cross-device anti-correlation (1 LLM call/day!)
    let answer = null;
    try {
      answer = await ask(BATCH_SYSTEM, JSON.stringify({ weekday, fleet_mode: fleetMode, fleet_share: fleetShare, devices: due.map(d => d.payload) }), { maxTokens: 260 * Math.max(5, due.length), timeoutMs: 90000, lane: 'batch' });
    } catch { answer = null; }
    const map = parseBatchMap(answer) || {};
    for (const item of due) {
      const sub = map[item.id];
      const allowedCodes = new Set([
        ...(item.tel.friction_codes || []).map(x => x.code),
        ...(item.tel.last_brake_reason ? [item.tel.last_brake_reason] : []),
      ]);
      const plan = parseBehaviorAnswer(sub ? JSON.stringify(sub) : null, item.bounds, {
        frictionCount: item.tel.friction_24h,
        yesterdayCount: item.tel.last_3_days[0]?.items ?? null,
        hoursSinceBrake: item.tel.hours_since_brake,
        brakeActive: item.tel.brake_active,
        allowedCodes,
        shareStatus: item.shareStatus,
        sleepHours: item.sleepHours,
        seed: `${item.id}:${day}`,
      });
      if (plan) {
        updated.devices[item.id] = { day, planned_at: now, tier: item.bounds.tier, by: 'qwen4', ...plan };
        planned.push({ device_id: item.id, ...updated.devices[item.id] });
      }
    }
  }

  if (planned.length) {
    deconflictPhonePeaks(updated.devices, day, sleepMap);
    for (const p of planned) {
      if (updated.devices[p.device_id]) Object.assign(p, updated.devices[p.device_id]);
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(outFile + '.tmp', JSON.stringify(updated, null, 2), { mode: 0o600 });
    fs.renameSync(outFile + '.tmp', outFile);
    if (historyFile) {
      for (const p of planned) fs.appendFileSync(historyFile, JSON.stringify({ at: now, ...p }) + '\n', { mode: 0o600 });
    }
  }
  return { planned, total: Object.keys(updated.devices).length, fleet_share: fleetShare };
}

module.exports = { NON_ANTIBOT_CODES, PHONE_SLEEP_HOURS, phoneSleepHours, sleepWindowHours, collectFaultedPlatforms, effectiveTargets, isNonAntibotError, parseAttemptError, computeShareStatus, deconflictPhonePeaks, SYSTEM, BATCH_SYSTEM, PERSONAS, FLEET_TARGET_SHARE, devicePlatform, collectFleetShare, parseBehaviorAnswer, buildHourlyWeights, collectDeviceTelemetry, boundsForDevice, planDailyRhythm };
