'use strict';
// Five bounded Qwen4 autonomous self-heal tools (UCC Flat Crawl-First V2):
//   1. phone.clear_modal_and_home        Vision-verified dismissal of harmless leftover modals + return to Home
//   2. phone.canary_probe_and_restore    1 safe canary read after Class C rest -> restore or extend cleanly (0 alert spam)
//   3. fleet.rebalance_lane_overflow     Rebalance overflow & lift stale backpressure when peer XHS lanes have headroom
//   4. queue.quarantine_poison_target    Quarantine (platform, target) for 6h after >=2 consecutive platform-signal failures
//   5. phone.escape_stuck_screen         Escape stuck white spinner / NoteDetailActivity via bounded Back -> Home (Red-Line #1 safe)
const { SHELL, assertSafeModalDismiss, safeLabel, TAP_REFUSED, refuse } = require('./red_lines');
const { readDirective, writeDirective } = require('./directives');
const { withPhone, deviceById, sameFailureSince, inUse, has } = require('./playbook_phone');
const { outReason, notReady, devicesFor, heldTier, anyReady, scopeOf, XHS } = require('./playbook_fleet');
const { countConsecutivePlatformFailures, poisonKey, DEFAULT_QUARANTINE_HOURS } = require('../../service/poison_targets');
const { isAuthCode, nodeLabel, hasAuthOrRiskNode, isAccountRestrictedLabel } = require('../../service/auth_risk');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const OVERFLOW_TTL = 2 * HOUR;
const CANARY_EXTEND_MIN = 240;
const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const parse = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };

function isDeviceRestedOff(ctx, deviceId, now = ctx?.now?.() ?? Date.now()) {
  if (typeof ctx?.guard?.mode === 'function') {
    try {
      const m = ctx.guard.mode(deviceId, now);
      if (m?.mode === 'off' && (m.until == null || Number(m.until) > now)) return true;
    } catch {}
  }
  const pauseUntil = Number(ctx?.guard?.state?.pauses?.[deviceId]?.until || 0);
  if (pauseUntil > now) return true;
  if (ctx?.db && has(ctx.db, 'device_modes')) {
    try {
      const row = ctx.db.prepare('SELECT mode, until FROM device_modes WHERE device_id=?').get(deviceId);
      if (row?.mode === 'off' && (row.until == null || Number(row.until) > now)) return true;
    } catch {}
  }
  return false;
}

const FORBIDDEN_VISION_CLASS_RE = /security_verification|login_wall|access_restricted|captcha/i;
const FORBIDDEN_VISION_SUBJECT_RE = /captcha_wall|own_account/i;
const VISION_STUCK_RE = /app_crash_or_blank|loading_spinner/i;

function parseForegroundActivity(text) {
  const s = String(text || '');
  const line = /mCurrentFocus=(?!null)(.*)/.exec(s)?.[1] || /mFocusedApp=(?!null)(.*)/.exec(s)?.[1] || '';
  const m = /\b([a-zA-Z0-9_.]+\/[a-zA-Z0-9_.$]+)\b/.exec(line);
  return m ? m[1] : null;
}

function usesRootInput(ctx, serial) {
  const raw = String(ctx?.env?.CRAWLER_ROOT_INPUT_SERIALS ?? process.env.CRAWLER_ROOT_INPUT_SERIALS ?? '');
  if (!raw) return false;
  return raw.split(',').map((s) => s.trim()).filter(Boolean).includes(serial);
}

async function pressKey(ctx, serial, kind) {
  const cmd = kind === 'home' ? SHELL.pressHome : SHELL.pressBack;
  const rootCmd = kind === 'home' ? SHELL.pressHomeRoot : SHELL.pressBackRoot;
  if (usesRootInput(ctx, serial)) {
    return ctx.adb(serial, ['shell', rootCmd]);
  }
  try {
    return await ctx.adb(serial, ['shell', cmd]);
  } catch (err) {
    const msg = `${err?.message || ''} ${err?.stderr || ''} ${err?.stdout || ''}`;
    if (/INJECT_EVENTS|SecurityException/i.test(msg) || Number(err?.code) === 255 || Number(err?.status) === 255) {
      return ctx.adb(serial, ['shell', rootCmd]);
    }
    throw err;
  }
}

async function readUiSafe(adb) {
  if (!adb || typeof adb.ui !== 'function') return null;
  try {
    const nodes = await Promise.resolve(adb.ui());
    return Array.isArray(nodes) ? nodes : null;
  } catch (err) {
    if (isAuthCode(err?.code) || err?.code === 'ACCOUNT_REQUIRED') refuse('RED_LINE_AUTH_SCREEN');
    return null;
  }
}

async function runEscapeStuckScreen(ctx, device, { code, blankOnly = false } = {}) {
  const sleep = ctx.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const winOut = await ctx.adb(device.serial, ['shell', SHELL.topWindowRead]).catch(() => '');
  const foregroundActivity = parseForegroundActivity(winOut);
  const adb = typeof ctx.screen === 'function' ? ctx.screen(device.serial) : null;
  const nodes = await readUiSafe(adb);
  const labels = Array.isArray(nodes) ? nodes.map(nodeLabel).filter(Boolean) : [];
  // Red-Line #1 Hard Guard: NEVER press Back/Home on auth/captcha/restricted screens.
  if (Array.isArray(nodes) && (hasAuthOrRiskNode(nodes) || labels.some(isAccountRestrictedLabel))) {
    refuse('RED_LINE_AUTH_SCREEN');
  }
  let seen = null;
  if (!blankOnly && typeof ctx.inspect === 'function' && (!Array.isArray(nodes) || nodes.length === 0 || labels.length === 0)) {
    seen = await ctx.inspect({ serial: device.serial, device_id: device.id, code, source: 'playbook' }).catch(() => null);
    if (seen?.status === 'ok') {
      if (FORBIDDEN_VISION_CLASS_RE.test(String(seen.screen_class || ''))
        || FORBIDDEN_VISION_SUBJECT_RE.test(String(seen.subject || ''))) {
        refuse('RED_LINE_AUTH_SCREEN');
      }
    }
  }
  const visionStuck = seen?.status === 'ok'
    && VISION_STUCK_RE.test(`${seen.screen_class || ''} ${seen.subject || ''} ${seen.visible_error || ''}`);
  if ((!Array.isArray(nodes) || nodes.length === 0) && !visionStuck) {
    return blankOnly ? { ok: true, already_clear: true, noop: true } : fail('SCREEN_UNREADABLE');
  }
  const isNoteDetail = /NoteDetailActivity/i.test(foregroundActivity || '');
  const isStuck = blankOnly
    ? (Array.isArray(nodes) && nodes.length > 0 && labels.length < 3)
    : ((Array.isArray(nodes) && nodes.length > 0 && labels.length < 3)
      || (isNoteDetail && Array.isArray(nodes) && labels.length < 5)
      || visionStuck);
  if (!isStuck) {
    return { ok: true, already_clear: true, noop: true, labels_after: labels.slice(0, 10), foreground_activity: foregroundActivity };
  }
  let labelsAfter = labels;
  for (let attempt = 1; attempt <= 2; attempt++) {
    await pressKey(ctx, device.serial, 'back');
    await sleep(800);
    const nextNodes = await readUiSafe(adb);
    labelsAfter = Array.isArray(nextNodes) ? nextNodes.map(nodeLabel).filter(Boolean) : [];
    if (Array.isArray(nextNodes) && (hasAuthOrRiskNode(nextNodes) || labelsAfter.some(isAccountRestrictedLabel))) {
      refuse('RED_LINE_AUTH_SCREEN');
    }
    if (labelsAfter.length >= 3) {
      return { ok: true, escaped: true, method: 'back', presses: attempt, labels_after: labelsAfter.slice(0, 10), foreground_activity: foregroundActivity };
    }
  }
  await pressKey(ctx, device.serial, 'home');
  await sleep(600);
  return { ok: true, escaped: true, method: 'home', presses: 2, labels_after: labelsAfter.slice(0, 10), foreground_activity: foregroundActivity };
}

function findSafeModalLabel(nodes) {
  if (!Array.isArray(nodes)) return null;
  for (const n of nodes) {
    const lbl = nodeLabel(n);
    if (lbl && safeLabel(lbl)) return lbl;
  }
  return null;
}

// 1. phone.clear_modal_and_home
const clearModalAndHome = {
  params: { device_id: 'phone', label_or_box: 'dismiss_target' },
  optional: ['label_or_box'],
  device: (a) => a.device_id,
  max: 3,
  per_ms: HOUR,
  check({ device_id }, ctx) {
    const d = deviceById(ctx, device_id);
    if (!d) return 'DEVICE_NOT_FOUND';
    if (d.health === 'disconnected') return 'PHONE_DISCONNECTED';
    return null;
  },
  async run({ device_id, label_or_box: requestedTarget }, ctx, { code }) {
    const device = deviceById(ctx, device_id);
    return withPhone(ctx, device, async () => {
      const adb = ctx.screen(device.serial);
      const nodes = await Promise.resolve(adb.ui()).catch(() => null);
      // Vision verification is mandatory before touching any modal.
      const seen = await ctx.inspect({ serial: device.serial, device_id, code, source: 'playbook' });
      if (seen?.status !== 'ok') return fail('VISION_' + String(seen?.status || 'unavailable').toUpperCase());
      if (/security_verification|login_wall|access_restricted|captcha/i.test(String(seen.screen_class || ''))
        || /captcha_wall|own_account/i.test(String(seen.subject || ''))) {
        refuse('RED_LINE_AUTH_SCREEN');
      }
      if (seen.screen_class !== 'popup' || seen.subject !== 'harmless_popup') {
        refuse('RED_LINE_POPUP_UNCONFIRMED');
      }
      const target = requestedTarget ?? findSafeModalLabel(nodes);
      if (!target) return fail('POPUP_TARGET_MISSING');
      assertSafeModalDismiss(nodes, target, seen);
      const done = await ctx.dismiss({
        adb,
        serial: device.serial,
        code,
        nodes,
        triage: {
          class: 'harmless_popup',
          dismiss_label: Array.isArray(target) ? null : target,
          dismiss_box: Array.isArray(target) ? target : null,
          reason: 'playbook_clear_modal_and_home',
        },
      });
      if (done?.guard_blocked) refuse(TAP_REFUSED[done.guard_blocked] || 'RED_LINE_AUTH_SCREEN');
      if (!done?.dismissed) return fail(done?.action === 'no_safe_target' ? 'POPUP_TARGET_MISSING' : 'SCREEN_UNCHANGED');
      await pressKey(ctx, device.serial, 'home');
      return { ok: true, tapped_label: done.tapped_label || (typeof target === 'string' ? target : null), returned_home: true };
    });
  },
  verify({ device_id }, ctx, { code, since }) {
    const d = deviceById(ctx, device_id);
    if (!d) return false;
    return !sameFailureSince(ctx, device_id, code, since);
  },
};

// 2. phone.canary_probe_and_restore
const canaryProbeAndRestore = {
  params: { device_id: 'phone', platform: 'platform' },
  optional: ['platform'],
  device: (a) => a.device_id,
  max: 2,
  per_ms: DAY,
  check({ device_id, platform = XHS }, ctx) {
    const d = deviceById(ctx, device_id);
    if (!d) return 'DEVICE_NOT_FOUND';
    if (d.health === 'disconnected') return 'PHONE_DISCONNECTED';
    if (inUse(ctx, device_id)) return 'DEVICE_BUSY';
    const faults = parse(d.faults, {});
    const fcode = faults[platform];
    if (!fcode || !isAuthCode(fcode)) return 'NO_CLASS_C_FAULT';
    const now = ctx.now();
    if (has(ctx.db, 'device_pacing')) {
      const p = ctx.db.prepare('SELECT brake_until FROM device_pacing WHERE device_id=?').get(device_id);
      if (p?.brake_until && p.brake_until > now) return 'CLASS_C_REST_ACTIVE';
    }
    if (isDeviceRestedOff(ctx, device_id, now)) return 'CLASS_C_REST_ACTIVE';
    return null;
  },
  async run({ device_id, platform = XHS }, ctx, meta = {}) {
    const device = deviceById(ctx, device_id);
    if (typeof ctx.canaryProbe !== 'function') return fail('CANARY_PROBE_UNAVAILABLE');
    // Escape a stuck <3-label white spinner (with zero auth/risk nodes) BEFORE running the canary read.
    if (typeof ctx.screen === 'function' && typeof ctx.adb === 'function') {
      try {
        await withPhone(ctx, device, () => runEscapeStuckScreen(ctx, device, { code: meta?.code || 'XHS_ACCOUNT_RESTRICTED', blankOnly: true }));
      } catch { /* Red-Line auth or transient check error: never press Back or block canary */ }
    }
    const probe = await ctx.canaryProbe({ device_id, serial: device.serial, platform });
    if (probe?.ok && probe.api_ok !== false) {
      const r = await ctx.api(`/v1/devices/${encodeURIComponent(device_id)}/recover`, {
        platform,
        clear_faults: true,
        unquarantine: true,
        canary_verified: true,
        by: 'brain-canary',
        reason: 'canary_probe_passed',
      });
      if (!r.ok) return fail(r.code || 'CANARY_RESTORE_FAILED');
      return { ok: true, restored: true, platform, http_status: probe.http_status || 200 };
    }
    // Canary still restricted (e.g. HTTP 461 / 300011): extend rest cleanly with zero alert spam.
    // MUST return ok: false so episodes.db NEVER falsely records a still-restricted phone as 'healed'.
    const rest = ctx.guard ? await ctx.guard.restAtLeast(device_id, CANARY_EXTEND_MIN, ['CANARY_STILL_RESTRICTED'], ctx.now()) : null;
    const canaryCode = probe?.code || 'XHS_ACCOUNT_RESTRICTED';
    return {
      ok: false,
      code: canaryCode,
      restored: false,
      extended_rest: true,
      alert_suppressed: true,
      canary_code: canaryCode,
      http_status: probe?.http_status ?? null,
      rest_until: rest?.until ?? null,
    };
  },
  verify({ device_id, platform = XHS }, ctx, { code, since, result }) {
    const d = deviceById(ctx, device_id);
    if (!d) return false;
    const faults = parse(d.faults, {});
    if (result?.restored) {
      return d.health === 'ready' && !d.quarantined && !faults[platform] && !sameFailureSince(ctx, device_id, code, since);
    }
    if (result?.extended_rest) {
      // Rest extension held cleanly: fault stayed intact (no premature dispatch loop).
      return Boolean(faults[platform]) || d.health === 'ready';
    }
    return false;
  },
};

// 3. fleet.rebalance_lane_overflow
const rebalanceLaneOverflow = {
  params: { from_device_id: 'device', platform: 'platform' },
  optional: ['platform'],
  device: (a) => 'fleet:' + (a.platform || XHS),
  max: 8,
  per_ms: DAY,
  check({ from_device_id, platform = XHS }, ctx) {
    const fromDev = deviceById(ctx, from_device_id);
    if (!fromDev) return 'DEVICE_NOT_FOUND';
    const bp = readDirective(ctx, 'backpressure', 'platforms')[platform] || null;
    const fromOut = Boolean(outReason(ctx, fromDev) || notReady(ctx, fromDev));
    if (!fromOut && !bp) return 'LANE_NOT_RESTING';
    const peers = devicesFor(ctx, platform).filter((d) => d.id !== from_device_id && !notReady(ctx, d));
    if (!peers.length) return 'NO_PEER_HEADROOM';
    return null;
  },
  async run({ from_device_id, platform = XHS }, ctx, { code }) {
    const now = ctx.now();
    const peers = devicesFor(ctx, platform).filter((d) => d.id !== from_device_id && !notReady(ctx, d));
    const peerIds = peers.map((d) => d.id);
    const expires_at = now + OVERFLOW_TTL;
    writeDirective(ctx, 'overflow', 'rebalance', platform, {
      from_device_id,
      platform,
      peer_lanes: peerIds,
      reason: code,
      since: now,
      expires_at,
    });
    let backpressure_cleared = false;
    const bp = readDirective(ctx, 'backpressure', 'platforms')[platform];
    if (bp && anyReady(ctx, heldTier(ctx, platform, scopeOf(bp)))) {
      writeDirective(ctx, 'backpressure', 'platforms', platform, null);
      backpressure_cleared = true;
    }
    return { ok: true, platform, from_device_id, peer_lanes: peerIds, backpressure_cleared, expires_at };
  },
  verify({ platform = XHS }, ctx, { result }) {
    const peers = devicesFor(ctx, platform).filter((d) => result.peer_lanes?.includes(d.id));
    if (!peers.some((d) => !notReady(ctx, d))) return false;
    if (result.backpressure_cleared && readDirective(ctx, 'backpressure', 'platforms')[platform]) return false;
    return ctx.now() >= result.expires_at || Boolean(readDirective(ctx, 'overflow', 'rebalance')[platform]);
  },
};

// 4. queue.quarantine_poison_target
const quarantinePoisonTarget = {
  params: { platform: 'platform', target: 'target_id', reason: 'code', op: 'op_name', device_kind: ['android', 'web', 'headless', '*'], hours: [1, 12] },
  optional: ['op', 'device_kind', 'hours'],
  device: (a) => 'fleet:' + a.platform,
  max: 20,
  per_ms: DAY,
  check({ platform, target, op = '*', device_kind = '*' }, ctx) {
    const since = ctx.now() - DEFAULT_QUARANTINE_HOURS * HOUR;
    const stats = countConsecutivePlatformFailures(ctx.db, platform, target, { op, deviceKind: device_kind, since });
    if (stats.count < 2) return 'INSUFFICIENT_CONSECUTIVE_FAILURES';
    return null;
  },
  async run({ platform, target, reason, op = '*', device_kind = '*', hours = DEFAULT_QUARANTINE_HOURS }, ctx) {
    const now = ctx.now();
    const stats = countConsecutivePlatformFailures(ctx.db, platform, target, { op, deviceKind: device_kind, since: now - DEFAULT_QUARANTINE_HOURS * HOUR });
    const key = poisonKey({ platform, op, deviceKind: device_kind, target });
    const expires_at = now + hours * HOUR;
    writeDirective(ctx, 'poison-targets', 'targets', key, {
      platform,
      op,
      device_kind,
      target,
      reason,
      consecutive_failures: stats.count,
      quarantine_hours: hours,
      since: now,
      expires_at,
    });
    return { ok: true, key, platform, op, device_kind, target, reason, consecutive_failures: stats.count, quarantine_hours: hours, expires_at };
  },
  verify({ platform, target, op = '*', device_kind = '*' }, ctx, { since, result }) {
    const key = poisonKey({ platform, op, deviceKind: device_kind, target });
    const active = readDirective(ctx, 'poison-targets', 'targets')[key];
    if (ctx.now() < result.expires_at && !active) return false;
    const clauses = [
      "json_extract(r.payload,'$.platform')=?",
      "a.started>?",
      "coalesce(json_extract(u.target,'$.user_id'),json_extract(u.target,'$.post_id'),json_extract(u.target,'$.keyword'),json_extract(u.target,'$.place_id'),json_extract(u.target,'$.url'))=?",
    ];
    const bind = [platform, since, target];
    if (op !== '*') { clauses.push("json_extract(r.payload,'$.operation')=?"); bind.push(op); }
    if (device_kind !== '*') { clauses.push('d.kind=?'); bind.push(device_kind); }
    const redispatched = ctx.db.prepare(`
      SELECT 1 FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id JOIN devices d ON d.id=a.device_id
      WHERE ${clauses.join(' AND ')} LIMIT 1
    `).get(...bind);
    return !redispatched;
  },
};

// 5. phone.escape_stuck_screen
const escapeStuckScreen = {
  params: { device_id: 'phone' },
  device: (a) => a.device_id,
  max: 3,
  per_ms: HOUR,
  check({ device_id }, ctx) {
    const d = deviceById(ctx, device_id);
    if (!d) return 'DEVICE_NOT_FOUND';
    if (d.health === 'disconnected') return 'PHONE_DISCONNECTED';
    if (inUse(ctx, device_id)) return 'DEVICE_BUSY';
    return null;
  },
  async run({ device_id }, ctx, { code }) {
    const device = deviceById(ctx, device_id);
    return withPhone(ctx, device, () => runEscapeStuckScreen(ctx, device, { code }));
  },
  verify({ device_id }, ctx, { code, since }) {
    const d = deviceById(ctx, device_id);
    if (!d) return false;
    return !sameFailureSince(ctx, device_id, code, since);
  },
};

module.exports = {
  PLAYBOOKS: {
    'phone.clear_modal_and_home': clearModalAndHome,
    'phone.canary_probe_and_restore': canaryProbeAndRestore,
    'phone.escape_stuck_screen': escapeStuckScreen,
    'fleet.rebalance_lane_overflow': rebalanceLaneOverflow,
    'queue.quarantine_poison_target': quarantinePoisonTarget,
  },
  findSafeModalLabel,
  isDeviceRestedOff,
  parseForegroundActivity,
  CANARY_EXTEND_MIN,
  OVERFLOW_TTL,
};
