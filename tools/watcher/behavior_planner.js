'use strict';
// Qwen 3.8FN Anti-Bot Daily Rhythm Planner:
// Generates persona-shaped, anti-repeat daily caps, hourly activity curves, burst styles,
// and proactive friction pre-brakes within code-enforced hard bounds from config/pacing.json
// across all 5 active devices (65% XHS / 25% Douyin / 10% Bilibili fleet target).
const fs = require('node:fs');
const path = require('node:path');

const HOUR = 3600000, DAY = 24 * HOUR, OFFSET = 8 * HOUR;
const localDay = ms => Math.floor((ms + OFFSET) / DAY) * DAY - OFFSET;

const FLEET_TARGET_SHARE = { xiaohongshu: 65, douyin: 25, bili: 10 };

const PERSONAS = {
  'android:7e9c701e': { name: 'Redmi (阿杰)', profile: 'Shanghai tech worker / night owl; zero-warmup XHS crawl+social mode (follow/DM/post active), active lunch 12-13 and late evening 20-24 CST, sleeps 05-10' },
  'android:c7dee0b3': { name: 'OPPO (小满)', profile: 'Shanghai foodie on isolated Unicom IP; zero-warmup XHS crawl+social mode (follow/DM/post active), active morning 08-10, lunch 12-14, evening 19-23 CST, sleeps 23:30-04:30' },
  'web:xhs:default': { name: 'Web XHS (林夏)', profile: '24/7 conditional XHS web account (zero /browse warmup, strict daily/hourly/search caps); active daytime 09-18 and evening 19-23 CST with light overnight trickle' },
  'web:douyin:default': { name: 'Web Douyin', profile: '24/7 Shanghai F&B Douyin browser (25% fleet share); daytime discovery+profiles 08-22 CST, overnight 02-07 CST profile-refresh-only (search.posts hard-blocked at night)' },
  'web:bili:default': { name: 'Web Bilibili', profile: '24/7 Shanghai F&B Bilibili HTTP+WBI crawler (10% fleet share, zero phone contention, escalating backoff on RATE_LIMITED); steady daytime discovery+metrics and light overnight refresh' },
};

function devicePlatform(deviceId) {
  const id = String(deviceId || '');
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

function collectFleetShare(db, now = Date.now()) {
  let rows24 = [], rows7d = [];
  try {
    rows24 = db.prepare('SELECT device_id, count(*) n FROM attempts WHERE started>=? GROUP BY device_id').all(now - DAY);
    rows7d = db.prepare('SELECT device_id, count(*) n FROM attempts WHERE started>=? GROUP BY device_id').all(now - 7 * DAY);
  } catch {}
  return {
    target_pct: { ...FLEET_TARGET_SHARE },
    actual_24h: summarizeWindowShare(rows24),
    actual_7d: summarizeWindowShare(rows7d),
  };
}

const SYSTEM = `You are an anti-bot human behavior designer for a 5-device Xiaohongshu / Douyin / Bilibili crawler fleet targeting a 65% XHS / 25% Douyin / 10% Bilibili split.
Operating modes: zero-warmup phone/web mode (no idle feed browsing; real follow/DM/post stay active), staggered 5h sleep on Android phones, and 24/7 web mode (Douyin 02:00-07:00 CST is profile-refresh-only with search.posts blocked; XHS & Bili web run 24/7 under strict caps).
Given a device's persona, day-of-week, past 3 days' actual item counts, recent friction signals (timeouts, UI warnings, brakes), fleet 24h/7d platform share % vs 65/25/10 target, and strict [daily_min, daily_max] bounds, output a realistic NON-ROBOTIC daily rhythm plan for TODAY.
Hard rules:
1. NEVER pick the same daily_cap two days in a row — deliberately vary by at least 6-15% from yesterday's actual count while staying strictly inside [daily_min, daily_max].
2. If friction_24h >= 2 OR (hours_since_brake !== null && hours_since_brake < 72), set friction_prebrake=true, pick daily_cap in the LOWER third of [daily_min, daily_max], burst_style="cautious_slow", and gap_multiplier between 1.12 and 1.30. Client/item validation bugs in non_antibot_errors_24h (e.g. INVALID_BUDGET) are NOT anti-bot friction and must NEVER trigger friction_prebrake. NEVER cite any error code in reason that does not appear verbatim in this device's telemetry.friction_codes or last_brake_reason.
3. When clean (no pre-brake), adapt daily_cap intelligently within [daily_min, daily_max] using 7d/24h platform share % (lean higher in bounds if this platform is under its 65/25/10 target, moderate if over target).
4. Build a natural 24-hour CST human curve using peak_hours (2-4 active hours) and quiet_hours (2-4 WAKING dip hours like 10-11 or 15-17, NEVER sleep hours on phones; for 24/7 web accounts include light overnight hours if appropriate) matching the persona & weekday/weekend.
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

function parseBehaviorAnswer(answer, bounds, { frictionCount = 0, yesterdayCount = null, hoursSinceBrake = null, allowedCodes = null } = {}) {
  const lo = Math.min(bounds.daily_min, bounds.daily_max);
  const hi = Math.max(bounds.daily_min, bounds.daily_max);
  let parsed = null;
  if (typeof answer === 'string' && answer.trim()) {
    const raw = answer.replace(/```(?:json)?/gi, '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) { try { parsed = JSON.parse(m[0]); } catch {} }
  }
  if (!parsed || !Number.isFinite(Number(parsed.daily_cap))) return null;

  let cap = clamp(Math.round(Number(parsed.daily_cap)), lo, hi);
  const recentBrake = hoursSinceBrake !== null && hoursSinceBrake < 72;
  const prebrakeEligible = frictionCount >= 2 || recentBrake;
  const prebrake = (Boolean(parsed.friction_prebrake) && (allowedCodes === null || prebrakeEligible)) || frictionCount >= 3;
  if (prebrake) {
    const upperLowThird = Math.round(lo + (hi - lo) * 0.35);
    cap = Math.min(cap, upperLowThird);
  }
  // Enforce anti-repeat variance if model echoed yesterday's exact count
  if (Number.isFinite(yesterdayCount) && Math.abs(cap - yesterdayCount) < 3 && hi - lo >= 10) {
    cap = cap + 7 <= hi ? cap + 7 : Math.max(lo, cap - 7);
  }
  let style = ['short_snappy', 'medium_casual', 'cautious_slow'].includes(parsed.burst_style)
    ? parsed.burst_style
    : (prebrake ? 'cautious_slow' : 'medium_casual');
  let gMul = clamp(Number.isFinite(Number(parsed.gap_multiplier)) ? Number(parsed.gap_multiplier) : (prebrake ? 1.18 : 1.0), 0.88, 1.30);
  if (!prebrake && Boolean(parsed.friction_prebrake) && allowedCodes !== null) {
    style = 'medium_casual';
    gMul = Math.min(gMul, 1.08);
  }
  const peak = Array.isArray(parsed.peak_hours) ? parsed.peak_hours.map(Number).filter(h => Number.isInteger(h) && h >= 0 && h < 24).slice(0, 5) : [];
  const quiet = Array.isArray(parsed.quiet_hours) ? parsed.quiet_hours.map(Number).filter(h => Number.isInteger(h) && h >= 0 && h < 24).slice(0, 5) : [];
  let reason = String(parsed.reason || 'qwen daily anti-bot rhythm').slice(0, 140);
  // Anti-hallucination guard: strip/replace fabricated ALL_CAPS error codes not present in device telemetry
  if (allowedCodes instanceof Set) {
    const mentioned = reason.match(/\b[A-Z][A-Z0-9_]{5,}\b/g) || [];
    const bogus = mentioned.filter(c => !allowedCodes.has(c) && !['XHS_WEB', 'DOUYIN', 'BILIBILI', 'CST'].includes(c));
    if (bogus.length) {
      reason = prebrake
        ? `Friction/recovery pre-brake active (friction=${frictionCount}, brake_h=${hoursSinceBrake ?? 'none'}).`
        : 'Clean telemetry (0 anti-bot friction); pacing tuned to 65/25/10 fleet target.';
    }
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
  try { pacingRow = db.prepare("SELECT last_brake_at, brake_until, reason, count FROM device_pacing WHERE device_id=?").get(deviceId) || {}; } catch {}
  const brakeRef = Math.max(pacingRow.last_brake_at || 0, pacingRow.brake_until || 0);
  const hoursSinceBrake = brakeRef > 0 ? Math.round((now - brakeRef) / HOUR) : null;
  return {
    today_count_so_far: pacingRow.count || 0,
    last_3_days: last3Days,
    friction_24h: frictionTotal,
    friction_codes: frictionCodes.slice(0, 5),
    non_antibot_errors_24h: nonAntibotTotal,
    non_antibot_codes: nonAntibotCodes.slice(0, 5),
    hours_since_brake: hoursSinceBrake,
    last_brake_reason: pacingRow.reason || null,
  };
}

function boundsForDevice(pacingCfg, deviceId, hoursSinceBrake) {
  const isAndroid = deviceId.startsWith('android:');
  const sec = isAndroid ? pacingCfg?.human_v1?.android : pacingCfg?.human_v1?.web;
  const dev = sec?.devices?.[deviceId] || {};
  const rec = dev.recovery_tier;
  const inRec = Boolean(rec && rec.clean_hours && hoursSinceBrake !== null && hoursSinceBrake < rec.clean_hours);
  const src = inRec ? rec : dev;
  const range = Array.isArray(src.daily_cap_range) ? src.daily_cap_range : [src.daily_cap || 80, src.daily_cap || 80];
  return { daily_min: Math.min(range[0], range[1]), daily_max: Math.max(range[0], range[1]), tier: inRec ? 'recovery' : 'steady' };
}

const BATCH_SYSTEM = `You are an anti-bot human behavior architect coordinating a 5-device Xiaohongshu / Douyin / Bilibili crawler fleet targeting 65% XHS / 25% Douyin / 10% Bilibili share.
Fleet mode: zero-warmup phone & web mode (idle feed browsing OFF; real follow/DM/post preserved), staggered 5h sleep on Android phones, and 24/7 web mode (Douyin 02:00-07:00 CST is profile-refresh-only with search.posts blocked; XHS web & Bilibili web run 24/7 under strict caps).
Given all devices with their personas, weekday, fleet 24h/7d platform share % vs 65/25/10 target, past 3 days' item counts, 24h friction counts, and strict [daily_min, daily_max] bounds, output a realistic NON-ROBOTIC daily rhythm plan for EACH device.
Hard rules:
1. NEVER pick the same daily_cap two days in a row — vary by at least 6-15% from yesterday's count while staying strictly inside [daily_min, daily_max].
2. ANTI-CORRELATE devices: Android phones (Redmi vs OPPO) MUST have DIFFERENT peak_hours, DIFFERENT daily_cap values, varied burst_style, and quiet_hours picked from WAKING dip hours (never sleep hours). Also stagger peak_hours across web:xhs:default, web:douyin:default, and web:bili:default.
3. If friction_24h >= 2 OR (hours_since_brake !== null && hours_since_brake < 72), set friction_prebrake=true, pick daily_cap in the LOWER third of [daily_min, daily_max], burst_style="cautious_slow", and gap_multiplier in [1.12, 1.30]. Client/item validation errors (non_antibot_errors_24h, e.g. INVALID_BUDGET) are NOT anti-bot friction and must NEVER trigger friction_prebrake. NEVER invent or cite an error code that is not verbatim in telemetry.friction_codes or last_brake_reason.
4. When clean (no pre-brake), adapt caps within [daily_min, daily_max] to steer 7d/24h actual platform share toward 65% XHS / 25% Douyin / 10% Bilibili (e.g., nudge under-target Douyin or Bilibili higher within bounds; keep Douyin 02-07 CST low/quiet for overnight profile refreshes).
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

async function planDailyRhythm({ db, pacingCfg, ask, outFile, historyFile = null, deviceIds = Object.keys(PERSONAS), now = Date.now(), force = false } = {}) {
  const day = localDay(now);
  let existing = { devices: {} };
  try { existing = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch {}
  const updated = { updated_at: now, devices: { ...(existing.devices || {}) } };
  const weekday = new Date(now + OFFSET).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  const fleetShare = collectFleetShare(db, now);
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
    const bounds = boundsForDevice(pacingCfg, id, tel.hours_since_brake);
    const needsFrictionRefresh = tel.friction_24h >= 2 && prev && prev.day === day && !prev.friction_prebrake;
    if (!force && prev && Number(prev.day) === day && !needsFrictionRefresh) continue;
    if (bounds.daily_min === bounds.daily_max) continue;
    due.push({
      id, tel, bounds,
      payload: {
        device_id: id,
        platform: devicePlatform(id),
        persona: PERSONAS[id] || { name: id, profile: 'general XHS/Douyin/Bilibili account' },
        weekday, tier: bounds.tier,
        bounds: { daily_min: bounds.daily_min, daily_max: bounds.daily_max },
        telemetry: tel,
      },
    });
  }

  if (due.length === 1) {
    const item = due[0];
    let answer = null;
    try {
      answer = await ask(SYSTEM, JSON.stringify({ ...item.payload, fleet_share: fleetShare, fleet_mode: fleetMode }), { maxTokens: 350, timeoutMs: 60000 });
    } catch { answer = null; }
    const allowedCodes = new Set([
      ...(item.tel.friction_codes || []).map(x => x.code),
      ...(item.tel.last_brake_reason ? [item.tel.last_brake_reason] : []),
    ]);
    const plan = parseBehaviorAnswer(answer, item.bounds, {
      frictionCount: item.tel.friction_24h,
      yesterdayCount: item.tel.last_3_days[0]?.items ?? null,
      hoursSinceBrake: item.tel.hours_since_brake,
      allowedCodes,
    });
    if (plan) {
      updated.devices[item.id] = { day, planned_at: now, tier: item.bounds.tier, by: 'qwen3.8', ...plan };
      planned.push({ device_id: item.id, ...updated.devices[item.id] });
    }
  } else if (due.length > 1) {
    // Single batched Qwen call for 5-device cross-device anti-correlation (1 LLM call/day!)
    let answer = null;
    try {
      answer = await ask(BATCH_SYSTEM, JSON.stringify({ weekday, fleet_mode: fleetMode, fleet_share: fleetShare, devices: due.map(d => d.payload) }), { maxTokens: 1300, timeoutMs: 90000 });
    } catch { answer = null; }
    const map = parseBatchMap(answer) || {};
    for (const item of due) {
      const sub = map[item.id];
      const allowedCodes = new Set([
        ...(item.tel.friction_codes || []).map(x => x.code),
        ...(item.tel.last_brake_reason ? [item.tel.last_brake_reason] : []),
      ]);
      const plan = sub ? parseBehaviorAnswer(JSON.stringify(sub), item.bounds, {
        frictionCount: item.tel.friction_24h,
        yesterdayCount: item.tel.last_3_days[0]?.items ?? null,
        hoursSinceBrake: item.tel.hours_since_brake,
        allowedCodes,
      }) : null;
      if (plan) {
        updated.devices[item.id] = { day, planned_at: now, tier: item.bounds.tier, by: 'qwen3.8', ...plan };
        planned.push({ device_id: item.id, ...updated.devices[item.id] });
      }
    }
  }

  if (planned.length) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(outFile + '.tmp', JSON.stringify(updated, null, 2), { mode: 0o600 });
    fs.renameSync(outFile + '.tmp', outFile);
    if (historyFile) {
      for (const p of planned) fs.appendFileSync(historyFile, JSON.stringify({ at: now, ...p }) + '\n', { mode: 0o600 });
    }
  }
  return { planned, total: Object.keys(updated.devices).length, fleet_share: fleetShare };
}

module.exports = { NON_ANTIBOT_CODES, isNonAntibotError, parseAttemptError, SYSTEM, BATCH_SYSTEM, PERSONAS, FLEET_TARGET_SHARE, devicePlatform, collectFleetShare, parseBehaviorAnswer, buildHourlyWeights, collectDeviceTelemetry, boundsForDevice, planDailyRhythm };
