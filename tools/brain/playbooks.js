'use strict';
// The bounded actions the watcher and its local model can take. The model names one; code checks
// the arguments, the circuit breaker, the rate and the state, writes a pending episode, acts, and
// checks 2 and 15 minutes later whether it held. No shell, no code change, and no way past the
// red lines (red_lines.js).
const { PLAYBOOKS: PHONE } = require('./playbook_phone');
const { PLAYBOOKS: PHONE_POWER } = require('./playbook_phone_power');
const { PLAYBOOKS: FLEET } = require('./playbook_fleet');
const { PLAYBOOKS: WEB } = require('./playbook_web');
const { PLAYBOOKS: AUTONOMY } = require('./playbook_autonomy');
const { SERIAL, safeLabel, assertAdb, assertServiceCall } = require('./red_lines');
const { parseDismissBox } = require('../watcher/vision_triage');
const { PLATFORMS, OPERATIONS } = require('../../service/contract');

const MIN = 60000;
const FIRST_CHECK = 2 * MIN;
const LAST_CHECK = 15 * MIN;
const PLAYBOOKS = Object.freeze({ ...PHONE, ...PHONE_POWER, ...FLEET, ...WEB, ...AUTONOMY });
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
// The action never started, so there is no outcome to remember and no strike to give.
const NOT_STARTED = new Set(['DEVICE_BUSY', 'SERVICE_UNREACHABLE', 'SERVICE_UNCONFIGURED', 'NOTHING_TO_RECYCLE']);
const parse = (text) => { try { return JSON.parse(text) || {}; } catch { return {}; } };

const kindOf = (ctx, id) => (typeof id === 'string' ? ctx.db.prepare('SELECT kind FROM devices WHERE id=?').get(id)?.kind : null);
const TYPES = {
  device: (v, ctx) => !!kindOf(ctx, v),
  phone: (v, ctx) => kindOf(ctx, v) === 'android',
  web: (v, ctx) => kindOf(ctx, v) === 'web',
  serial: (v, ctx) => typeof v === 'string' && SERIAL.test(v) && !!ctx.db.prepare("SELECT 1 FROM devices WHERE kind='android' AND serial=?").get(v),
  dismiss_target: (v) => (Array.isArray(v) ? !!parseDismissBox(v) : safeLabel(v)),
  platform: (v) => PLATFORMS.includes(v),
  code: (v) => typeof v === 'string' && CODE.test(v),
  target_id: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 256 && !/[\x00-\x1f]/.test(v),
  op_name: (v) => v === '*' || OPERATIONS.includes(v),
};
// Exactly the named arguments, each of its type; [min, max] is a whole number, a list of words a choice. Only what the
// playbook calls `optional` may be left out.
function badArgument(spec, args, ctx) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'args';
  const extra = Object.keys(args).find((k) => !Object.hasOwn(spec.params, k));
  if (extra) return extra;
  return Object.entries(spec.params).find(([name, type]) => {
    const v = args[name];
    if (v === undefined && spec.optional?.includes(name)) return false;
    if (!Array.isArray(type)) return !TYPES[type](v, ctx);
    return typeof type[0] === 'number' ? !(Number.isInteger(v) && v >= type[0] && v <= type[1]) : !type.includes(v);
  })?.[0] || null;
}

class PlaybookExecutor {
  // ctx: what a playbook may use (tools/watcher/self_heal.js builds it). adb and api are wrapped
  // here, so no playbook can reach either without the red-line check.
  constructor(ctx) {
    this.ctx = {
      ...ctx,
      adb: (serial, args, options = {}) => Promise.resolve().then(() => ctx.adb(assertAdb(serial, args), options)),
      api: (route, body, options = {}) => Promise.resolve().then(() => { assertServiceCall(route, body); return ctx.api(route, body, options); }),
    };
    this.running = new Set();
  }

  async execute(tool, args, { code, by = 'rule', why = null, seq = null, op = null } = {}) {
    const { ctx } = this;
    const refused = (reason) => ({ ok: false, status: 'refused', tool, code: reason });
    const spec = Object.hasOwn(PLAYBOOKS, tool) ? PLAYBOOKS[tool] : null;
    if (!spec) return refused('PLAYBOOK_UNKNOWN');
    if (!TYPES.code(code)) return refused('PLAYBOOK_CODE_INVALID');
    const bad = badArgument(spec, args, ctx);
    if (bad) return refused('PLAYBOOK_ARGS_INVALID:' + bad);
    const device = spec.device(args, ctx);
    // Without its memory nothing limits a repeat, so nothing runs.
    const brain = ctx.brain();
    if (!brain) return refused('MEMORY_UNAVAILABLE');
    if (brain.isOpen(device, code, tool, ctx.now())) return refused('CIRCUIT_OPEN');
    if (this.running.has(device)) return refused('DEVICE_BUSY');
    this.running.add(device);
    try {
      if (brain.countActions(device, tool, ctx.now() - spec.per_ms) >= spec.max) return refused('RATE_LIMIT');
      const closed = await spec.check?.(args, ctx);
      if (closed) return refused(closed);
      const at = ctx.now();
      const id = brain.recordEpisode({
        ...ctx.episodeBase?.(device, code, at), ts_ms: at, device_id: device, error_code: code, op_kind: op,
        surface: device.split(':')[0], tool_name: tool, tool_args: args, decided_by: by, hypothesis: why,
        evidence: { seq, anchor: at, playbook: 1, ...(spec.observe ? { observe: 1 } : {}) }, verify_due_ms: at + FIRST_CHECK,
      });
      let result;
      try { result = await spec.run(args, ctx, { code, op }); } catch (error) {
        result = { ok: false, code: error.code || 'PLAYBOOK_ERROR', ...(error.redLine ? { red_line: true } : {}) };
      }
      return this.settle(brain, { id, tool, device, result, look: !!spec.observe });
    } finally { this.running.delete(device); }
  }

  settle(brain, { id, tool, device, result, look = false }) {
    const out = { ...result, status: result.ok ? 'pending' : result.red_line ? 'blocked' : 'failed', tool, device_id: device, episode_id: id };
    // It looked, and there was nothing to do: no outcome to check later, and nothing that counts as healed.
    if (result.ok && result.noop) { brain.withdraw(id); return { ...out, status: 'noop', episode_id: null }; }
    if (result.ok && look) { brain.settleLook(id, { result }); return { ...out, status: 'seen' }; }
    if (result.ok) brain.deferVerification(id, this.ctx.now() + FIRST_CHECK, { result });
    else if (NOT_STARTED.has(result.code)) { brain.withdraw(id); return { ...out, status: 'refused', episode_id: null }; }
    else if (result.red_line) brain.finalizeVerification(id, 'escalated', { reason: 'red_line', result }, { now: this.ctx.now() });
    else { const trip = brain.finalizeVerification(id, 'still_failing', { reason: 'tool_failed', result }, { now: this.ctx.now() }); this.ctx.onTrip?.(trip); }
    return out;
  }

  // The due checks of playbook episodes. Others are judged by tools/watcher/memory.js.
  async verifyDue(now = this.ctx.now()) {
    const brain = this.ctx.brain();
    const done = [];
    for (const e of brain ? brain.listDueVerifications(now) : []) {
      const evidence = parse(e.evidence_json);
      if (!evidence.playbook) continue;
      const detail = parse(e.verify_detail_json);
      if (evidence.observe) { brain.settleLook(e.id, detail); continue; }   // from before looks were settled at once
      const second = !!detail.first_check;
      const last = second || now >= evidence.anchor + LAST_CHECK;
      let held = null;
      try { held = await PLAYBOOKS[e.tool_name].verify(parse(e.tool_args_json), this.ctx, { code: e.error_code, since: e.ts_ms, result: detail.result, last }); } catch { /* cannot tell */ }
      if (held && !last) { brain.deferVerification(e.id, evidence.anchor + LAST_CHECK, { first_check: 'ok' }); continue; }
      if (held === null && !last) { brain.deferVerification(e.id, evidence.anchor + LAST_CHECK, { first_check: 'unknown' }); continue; }
      const status = held ? 'healed' : held === null ? 'escalated' : detail.first_check === 'ok' ? 'regressed' : 'still_failing';
      const trip = brain.finalizeVerification(e.id, status, held === null ? { reason: 'unverifiable' } : {}, { now });
      this.ctx.onTrip?.(trip);
      done.push({ episode_id: e.id, device_id: e.device_id, tool: e.tool_name, code: e.error_code, status });
    }
    return done;
  }
}

module.exports = { PlaybookExecutor, PLAYBOOKS, FIRST_CHECK, LAST_CHECK };
