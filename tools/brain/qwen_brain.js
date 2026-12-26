'use strict';
// The brain of the watcher, in two tiers.
//   Tier 0  what needs no model: the watcher's own steps, as soon as an event or the snapshot names a device.
//   Tier 1  what code cannot tell apart: the local Qwen4 gets the snapshot, the evidence and what helped before, and may
//           name one playbook. Code checks the answer, and the PlaybookExecutor runs it like any other: red lines, breaker,
//           rate, state, and the checks 2 and 15 minutes later. A look at the screen is no answer: what was seen goes back,
//           and the second answer, the last one, has to act or to report. Both calls count for the hourly cap.
// Without a usable answer (503, timeout, broken JSON) Tier 0 and a fixed rule are all that happens. What crosses a red line,
// or failed twice already, goes to a person, once a day for each case.
// BRAIN_QWEN4_AUTONOMOUS=0 turns Tier 1 off; BRAIN_SHADOW_MODE=1 has it only write down what it would do.
//
// ctx (tools/watcher/fast_loop.js builds it): { db, runtime, env, now(), healer, steps, playbook(tool,args,meta), brain(),
//   recall(device,code,now), state, llm(), takeCall(), fetchImpl, look(device), saw(device,code,vision), alerted(device),
//   escalate({…}) }
const fs = require('node:fs');
const path = require('node:path');
const { PLAYBOOKS } = require('./playbooks');
const { notReady } = require('./playbook_fleet');
const { isDeviceRestedOff } = require('./playbook_autonomy');
const { screenOff, inUse } = require('./playbook_phone');
const { hasAuthOrRiskNode, isAccountRestrictedLabel } = require('../../service/auth_risk');
const { assertDirective, assertAdb, assertTap, assertSafeModalDismiss, safeLabel, refuse } = require('./red_lines');
const { findPoisonTargets } = require('../../service/poison_targets');
const { readDirective } = require('./directives');
const { assertWritable } = require('./live_guard');
const { devicePlatforms } = require('../../service/fleet_roles');
const { REPAIRABLE_UI_CODES } = require('../../service/failure_codes');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DEDUPE_MS = 10 * MIN;     // one device and one code, however often it comes
const STANDING_MS = 3 * HOUR;   // a state that stays just as it is
const STORM_MS = 30 * MIN;
const STORM = 3;                // this many of a kind in that time are more than bad luck
const TIMEOUT_MS = 45000;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const CAUSES = ['power', 'usb', 'network', 'platform_signal', 'app_or_observer', 'web_session', 'ui_popup', 'capacity', 'unknown'];

const isAutonomous = (env) => env?.BRAIN_QWEN4_AUTONOMOUS !== '0';
const isShadowMode = (env) => env?.BRAIN_SHADOW_MODE === '1';

const STUCK_TRIGGER_CODES = new Set(['XHS_ACCOUNT_RESTRICTED', 'CAPTURE_FAILED', 'CAPTURE_TIMEOUT']);
const STUCK_ESCAPE_COOLDOWN_MS = 10 * MIN;
function matchStuckEvent(e) {
  const labels = Array.isArray(e?.ui_labels) ? e.ui_labels : (Array.isArray(e?.diagnostics?.ui_labels) ? e.diagnostics.ui_labels : null);
  if (!labels || labels.length >= 3) return null;
  const nodes = labels.map((text) => ({ text }));
  if (hasAuthOrRiskNode(nodes) || labels.some(isAccountRestrictedLabel)) return null;
  if (e.type === 'device.post_control_probe') {
    if (e.note === 'degenerate_ui_dump' || e.degenerateDump === true) {
      return { code: 'STUCK_LOADING_SCREEN', why: 'Recent degenerate <3-label UI dump with zero auth/risk nodes' };
    }
    return null;
  }
  const code = eventCode(e);
  if (code && STUCK_TRIGGER_CODES.has(code)) {
    return { code, why: `Recent ${code} with <3 UI labels and zero auth/risk nodes` };
  }
  return null;
}
function findStuckScreenTrigger(ctx, d, seen, events, now) {
  const prev = ((ctx.state ??= {}).stuckEscape ??= {})[d.id] || null;
  // 10-minute per-device cooldown after any check/noop/escape prevents 15s lease/dump storms.
  if (prev && Number.isFinite(prev.checked_at) && now - prev.checked_at < STUCK_ESCAPE_COOLDOWN_MS) {
    return null;
  }
  const fg = String(seen?.display?.foreground_activity || '');
  if (/NoteDetailActivity/i.test(fg)) {
    return { code: 'STUCK_LOADING_SCREEN', why: `Idle phone foreground stuck on ${fg.slice(0, 80)}`, event_ts: now };
  }
  let since = now - STORM_MS;
  if (prev && Number.isFinite(prev.last_event_ts) && prev.last_event_ts > since) {
    since = prev.last_event_ts;
  }
  try {
    const brainDb = ctx.brain?.()?.db || ctx.healer?.ctx?.brain?.()?.db;
    const lastEp = brainDb?.prepare("SELECT max(ts_ms) ts FROM episodes WHERE device_id=? AND tool_name='phone.escape_stuck_screen'").get(d.id)?.ts;
    if (Number.isFinite(lastEp) && lastEp > since) since = lastEp;
  } catch {}
  for (let i = (events?.length || 0) - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.device_id !== d.id) continue;
    const ts = Number(e.at || 0);
    if (Number.isFinite(ts) && ts > 0 && ts <= since) continue;
    const matched = matchStuckEvent(e);
    if (matched) return { ...matched, event_ts: ts || now };
  }
  try {
    const rows = ctx.db.prepare(
      "SELECT type, payload, created FROM events WHERE created>? AND type IN ('device.incident','device.post_control_probe') AND json_extract(payload,'$.device_id')=? ORDER BY seq DESC LIMIT 10"
    ).all(since, d.id);
    for (const row of rows) {
      let payload;
      try { payload = JSON.parse(row.payload); } catch { continue; }
      const matched = matchStuckEvent({ ...payload, type: row.type, at: row.created });
      if (matched) return { ...matched, event_ts: Number(row.created || now) };
    }
  } catch {}
  return null;
}

// ---- tier 0 ----
// Each step (self_heal.js) looks at the device again itself and keeps its own waits, so asking every 15 seconds makes none
// of them act more often. Returns the names of the steps that broke.
async function runTier0(ctx, snapshot, events, now = ctx.now()) {
  if (!ctx.healer) return [];
  const { steps } = ctx;
  const broken = [];
  const step = async (name, ...args) => {
    try { await steps[name](...args); } catch (error) { broken.push(name); process.stderr.write(`[brain] ${name}: ${error.code || error.message}\n`); }
  };
  await step('holdCollectors', now);                               // fleet.clear_backpressure, fleet.apply_collector_backpressure
  // Quarantine repeated poison targets (>=2 consecutive platform-signal failures) to stop 16s re-dispatch loops.
  try {
    const activePoison = readDirective(ctx.healer.ctx, 'poison-targets', 'targets');
    for (const p of findPoisonTargets(ctx.db, now)) {
      if (activePoison[p.key]) continue;
      await ctx.playbook('queue.quarantine_poison_target', { platform: p.platform, op: p.op, device_kind: p.device_kind, target: p.target, reason: p.code }, { code: p.code, by: 'rule', why: `${p.count} consecutive platform-signal failures on target` });
    }
  } catch (error) {
    broken.push('poisonTargets');
    process.stderr.write(`[brain] poisonTargets: ${error.code || error.message}\n`);
  }
  const moved = new Set(events.filter((e) => e.type === 'device.presence').map((e) => e.device_id));
  for (const seen of snapshot.devices) {
    const d = ctx.db.prepare('SELECT * FROM devices WHERE id=?').get(seen.id);
    if (d?.kind === 'web') await step('cleanSession', d, now);     // web.clean_stale_session
    if (d?.kind !== 'android') continue;
    if (moved.has(d.id)) await step('followPower', d, now);        // phone.degrade_flapping_usb
    if (seen.network.wifi_enabled === false) await step('careForWifi', d, now);   // phone.wifi_enable_single
    if (seen.power.status !== 'charging') await step('savePower', d, now);        // phone.idle_power_save
    await step('coverFor', d);                                     // fleet.promote_hot_standby / fleet.demote_hot_standby
    // Automatic stuck-spinner escape for idle online Android phones (NoteDetailActivity or recent <3-label non-auth dump).
    const phoneCtx = ctx.healer?.ctx || { db: ctx.db, now: () => now };
    const isAsleep = (() => { try { return screenOff(phoneCtx, d.serial); } catch { return false; } })();
    if (d.health !== 'disconnected' && !inUse(phoneCtx, d.id) && !isAsleep) {
      const stuck = findStuckScreenTrigger(ctx, d, seen, events, now);
      if (stuck) {
        const prev = ((ctx.state ??= {}).stuckEscape ??= {})[d.id] || {};
        ctx.state.stuckEscape[d.id] = {
          checked_at: now,
          last_event_ts: Math.max(Number(prev.last_event_ts || 0), Number(stuck.event_ts || now)),
        };
        try {
          await ctx.playbook('phone.escape_stuck_screen', { device_id: d.id }, { code: stuck.code, by: 'rule', why: stuck.why });
        } catch (error) {
          broken.push('escapeStuckScreen');
          process.stderr.write(`[brain] escapeStuckScreen: ${error.code || error.message}\n`);
        }
      }
    }
    // Post-rest Class C canary probe: when XHS_ACCOUNT_RESTRICTED rest has elapsed, run 1 bounded canary read.
    let faults = {};
    try { faults = JSON.parse(d.faults || '{}') || {}; } catch {}
    const brakeUntil = Number(seen.pacing?.brake_until || 0);
    const restedOff = isDeviceRestedOff({ db: ctx.db, guard: ctx.healer?.ctx?.guard || ctx.guard }, d.id, now);
    if (d.health !== 'disconnected' && faults.xiaohongshu === 'XHS_ACCOUNT_RESTRICTED' && brakeUntil <= now && !restedOff) {
      try {
        await ctx.playbook('phone.canary_probe_and_restore', { device_id: d.id, platform: 'xiaohongshu' }, { code: 'XHS_ACCOUNT_RESTRICTED', by: 'rule', why: 'Class C rest elapsed; running bounded canary probe before restore' });
      } catch (error) {
        broken.push('canaryProbe');
        process.stderr.write(`[brain] canaryProbe: ${error.code || error.message}\n`);
      }
    }
  }
  return broken;
}

// ---- what tier 1 is asked about ----
const isMiss = (code) => REPAIRABLE_UI_CODES.has(code) || code === 'CONTROL_MISS' || code === 'UI_BLOCKED';
const AT_ONCE = new Set(['OBSERVER_DETACHED', 'APP_MAIN_PROCESS_MISMATCH', 'CAPTURE_FAILED']);
const WEB_STORM = /TIMEOUT|TIMEDOUT|HYDRAT|STATE_UNAVAILABLE|SESSION|WORKER|ECONN|PROFILE_BUSY/;
const eventCode = (e) => [e.code, e.reason].find((c) => typeof c === 'string' && CODE.test(c)) || (e.kind === 'control_miss' ? 'CONTROL_MISS' : e.kind === 'ui_blocked' ? 'UI_BLOCKED' : null);
const evidenceOf = (e) => ({ at: new Date(e.at).toISOString(), type: e.type, ...(e.kind ? { kind: e.kind } : {}), code: eventCode(e) });

// What the phone's own log said when the App or our observer went away (adapters/xhs-phone/consumer.js): the lines that name
// an end, or none. It is evidence of that failure and no failure of its own.
const AN_END = /FATAL|AndroidRuntime|has died|Killing|Force stopping|signal \d|lowmemory|OutOfMemory|ANR in|frida/i;
function crashLines(ctx, device_id, now) {
  const row = ctx.db.prepare(`SELECT payload FROM events WHERE json_extract(payload,'$.device_id')=? AND type='device.incident'
    AND json_extract(payload,'$.kind')='crash_tail' AND created>? ORDER BY seq DESC LIMIT 1`).get(device_id, now - STORM_MS);
  const lines = row ? String(JSON.parse(row.payload).logcat_tail).split('\n').filter((l) => AN_END.test(l)).slice(-6) : [];
  return lines.length ? [{ phone_log: lines.map((l) => l.trim().slice(0, 160)) }] : [];
}

// Cases for the model, the most urgent first. A state is a case when it is new or has changed, and again after three hours.
function findAnomalies(ctx, snapshot, events, now = ctx.now()) {
  const found = [];
  const recent = (ctx.state.recent ??= {});
  for (const e of events) {
    const code = e.kind === 'crash_tail' ? null : eventCode(e);
    const phone = String(e.device_id).startsWith('android:');
    const group = !code ? null : phone && AT_ONCE.has(code) ? 'gone' : phone && isMiss(code) ? 'miss' : !phone && e.type === 'unit.failed' && WEB_STORM.test(code) ? 'web' : null;
    if (group) (recent[`${e.device_id}|${group}`] ??= []).push({ ...evidenceOf(e), ms: e.at, labels: (e.labels || e.diagnostics?.ui_labels || []).slice(0, 12) });
  }
  for (const [key, list] of Object.entries(recent)) {
    const kept = list.filter((e) => now - e.ms < STORM_MS).slice(-6);
    if (!kept.length) { delete recent[key]; continue; }
    recent[key] = kept;
    const [device_id, group] = key.split('|');
    if (kept.length < (group === 'gone' ? 1 : STORM)) continue;
    const last = kept.at(-1);
    found.push({
      device_id, error_code: last.code, what: `${kept.length} time(s) in 30 minutes: ${[...new Set(kept.map((e) => e.code))].join(', ')}`,
      evidence: [...kept.map(({ ms, labels, ...e }) => e), ...(group === 'gone' ? crashLines(ctx, device_id, now) : [])], labels: last.labels, clears: key,
      ...(group === 'miss' ? { rule: { tool: 'vision.inspect_screen', args: { device_id } } } : {}),
    });
  }
  const active = new Set();
  const standing = (key, sig, anomaly) => {
    const was = ctx.state.standing?.[key];
    active.add(key);
    if (was?.sig !== sig || now - was.at >= STANDING_MS) found.push({ ...anomaly, standing: { key, sig } });
  };
  for (const [platform, p] of Object.entries(snapshot.platforms)) {
    const own = snapshot.devices.filter((d) => d.platform === platform);
    const phones = own.some((d) => d.kind === 'android');
    const code = { ANDROID_EXHAUSTED: phones && 'XHS_ANDROID_EXHAUSTED', ALL_EXHAUSTED: 'PLATFORM_EXHAUSTED', EXHAUSTED: 'PLATFORM_EXHAUSTED' }[p.tier_status];
    if (code) standing('tier:' + platform, JSON.stringify([code, own.map((d) => [d.id, d.health, d.faults, d.pacing.brake_until])]), { device_id: 'fleet:' + platform, error_code: code, what: `no ready ${code === 'XHS_ANDROID_EXHAUSTED' ? 'phone' : 'device'} for ${platform}`, evidence: [p] });
  }
  for (const d of snapshot.devices.filter((x) => x.kind === 'android')) {
    const power = [d.power.power_state, d.usb.flap_state].filter((s) => s !== 'NORMAL');
    const platform = [...Object.values(d.faults), ...(d.pacing.brake_until ? [d.pacing.reason] : [])].filter(Boolean);
    if (power.length && platform.length) standing('both:' + d.id, JSON.stringify([power, platform]), { device_id: d.id, error_code: 'POWER_AND_PLATFORM_FAILURE', what: `${power.join(', ')} together with ${platform.join(', ')}`, evidence: [{ power: d.power, usb: d.usb }] });
  }
  for (const f of ctx.findings?.() || []) if (CODE.test(f.code || '')) standing(`check:${f.device}|${f.code}`, f.kind, { device_id: f.device, error_code: f.code, what: f.what, evidence: [{ kind: f.kind }] });
  for (const key of Object.keys(ctx.state.standing || {})) if (!active.has(key)) delete ctx.state.standing[key];
  return found;
}

// ---- what it may answer ----
// Who covers for whom is a fixed rule (coverFor), so the model is not offered it.
const RULE_ONLY = new Set(['fleet.promote_hot_standby', 'fleet.demote_hot_standby']);
const USE = {
  'vision.inspect_screen': 'Look at the screen of one phone. Changes nothing.',
  'device.dismiss_harmless_popup': 'Close an upgrade, rating or notification popup by its exact "Later" or "Close" label.',
  'phone.adb_reconnect_single': 'Reconnect one phone that adb does not see.',
  'phone.usb_port_power_cycle': 'Switch the USB port of one lost phone off and on.',
  'phone.frida_recycle': 'Restart our own observer on one phone after an OBSERVER_* failure.',
  'phone.proxy_restart_and_verify': 'Restart the proxy of one phone and prove its exit.',
  'phone.thermal_charge_guard': 'Check the charge switch of one hot or full phone.',
  'phone.wifi_enable_single': 'Switch the Wi-Fi of one phone on again.',
  'phone.idle_power_save': 'Dim one resting phone that loses charge, and end an XHS that is busy unseen.',
  'phone.degrade_flapping_usb': 'Mark a USB link that keeps dropping, so that nothing switches its port or charger.',
  'device.recover_web_session': 'Return a web session after a transient failure; worker_restart also restarts its browser.',
  'web.clean_stale_session': 'Remove the lock of a dead browser and return its web session.',
  'device.soft_rest': 'Let a device that is out of service anyway rest longer.',
  'fleet.apply_collector_backpressure': 'Ask collectors to leave a platform alone while no device is ready for it.',
  'fleet.clear_backpressure': 'Tell collectors at once that a device is ready again.',
  'phone.clear_modal_and_home': 'Vision-verified dismissal of a harmless leftover modal (Got it / Later / Close) and return to Android Home.',
  'phone.escape_stuck_screen': 'Escape a stuck white loading spinner or blank NoteDetailActivity screen via bounded Back/Home (hard-refuses auth/captcha/restricted screens).',
  'phone.canary_probe_and_restore': 'After a Class C rest ends, run 1 safe canary read to verify API health before restoring dispatch or extending rest.',
  'fleet.rebalance_lane_overflow': 'Rebalance XHS overflow to healthy peer lanes and lift stale backpressure when peers have headroom.',
  'queue.quarantine_poison_target': 'Quarantine a target for 6h after >=2 consecutive platform-signal failures on the exact same (platform, target).',
};
const wire = (tool) => tool.replaceAll('.', '__');   // a function name has no dot
const unwire = (name) => String(name || '').replaceAll('__', '.');
const isLook = (tool) => Object.hasOwn(PLAYBOOKS, tool) && PLAYBOOKS[tool].observe === true;

// What every answer says beside its tool. It is part of each tool's schema, because a server that parses the calls itself
// (vLLM) leaves the text of the message empty: both answers of 12-25 lost their diagnosis there. REPORT is the call that
// mends nothing and only says this.
const REPORT = 'report';
const SAID = {
  diagnosis: { type: 'string', description: 'one plain English sentence: what is wrong, by the facts given' },
  root_cause_class: { type: 'string', enum: CAUSES },
  confidence: { type: 'number', minimum: 0, maximum: 1 },
  escalate: { type: 'boolean', description: 'true only when a person has to do something that no tool can do' },
  escalation_summary: { type: 'string', description: 'with escalate: what the person should do' },
};
const SAID_ALWAYS = ['diagnosis', 'root_cause_class', 'escalate'];
const speaking = ({ function: { parameters: p, ...f } }) => ({ type: 'function', function: { ...f, parameters: { ...p, properties: { ...SAID, ...p.properties }, required: [...SAID_ALWAYS, ...p.required] } } });
const REPORTING = speaking({ function: { name: REPORT, description: 'Mend nothing: say what is wrong, and whether a person has to do something.', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } });

function schemaOf(spec, values) {
  const properties = {};
  for (const [name, type] of Object.entries(spec.params)) {
    if (Array.isArray(type)) properties[name] = typeof type[0] === 'number' ? { type: 'integer', minimum: type[0], maximum: type[1] } : { type: 'string', enum: type };
    else if (type === 'dismiss_target') properties[name] = { type: 'string', description: 'the exact label of the close button' };
    else if (values[type]?.length) properties[name] = { type: 'string', enum: values[type] };
    else return null;
  }
  return { type: 'object', properties, required: Object.keys(spec.params).filter((n) => !spec.optional?.includes(n)), additionalProperties: false };
}
// The playbooks that can do something about this case, each with only the devices and codes of this case as its choices.
// One with an open breaker is not offered, nor a look at a dark screen. A rest is only for a device that is out: the model
// never slows one that works.
function toolsFor(ctx, anomaly, now = ctx.now()) {
  const fleet = /^fleet:(.+)$/.exec(anomaly.device_id)?.[1];
  const rows = ctx.db.prepare('SELECT * FROM devices ORDER BY id').all().filter((d) => (fleet ? devicePlatforms(d).includes(fleet) : d.id === anomaly.device_id));
  const platforms = fleet ? [fleet] : [...new Set(rows.flatMap(devicePlatforms))];
  const codes = [...new Set([anomaly.error_code, ...(anomaly.evidence || []).map((e) => e.code).filter(Boolean)])];
  return Object.entries(PLAYBOOKS).flatMap(([tool, spec]) => {
    if (RULE_ONLY.has(tool)) return [];
    const open = (id) => !!ctx.brain()?.isOpen(id, anomaly.error_code, tool, now);
    const free = rows.filter((d) => !open(d.id) && !(spec.observe && screenOff(ctx.healer.ctx, d.serial)));
    const ids = (kind) => free.filter((d) => d.kind === kind).map((d) => d.id);
    const targets = [...new Set((anomaly.evidence || []).map((e) => e.target).filter((t) => typeof t === 'string' && t.length > 0))];
    const parameters = schemaOf(spec, {
      phone: ids('android'), web: ids('web'), serial: free.filter((d) => d.kind === 'android' && d.serial).map((d) => d.serial),
      device: free.filter((d) => notReady(ctx.healer.ctx, d)).map((d) => d.id), platform: platforms.filter((p) => !open('fleet:' + p)), code: codes,
      target_id: targets,
    });
    return parameters ? [{ type: 'function', function: { name: wire(tool), description: USE[tool] || tool, parameters } }] : [];
  });
}

const say = (value, max = 300) => (typeof value === 'string' ? value.replace(/https?:\/\/\S+|[\w+/=-]{32,}/g, '…').replace(/\s+/g, ' ').trim().slice(0, max) : '') || null;
const plain = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
// Both forms of an answer: a native tool call with what it says among its arguments, and the JSON object the prompt
// describes. Only the first call counts. null: neither, or broken.
function parseDecision(message) {
  const call = message?.tool_calls?.[0]?.function;
  const text = String(message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  let body = null;
  let action = null;
  try { body = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] || 'null'); } catch { if (!call) return null; }
  if (call) {
    let args;
    try { args = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : call.arguments; } catch { return null; }
    if (!plain(args)) return null;
    const own = Object.entries(args);
    body = { ...(plain(body) ? body : text.trim() ? { diagnosis: text } : {}), ...Object.fromEntries(own.filter(([k]) => Object.hasOwn(SAID, k))) };
    action = call.name === REPORT ? null : { tool: unwire(call.name), args: Object.fromEntries(own.filter(([k]) => !Object.hasOwn(SAID, k))) };
  } else {
    if (!plain(body) || !['diagnosis', 'action', 'escalate'].some((k) => Object.hasOwn(body, k))) return null;
    if (body.action && body.action.tool !== REPORT) action = { tool: unwire(body.action.tool), args: body.action.args ?? {} };
  }
  if (action && (!action.tool || !plain(action.args))) return null;
  const confidence = Number(body.confidence ?? NaN);
  return {
    diagnosis: say(body.diagnosis), root_cause_class: CAUSES.includes(body.root_cause_class) ? body.root_cause_class : 'unknown',
    confidence: confidence >= 0 && confidence <= 1 ? confidence : null, action, code: body.error_code ?? null,
    escalate: body.escalate === true || body.escalate === 'true', escalation_summary: say(body.escalation_summary),
  };
}

const no = (code) => { throw Object.assign(new Error(code), { code, refused: true }); };
// Everything an answer may not contain, before anything runs. The playbook and its executor check again on their own.
function checkAction(ctx, { action: { tool, args }, code }, anomaly, tools, now) {
  const known = Object.hasOwn(PLAYBOOKS, tool);
  assertDirective({ [tool]: args });                                         // no cap, pace or brake, by any name or depth
  const line = [args.command, args.cmd, args.shell, args.argv, args.args].flat().filter((x) => typeof x === 'string').join(' ');
  if (line || (!known && /adb|shell|exec/i.test(tool))) assertAdb(args.serial, line.replace(/^\s*adb\s+/, '').split(/\s+/));
  if (/escape_stuck/i.test(tool) && /captcha|login|verif|restrict|own_account/i.test(`${anomaly.vision?.screen_class || ''} ${anomaly.vision?.subject || ''}`)) {
    refuse('RED_LINE_AUTH_SCREEN');
  }
  if (/tap|click|swipe|input|dismiss|clear_modal/i.test(tool)) {
    const target = args.label_or_box ?? args.label ?? args.box;
    if (/captcha|login|verif|restrict/i.test(`${anomaly.vision?.screen_class} ${anomaly.vision?.subject}`)) refuse('RED_LINE_AUTH_SCREEN');
    if (/clear_modal/i.test(tool)) {
      if (target !== undefined) assertSafeModalDismiss(anomaly.labels?.length ? anomaly.labels.map((text) => ({ text })) : [{ text: 'ok' }], target, anomaly.vision);
    } else if (anomaly.labels?.length) assertTap(anomaly.labels.map((text) => ({ text })), target);
    else if (!safeLabel(target)) refuse('RED_LINE_TAP_TARGET');
  }
  if (!known) no('PLAYBOOK_UNKNOWN');
  if (code !== null && code !== anomaly.error_code) no('CODE_INVENTED');
  const spec = PLAYBOOKS[tool];
  const offered = tools.find((t) => t.function.name === wire(tool))?.function.parameters;
  const device = (() => { try { return spec.device(args, ctx.healer.ctx); } catch { return null; } })();
  if (device && ctx.brain()?.isOpen(device, anomaly.error_code, tool, now)) no('CIRCUIT_OPEN');
  if (!offered) no('PLAYBOOK_NOT_OFFERED');
  const { properties, required } = offered;
  const fits = (p, v) => (p.enum ? p.enum.includes(v) : p.type === 'integer' ? Number.isInteger(v) && v >= p.minimum && v <= p.maximum : typeof v === 'string');
  const bad = Object.keys(args).find((k) => !Object.hasOwn(properties, k) || !fits(properties[k], args[k])) || required.find((k) => args[k] === undefined);
  if (bad) no(spec.params[bad] === 'code' ? 'CODE_INVENTED' : 'PLAYBOOK_ARGS_INVALID:' + bad);
}

// ---- asking ----
const lean = (value) => {
  if (Array.isArray(value)) return value.length ? value.map(lean) : undefined;
  if (!plain(value)) return value === null || value === false ? undefined : value;
  const kept = Object.entries(value).map(([k, v]) => [k, lean(v)]).filter(([, v]) => v !== undefined);
  return kept.length ? Object.fromEntries(kept) : undefined;
};
function promptFor(ctx, anomaly, snapshot, tools, now) {
  const system = `You keep a fleet of crawler devices (XHS phones, web sessions) at work. Code found the problem below. Its facts are correct: use only them and invent nothing.
Answer with exactly one tool call: the tool that can mend the cause, or "${REPORT}" when none can. Fill in diagnosis, root_cause_class and escalate every time. vision__inspect_screen changes nothing: you are told what is on the screen, and then you answer once more, for the last time.
Code enforces these rules, and an answer against them is thrown away:
- Nothing is tapped or typed on a login, CAPTCHA, verification or restriction screen. That is for a person: escalate.
- Pacing, caps, speed and brakes are never changed. A braked device waits for the end of its brake; there is nothing to mend.
- No adb or shell command, no tool, device or error code that is not listed.
- Set escalate only when a person has to do something that no tool can do.
If you cannot call tools, write only this JSON object and name the tool in "action", or null for none:
{"diagnosis":"one plain English sentence","root_cause_class":"${CAUSES.join('|')}","confidence":0.0,"action":{"tool":"name","args":{}} or null,"escalate":false,"escalation_summary":"what a person should do, or null"}`;
  const { generated_at, platforms, devices, queue, directives, brain } = snapshot;
  const user = JSON.stringify({
    problem: { device: anomaly.device_id, code: anomaly.error_code, what: anomaly.what, evidence: anomaly.evidence, screen: anomaly.labels?.length ? anomaly.labels : undefined, vision: anomaly.vision || undefined },
    fleet: lean({ generated_at, platforms, devices, queue, waits: directives.backpressure, standby: directives.standby, open_incidents: brain.active_incidents }),
    memory: ctx.recall(anomaly.device_id, anomaly.error_code, now) || undefined,   // at most 600 tokens, with the blocked tools (episodes.js)
    tools: Object.fromEntries(tools.map((t) => [unwire(t.function.name), Object.fromEntries(Object.entries(t.function.parameters.properties).map(([k, p]) => [k, p.enum || p.description || [p.minimum, p.maximum]]))])),
  });
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}
// What the model gets after its look. The text on the screen is somebody else's: it is told as something seen.
function afterLook(message, seen) {
  const told = JSON.stringify({ ...(seen.refused ? { no_look: seen.refused } : { on_screen: seen }), next: 'This was the only look. Answer for the last time: one tool that mends the cause, or report.' });
  const call = message.tool_calls?.[0];
  if (!call) return [{ role: 'assistant', content: String(message.content || '') }, { role: 'user', content: told }];
  const id = call.id || 'look';
  return [{ role: 'assistant', content: String(message.content || ''), tool_calls: [{ id, type: 'function', function: call.function }] }, { role: 'tool', tool_call_id: id, content: told }];
}
// The answer's message, or why there is none. A server that does not know `tools` is asked once more for the JSON object
// alone, and `plain` says so: its next question goes without them at once.
async function askModel(ctx, messages, tools, plain = false) {
  const source = ctx.llm();
  if (!source) return { error: 'MODEL_UNCONFIGURED' };
  const post = (withTools) => ctx.fetchImpl(source.base_url.replace(/\/$/, '') + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LLM-Lane': 'interactive' }, signal: AbortSignal.timeout(TIMEOUT_MS),
    body: JSON.stringify({ model: source.model, temperature: 0.1, max_tokens: 700, reasoning_effort: source.reasoning_effort || 'none', messages, ...(withTools ? { tools: [...tools.map(speaking), REPORTING], tool_choice: 'auto' } : {}) }),
  });
  try {
    if (!ctx.takeCall()) return { error: 'MODEL_BUDGET' };
    let res = await post(!plain);
    if (!plain && [400, 404, 422, 501].includes(res.status) && ctx.takeCall()) { plain = true; res = await post(false); }
    if (!res.ok) return { error: 'HTTP_' + res.status };
    const message = (await res.json())?.choices?.[0]?.message;
    return message ? { message, plain } : { error: 'MODEL_ANSWER_EMPTY' };
  } catch (error) { return { error: error?.name === 'TimeoutError' ? 'MODEL_TIMEOUT' : error instanceof SyntaxError ? 'MODEL_ANSWER_UNUSABLE' : 'MODEL_UNREACHABLE' }; }
}

// ---- tier 1 ----
const forget = (map, now, ms) => { for (const [key, at] of Object.entries(map)) if (now - at >= ms) delete map[key]; };
function record(ctx, name, entry) {
  const file = path.join(ctx.runtime, 'brain', name);
  assertWritable(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
}
// Tier 2, a person: once a day for each case, and never beside an alert that is already out for the device.
async function tellPerson(ctx, { device_id, error_code }, decision, reason, now) {
  const told = (ctx.state.told ??= {});
  const key = `${device_id}|${error_code}`;
  forget(told, now, DAY);
  if (told[key] !== undefined || ctx.alerted(device_id)) return false;
  told[key] = now;
  const sent = await ctx.escalate({ device_id, code: error_code, summary: decision.escalation_summary, why: decision.diagnosis, reason });
  if (!sent) delete told[key];
  return !!sent;
}
// One answer, checked: { asked, decision, status, reason? }, or only the reason why there is none.
async function decide(ctx, messages, it, tools, now, plain) {
  const asked = await askModel(ctx, messages, tools, plain);
  const decision = asked.message ? parseDecision(asked.message) : null;
  if (!decision) return { reason: asked.error || 'MODEL_ANSWER_UNUSABLE' };
  if (decision.action) try { checkAction(ctx, decision, it, tools, now); } catch (e) {
    if (!e.redLine && !e.refused) throw e;
    return { asked, decision, status: 'refused', reason: e.code, ...(e.redLine ? { red_line: true } : {}) };
  }
  return { asked, decision, status: decision.action ? 'proposed' : 'no_action' };
}
// The look a case may begin with: what was on the screen, or why nobody could look.
async function lookAt(ctx, { decision: { action, diagnosis }, status, reason }, code) {
  const serial = ctx.db.prepare('SELECT serial FROM devices WHERE id=?').get(String(action.args.device_id))?.serial;
  if (status !== 'proposed') return { refused: screenOff(ctx.healer.ctx, serial) ? 'PHONE_ASLEEP' : reason };
  const r = await ctx.playbook(action.tool, action.args, { code, by: 'qwen4', why: diagnosis });
  return r.ok ? { screen_class: r.screen_class, subject: r.subject, visible_error: say(r.visible_error, 200), confidence: r.confidence } : { refused: r.code };
}
// One case, from the question to the action. Never throws: whatever goes wrong ends in the fixed rule of the case.
async function runTier1(ctx, anomaly, snapshot, now = ctx.now()) {
  const { device_id, error_code } = anomaly;
  if (!isAutonomous(ctx.env) || !ctx.healer) return { status: 'off' };
  if (!CODE.test(error_code || '')) return { status: 'refused', code: 'CODE_INVALID' };
  const seen = (ctx.state.seen ??= {});
  forget(seen, now, DEDUPE_MS);
  if (seen[`${device_id}|${error_code}`] !== undefined) return { status: 'deduped' };
  seen[`${device_id}|${error_code}`] = now;
  const shadow = isShadowMode(ctx.env);
  const out = { at: new Date(now).toISOString(), device_id, error_code, what: anomaly.what, status: 'fallback' };
  const mark = () => { if (anomaly.standing) (ctx.state.standing ??= {})[anomaly.standing.key] = { sig: anomaly.standing.sig, at: now }; if (anomaly.clears) delete ctx.state.recent?.[anomaly.clears]; };
  try {
    const it = { ...anomaly, vision: anomaly.vision || ctx.look?.(device_id) || null };
    let tools = toolsFor(ctx, it, now);
    const messages = promptFor(ctx, it, snapshot, tools, now);
    let answer = await decide(ctx, messages, it, tools, now);
    const first = answer.decision;
    if (!shadow && !answer.red_line && first?.action && isLook(first.action.tool)) {
      out.looked = await lookAt(ctx, answer, error_code);
      // The red lines ask what is on the screen: they get it as the eye saw it.
      if (!out.looked.refused) { it.vision = out.looked; ctx.saw?.(device_id, error_code, out.looked); }
      tools = tools.filter((t) => !isLook(unwire(t.function.name)));
      const { message, plain } = answer.asked;
      answer = await decide(ctx, [...messages, ...afterLook(message, out.looked)], it, tools, now, plain);
    }
    Object.assign(out, answer, { asked: undefined });
    // No second answer: the case is not decided and comes again. A person the first one wanted is told all the same.
    if (!answer.decision) Object.assign(out, out.looked ? { status: 'looked', decision: first } : {});
    else mark();
    const { decision } = out;
    if (!shadow && out.status === 'proposed') {
      out.result = await ctx.playbook(decision.action.tool, decision.action.args, { code: error_code, by: 'qwen4', why: decision.diagnosis });
      out.status = out.result.ok ? 'acted' : 'refused';
      if (!out.result.ok) Object.assign(out, { reason: out.result.code, ...(out.result.red_line ? { red_line: true } : {}) });
    }
    const stuck = out.red_line || out.reason === 'CIRCUIT_OPEN';
    if (!shadow && decision && (decision.escalate || stuck)) out.escalated = await tellPerson(ctx, it, decision, stuck ? out.reason : null, now);
    // Nothing of the model's was started, but it was asked for something: the fixed rule of the case, if it has one.
    if (!shadow && anomaly.rule && !out.result && !out.looked && out.status !== 'no_action') out.rule = await ctx.playbook(anomaly.rule.tool, anomaly.rule.args, { code: error_code, by: 'rule', why: out.reason });
  } catch (error) { Object.assign(out, { status: 'fallback', reason: error.code || 'BRAIN_ERROR' }); }
  try { record(ctx, shadow ? 'shadow-decisions.jsonl' : 'decisions.jsonl', out); } catch (error) { process.stderr.write(`[brain] ${error.code || error.message}\n`); }
  if (out.status === 'fallback') process.stderr.write(`[brain] ${device_id} ${error_code}: ${out.reason}, fixed rules only\n`);
  return out;
}

module.exports = { isAutonomous, isShadowMode, runTier0, runTier1, findAnomalies, toolsFor, parseDecision, checkAction, DEDUPE_MS, SAID, REPORT };
