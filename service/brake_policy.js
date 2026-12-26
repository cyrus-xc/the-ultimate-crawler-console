'use strict';
const fs = require('node:fs');
const _overflowCache = new Map();

function readOverflowGrant(overflowFile, deviceId, now = Date.now()) {
  if (!overflowFile || !deviceId) return null;
  let data = null;
  try {
    const st = fs.statSync(overflowFile);
    const cached = _overflowCache.get(overflowFile);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) data = cached.data;
    else {
      data = JSON.parse(fs.readFileSync(overflowFile, 'utf8'));
      _overflowCache.set(overflowFile, { mtimeMs: st.mtimeMs, size: st.size, data });
    }
  } catch {
    _overflowCache.delete(overflowFile);
    return null;
  }
  const map = data?.rebalance && typeof data.rebalance === 'object' ? data.rebalance : {};
  for (const entry of Object.values(map)) {
    if (!entry || Number(entry.expires_at) <= now) continue;
    if (entry.from_device_id === deviceId) continue;
    if (Array.isArray(entry.peer_lanes) && entry.peer_lanes.includes(deviceId)) return entry;
  }
  return null;
}
// 3-Class Safety Brake classification for UCC Flat Crawl-First V2:
//   Class A: transient UI / Frida / app glitches -> 0h brake, short 2-5m cooldown, never enters 24h 0.65x post-Class-C cap.
//   Class B: soft risk -> targeted op cooldown (Douyin search.posts verification 30-90m), escalating rate-limit
//            backoff (RATE_LIMITED), or soft phone rest (XHS_NOTE_IDS_ALTERED: 2-4h first w/o recovery_tier,
//            6-10h repeat <12h).
//   Class C: hard risk (XHS_ACCOUNT_RESTRICTED 461/300011, LOGIN_REQUIRED, LOGIN_OR_VERIFICATION_REQUIRED,
//            XHS_ACCESS_RESTRICTED, non-Douyin-search verification/captcha) -> 8-12h clean rest (18-24h repeat).

const DEFAULT_CLASS_A = Object.freeze({
  codes: [
    'UI_BLOCKED_BY_OVERLAY',
    'OBSERVER_DETACHED',
    'APP_MAIN_PROCESS_MISMATCH',
    'APP_NOT_READY',
    'CAPTURE_TIMEOUT',
    'DOUYIN_WORKER_PROTOCOL',
  ],
  cooldown_min: [2, 5],
});

const DEFAULT_CLASS_B_DOUYIN_SEARCH = Object.freeze({
  device_prefix: 'web:douyin:',
  op: 'search.posts',
  codes: ['VERIFICATION_REQUIRED', 'CRAWLER_VERIFICATION_REQUIRED'],
  op_cooldown_min: [30, 90],
});

const DEFAULT_CLASS_B_NOTE_IDS = Object.freeze({
  codes: ['XHS_NOTE_IDS_ALTERED'],
  repeat_window_h: 12,
  first_hours: [2, 4],
  repeat_hours: [6, 10],
  recovery_tier_on_first: false,
});

const DEFAULT_CLASS_C = Object.freeze({
  codes: [
    'XHS_ACCOUNT_RESTRICTED',
    'LOGIN_REQUIRED',
    'LOGIN_OR_VERIFICATION_REQUIRED',
    'XHS_ACCESS_RESTRICTED',
    'CRAWLER_ACCESS_RESTRICTED',
    'ACCESS_RESTRICTED',
    'VERIFICATION_REQUIRED',
    'CRAWLER_VERIFICATION_REQUIRED',
    'PHONE_CAPTCHA',
  ],
  repeat_window_h: 24,
  first_hours: [8, 12],
  repeat_hours: [18, 24],
});

function classifyBrakeSignal({ profile, deviceId, op, code }) {
  if (!code) return null;
  const bc = profile?.brake_classes || null;

  // Class A: transient UI / Frida / app glitches -> 0h brake, 2-5m cooldown
  const classACfg = bc?.class_a || DEFAULT_CLASS_A;
  const classACodes = new Set(classACfg.codes || DEFAULT_CLASS_A.codes);
  if (classACodes.has(code)) {
    return {
      kind: 'class_a',
      cooldown_min: Array.isArray(classACfg.cooldown_min) ? classACfg.cooldown_min : DEFAULT_CLASS_A.cooldown_min,
    };
  }

  // Class B1: RATE_LIMITED escalating backoff
  const rlCfg = bc?.class_b?.rate_limit || profile?.rate_limit_backoff || {
    codes: ['RATE_LIMITED'],
    cooldown_min: [15, 30],
    repeat_window_h: 2,
    repeat_cooldown_min: [60, 120],
  };
  if ((rlCfg.codes || ['RATE_LIMITED']).includes(code)) {
    return { kind: 'class_b_rate_limit', cfg: rlCfg };
  }

  // Class B2: Douyin search.posts verification -> targeted 30-90m op-specific cooldown (keep other ops running)
  const dyCfg = bc?.class_b?.douyin_search_verification || DEFAULT_CLASS_B_DOUYIN_SEARCH;
  const dyPrefix = dyCfg.device_prefix || 'web:douyin:';
  const dyOp = dyCfg.op || 'search.posts';
  if (String(deviceId || '').startsWith(dyPrefix) && op === dyOp && (dyCfg.codes || DEFAULT_CLASS_B_DOUYIN_SEARCH.codes).includes(code)) {
    return {
      kind: 'class_b_op_cooldown',
      op: dyOp,
      cooldown_min: Array.isArray(dyCfg.op_cooldown_min) ? dyCfg.op_cooldown_min : DEFAULT_CLASS_B_DOUYIN_SEARCH.op_cooldown_min,
    };
  }

  // Class B3: XHS_NOTE_IDS_ALTERED -> 2-4h first rest (no 24h 0.65x post-Class-C cap), 6-10h repeat <12h
  const altCfg = bc?.class_b?.note_ids_altered || DEFAULT_CLASS_B_NOTE_IDS;
  if ((altCfg.codes || DEFAULT_CLASS_B_NOTE_IDS.codes).includes(code)) {
    return {
      kind: 'class_b_soft_brake',
      repeat_window_h: Number(altCfg.repeat_window_h) || 12,
      first_hours: Array.isArray(altCfg.first_hours) ? altCfg.first_hours : DEFAULT_CLASS_B_NOTE_IDS.first_hours,
      repeat_hours: Array.isArray(altCfg.repeat_hours) ? altCfg.repeat_hours : DEFAULT_CLASS_B_NOTE_IDS.repeat_hours,
      recovery_tier_on_first: Boolean(altCfg.recovery_tier_on_first),
    };
  }

  // Class C: hard risk -> 8-12h clean rest (18-24h repeat)
  const classCCfg = bc?.class_c || null;
  const legacyBrake = profile?.brake || {};
  const classCCodes = new Set([
    ...(classCCfg?.codes || DEFAULT_CLASS_C.codes),
    ...(Array.isArray(legacyBrake.codes) ? legacyBrake.codes : []),
  ]);
  // Never let Class A leak back in through a synthetic profile's brake.codes
  for (const a of classACodes) classCCodes.delete(a);
  if (classCCodes.has(code)) {
    const legacyStripped = profile?.brake && !Array.isArray(legacyBrake.first_hours) && !Array.isArray(legacyBrake.repeat_hours);
    const hasCustomFirst = legacyStripped ? null
      : (Array.isArray(classCCfg?.first_hours) && classCCfg.first_hours.length === 2
        ? classCCfg.first_hours
        : (Array.isArray(legacyBrake.first_hours) && legacyBrake.first_hours.length === 2 ? legacyBrake.first_hours : null));
    const hasCustomRepeat = legacyStripped ? null
      : (Array.isArray(classCCfg?.repeat_hours) && classCCfg.repeat_hours.length === 2
        ? classCCfg.repeat_hours
        : (Array.isArray(legacyBrake.repeat_hours) && legacyBrake.repeat_hours.length === 2 ? legacyBrake.repeat_hours : null));
    return {
      kind: 'class_c',
      repeat_window_h: (typeof legacyBrake.repeat_window_h === 'number' && legacyBrake.repeat_window_h !== 24) ? legacyBrake.repeat_window_h : Number(classCCfg?.repeat_window_h ?? legacyBrake.repeat_window_h ?? 24),
      first_hours: hasCustomFirst,
      repeat_hours: hasCustomRepeat,
      after_wake_min: legacyBrake.after_wake_min || [10, 40],
    };
  }

  return null;
}

module.exports = {
  readOverflowGrant,
  DEFAULT_CLASS_A,
  DEFAULT_CLASS_B_DOUYIN_SEARCH,
  DEFAULT_CLASS_B_NOTE_IDS,
  DEFAULT_CLASS_C,
  classifyBrakeSignal,
};
