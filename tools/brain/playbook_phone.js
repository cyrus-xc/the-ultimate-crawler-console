'use strict';
// Playbooks that act on one phone: look, close a popup, reconnect, USB port, observer, proxy, battery.
// Each has check (read only: may it run?), run, and verify (did it hold? null = cannot tell).
const fs = require('node:fs');
const path = require('node:path');
const { SHELL, exitCommand, assertTap, TAP_REFUSED, refuse } = require('./red_lines');
const { assertWritable } = require('./live_guard');
const { phonePower } = require('./directives');
const { isFlapping, isFlappingOrSagged } = require('./phone_power_fsm');
const { expectedExit } = require('../watcher/phone_proxy');
const { staysAwake } = require('../watcher/device_telemetry');
const { loadPortMap, findUhubctl, OFFLINE_MS, EVENT: USB_EVENT } = require('../../service/usb_power');
const { uiCode } = require('../../service/failure_codes');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const OBSERVER_PORT = 'tcp:27043';
const OWNER = 'brain-playbook';
const BATTERY_RULES = { stop_pct: 70, start_pct: 50, pause_c: 42, resume_c: 36, pause_min: 60, still_full_pct: 80 };
const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const stop = (code) => { throw Object.assign(new Error(code), { code }); };

const has = (db, table) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const phoneBySerial = (ctx, serial) => ctx.db.prepare("SELECT * FROM devices WHERE kind='android' AND serial=?").get(serial);
const deviceById = (ctx, id) => ctx.db.prepare('SELECT * FROM devices WHERE id=?').get(id);
function inUse(ctx, id) {
  return !!ctx.db.prepare('SELECT 1 FROM leases WHERE device_id=? AND expires>?').get(id, ctx.now())
    || !!ctx.db.prepare('SELECT 1 FROM attempts WHERE device_id=? AND finished IS NULL').get(id)
    || (has(ctx.db, 'device_commands') && !!ctx.db.prepare('SELECT 1 FROM device_commands WHERE device_id=?').get(id));
}
function sameFailureSince(ctx, id, code, since) {
  return ctx.db.prepare("SELECT error FROM attempts WHERE device_id=? AND state='failed' AND finished>?").all(id, since)
    .some((r) => { try { const e = JSON.parse(r.error); return uiCode(e) === code || e.code === code; } catch { return false; } });
}

// Holds the phone while `work` runs. A phone in service is held with a lease; one out of service
// cannot be leased, so it must be free of every lease, item and command.
async function withPhone(ctx, device, work) {
  if (device.health !== 'ready' || device.quarantined) {
    if (inUse(ctx, device.id)) stop('DEVICE_BUSY');
    return work();
  }
  const taken = await ctx.api('/v1/device-leases', { device_id: device.id, owner: OWNER });
  if (!taken.ok) stop(/^SERVICE_/.test(taken.code) ? taken.code : 'DEVICE_BUSY');
  const { lease } = taken.body;
  const beat = setInterval(() => { ctx.api('/v1/device-leases/heartbeat', { lease }).catch(() => {}); }, 8000);
  beat.unref();
  try { return await work(lease); } finally {
    clearInterval(beat);
    await ctx.api('/v1/device-leases/release', { lease });
  }
}

// By the telemetry, which is minutes old. A phone it says nothing about counts as awake.
const DARK = new Set(['Asleep', 'Dozing']);
const screenOff = (ctx, serial) => DARK.has(ctx.telemetry?.(serial)?.display?.wakefulness);
// `observe`: it changes nothing, so there is nothing to verify, and it is no answer to a case (qwen_brain.js).
const inspect = {
  params: { device_id: 'phone' }, device: (a) => a.device_id, max: 4, per_ms: HOUR, observe: true,
  // The picture of a dark screen is black, and the eye takes it for a crashed App (the Redmi, 12-25 07:07 and 10:07).
  check: ({ device_id }, ctx) => (screenOff(ctx, deviceById(ctx, device_id).serial) ? 'PHONE_ASLEEP' : null),
  async run({ device_id }, ctx, { code, op }) {
    const seen = await ctx.inspect({ serial: deviceById(ctx, device_id).serial, device_id, code, op, source: 'playbook' });
    if (seen?.status !== 'ok') return fail('VISION_' + String(seen?.status || 'unavailable').toUpperCase());
    return { ok: true, screen_class: seen.screen_class, subject: seen.subject, visible_error: seen.visible_error, confidence: seen.confidence };
  },
};

const dismissPopup = {
  params: { device_id: 'phone', label_or_box: 'dismiss_target' }, device: (a) => a.device_id, max: 3, per_ms: HOUR,
  async run({ device_id, label_or_box: target }, ctx, { code }) {
    const device = deviceById(ctx, device_id);
    return withPhone(ctx, device, async () => {
      const adb = ctx.screen(device.serial);
      const nodes = await Promise.resolve(adb.ui()).catch(() => null);
      assertTap(nodes, target);
      if (Array.isArray(target)) {
        // A point has no label to check, so the eye must confirm the popup first.
        const seen = await ctx.inspect({ serial: device.serial, device_id, code, source: 'playbook' });
        if (seen?.status !== 'ok' || seen.screen_class !== 'popup' || seen.subject !== 'harmless_popup') refuse('RED_LINE_POPUP_UNCONFIRMED');
      }
      const done = await ctx.dismiss({
        adb, serial: device.serial, code, nodes,
        triage: { class: 'harmless_popup', dismiss_label: Array.isArray(target) ? null : target, dismiss_box: Array.isArray(target) ? target : null, reason: 'playbook' },
      });
      if (done?.guard_blocked) refuse(TAP_REFUSED[done.guard_blocked] || 'RED_LINE_AUTH_SCREEN');
      if (!done?.dismissed) return fail(done?.action === 'no_safe_target' ? 'POPUP_TARGET_MISSING' : 'SCREEN_UNCHANGED');
      return { ok: true, tapped_label: done.tapped_label || null };
    });
  },
  verify: (args, ctx, { code, since }) => !sameFailureSince(ctx, args.device_id, code, since),
};

const connected = ({ serial }, ctx) => phoneBySerial(ctx, serial)?.health !== 'disconnected';
const reconnect = {
  params: { serial: 'serial' }, device: (a, ctx) => phoneBySerial(ctx, a.serial).id, max: 2, per_ms: HOUR,
  check: ({ serial }, ctx) => (phoneBySerial(ctx, serial).health === 'disconnected' ? null : 'PHONE_CONNECTED'),
  run: ({ serial }, ctx) => withPhone(ctx, phoneBySerial(ctx, serial), async () => {
    await ctx.adb(serial, ['reconnect'], { timeoutMs: 5000 });
    for (let i = 0; i < 5; i++) {
      await ctx.sleep(2000);
      const state = await ctx.adb(serial, ['get-state'], { timeoutMs: 3000 }).catch(() => '');
      if (state.trim() === 'device') return { ok: true };
    }
    return fail('PHONE_STILL_OFFLINE');
  }),
  verify: connected,
};

const usbCycle = {
  params: { serial: 'serial' }, device: (a, ctx) => phoneBySerial(ctx, a.serial).id, max: 2, per_ms: DAY,
  // The service checks all of this again under its own lease; here it saves a useless episode.
  check({ serial }, ctx) {
    const device = phoneBySerial(ctx, serial);
    const { ports, reason } = loadPortMap(ctx.env.UHUBCTL_MAP_FILE);
    if (reason) return reason;
    // Its plug is loose: switching the port off and on is one more drop, and mends nothing.
    if (isFlapping(phonePower(ctx, device.id))) return 'USB_FLAPPING';
    if (!ports[serial]) return 'USB_PORT_UNMAPPED';
    if (!ctx.findUhubctl(ctx.env)) return 'UHUBCTL_NOT_INSTALLED';
    const since = ctx.offlineSince(device.id);
    if (device.health !== 'disconnected' || since === null || ctx.now() - since <= OFFLINE_MS) return 'USB_OFFLINE_TOO_SHORT';
    return inUse(ctx, device.id) ? 'DEVICE_BUSY' : null;
  },
  async run({ serial }, ctx) {
    const { id } = phoneBySerial(ctx, serial);
    const last = () => ctx.db.prepare("SELECT coalesce(max(seq),0) n FROM events WHERE type=? AND json_extract(payload,'$.device_id')=?").get(USB_EVENT, id).n;
    const before = last();
    const r = await ctx.api('/v1/devices/repair-connection', { device_id: id }, { timeoutMs: 120000 });
    const cycled = last() > before;
    return r.ok && r.body.connection_state === 'device' ? { ok: true, cycled } : fail(r.code || 'PHONE_STILL_OFFLINE', { cycled });
  },
  verify: connected,
};

// pgrep answers 1 without a word when nothing runs; anything it says is a list that could not be read.
const observers = async (ctx, serial) => (await ctx.adb(serial, ['shell', SHELL.observerList]).catch((e) => (e.stderr?.trim() ? stop('OBSERVER_LIST_UNREADABLE') : '')))
  .split('\n').filter((l) => /\bxhs-lab-frida/.test(l)).length;
const observerForwards = async (ctx, serial) => (await ctx.adb(serial, ['forward', '--list'])).split('\n').map((l) => l.trim().split(/\s+/))
  .filter(([owner, , remote]) => owner === serial && remote === OBSERVER_PORT).map(([, local]) => local);
const fridaRecycle = {
  params: { serial: 'serial' }, device: (a, ctx) => phoneBySerial(ctx, a.serial).id, max: 3, per_ms: DAY,
  check: ({ serial }, ctx) => (phoneBySerial(ctx, serial).health === 'disconnected' ? 'PHONE_DISCONNECTED' : null),
  run: ({ serial }, ctx) => withPhone(ctx, phoneBySerial(ctx, serial), async (lease) => {
    const stopped = await observers(ctx, serial);
    const forwards = await observerForwards(ctx, serial);
    // The failed item closes its own observer, so there is mostly none. Stopping the App alone only
    // made the next attach meet a cold start (Redmi 12-23 11:46 and 11:56 KST).
    if (!stopped && !forwards.length) return fail('NOTHING_TO_RECYCLE');
    // Without a lease the service may have returned the phone, or be repairing it, since the first look.
    const phone = phoneBySerial(ctx, serial);
    if (!lease && ((phone.health === 'ready' && !phone.quarantined) || inUse(ctx, phone.id))) return fail('DEVICE_BUSY');
    await ctx.adb(serial, ['shell', SHELL.appStop]);
    // pkill answers 1 when nothing matched; the count below decides.
    await ctx.adb(serial, ['shell', SHELL.observerStop]).catch(() => {});
    for (const local of forwards) await ctx.adb(serial, ['forward', '--remove', local]);
    const file = path.join(ctx.runtime, `phone-runtime-${serial.replace(/[^\w.-]/g, '_')}.json`);
    if (fs.existsSync(file)) {
      assertWritable(file);
      fs.writeFileSync(file + '.tmp', JSON.stringify({ forward: null, ownedServer: null }), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
    }
    return await observers(ctx, serial) ? fail('OBSERVER_STILL_RUNNING') : { ok: true, stopped, forwards_removed: forwards.length };
  }),
  // It held when the phone is back in service without the fault. The next item starts one observer
  // again; two would be the old fault.
  async verify({ serial }, ctx, { code, since, last }) {
    const { id, health } = phoneBySerial(ctx, serial);
    if (sameFailureSince(ctx, id, code, since)) return false;
    if (health !== 'ready') return last && health === 'unavailable' ? false : null;
    return await observers(ctx, serial) <= 1;
  },
};

// What the app's traffic looks like from outside, against the exit written in config/phone-proxies.json:
// exit_ip and/or asn (or "exit":{"ip","asn","max_rtt_ms"}). Without them nothing is proven, so nothing passes.
// A residential line changes its address and keeps its operator, so a pinned ASN decides alone; an address pinned
// without one is exact. The operator may also serve the office, so an address of another phone (`taken`) never passes.
async function readExit(ctx, serial, expected, taken = []) {
  if (!(expected.ip || expected.asn)) return fail('EXIT_EXPECTATION_MISSING');
  const uid = /\buid:(1\d{4})\b/.exec(await ctx.adb(serial, ['shell', SHELL.appUid]).catch(() => ''))?.[1];
  if (!uid) return fail('EXIT_UID_UNKNOWN');
  const out = (await ctx.adb(serial, ['shell', exitCommand(uid)], { timeoutMs: 20000 }).catch(() => '')).trim();
  const cut = out.lastIndexOf('\n');
  let seen = null;
  try { seen = JSON.parse(out.slice(0, cut)); } catch { /* no usable answer */ }
  if (!seen?.ip) return fail('EXIT_UNREACHABLE');
  const asn = /^AS\d+/.exec(seen.org || '')?.[0] || null;
  const rtt_ms = Math.round(Number(out.slice(cut + 1)) * 1000);
  if (expected.asn && asn !== expected.asn) return fail('EXIT_ASN_MISMATCH', { asn });
  if (!expected.asn && seen.ip !== expected.ip) return fail('EXIT_IP_MISMATCH');
  if (taken.includes(seen.ip)) return fail('EXIT_SHARED');
  if (!Number.isFinite(rtt_ms) || rtt_ms > (expected.max_rtt_ms || 8000)) return fail('EXIT_TOO_SLOW', { rtt_ms });
  return { ok: true, asn, rtt_ms };
}
async function proxyHealthy(ctx, serial) {
  const { id } = phoneBySerial(ctx, serial);
  const probe = await ctx.proxyProbe(id);
  if (!probe?.configured) return fail('PROXY_NOT_CONFIGURED');
  const others = ctx.db.prepare("SELECT id FROM devices WHERE kind='android' AND id<>?").all(id);
  return probe.ok ? readExit(ctx, serial, expectedExit(ctx.proxySpec(id)), others.map((d) => expectedExit(ctx.proxySpec(d.id)).ip)) : fail(probe.reason || 'PROXY_DOWN');
}
const proxyRestart = {
  params: { serial: 'serial' }, device: (a, ctx) => phoneBySerial(ctx, a.serial).id, max: 3, per_ms: DAY,
  check: ({ serial }, ctx) => { const d = phoneBySerial(ctx, serial); return !ctx.proxySpec(d.id) ? 'PROXY_NOT_CONFIGURED' : d.health === 'disconnected' ? 'PHONE_DISCONNECTED' : null; },
  async run({ serial }, ctx) {
    const device = phoneBySerial(ctx, serial);
    const result = await withPhone(ctx, device, async () => {
      // start.sh takes the phone's firewall rules down for a moment, so the app must not be running.
      await ctx.adb(serial, ['shell', SHELL.appStop]);
      const started = await ctx.adb(serial, ['shell', SHELL.proxyStart], { timeoutMs: 45000 }).catch(() => '');
      if (!/\bSTARTED_OK\b/.test(started)) return fail('PROXY_START_FAILED');
      return proxyHealthy(ctx, serial);
    });
    if (result.ok) ctx.setProxyClosed(device.id, null);
    else {
      ctx.setProxyClosed(device.id, result.code);
      // The phone's own firewall already blocks the app; resting it stops the queue from failing against that.
      await ctx.guard?.restAtLeast(device.id, 60, ['PROXY_FAIL_CLOSED'], ctx.now());
    }
    return result;
  },
  verify: async ({ serial }, ctx) => (await proxyHealthy(ctx, serial)).ok,
};

// With charging off Android sees no cable, so a phone whose screen is not set to stay on goes dark, and
// with a PIN it locks (OPPO 12-23: off at 17:56 KST, locked from 19:02). Heat is worth that, a full
// battery is not. null = leave the charger as it is. A charger that is loose (`flapping`) or gives next to
// nothing (`vbus_sag`) is not switched off either: nobody knows when it charges again.
function chargeWanted({ level, temp_c, suspended, stays_awake, flapping = false, vbus_sag = false }) {
  const spare = !flapping && !vbus_sag && level >= BATTERY_RULES.start_pct;
  if (temp_c >= BATTERY_RULES.pause_c || (spare && stays_awake && level >= BATTERY_RULES.stop_pct)) return suspended ? null : 'stop';
  return suspended && temp_c <= BATTERY_RULES.resume_c && (!stays_awake || level <= BATTERY_RULES.start_pct) ? 'start' : null;
}
async function readBattery(ctx, serial) {
  const lines = (await ctx.adb(serial, ['shell', SHELL.batteryRead])).trim().split('\n').map((l) => l.trim());
  const [level, temp, node] = lines.slice(0, 3).map(Number);
  if (!Number.isInteger(level) || level < 0 || level > 100 || !Number.isInteger(temp) || ![0, 1].includes(node)) stop('BATTERY_UNREADABLE');
  const stays_awake = staysAwake(await ctx.adb(serial, ['shell', SHELL.screenTimeout]));
  return { level, temp_c: temp / 10, suspended: node === 1, status: lines[3] || null, stays_awake };
}
// One flag stands for both kinds of a charger that cannot be relied on; the watcher's power entry says which.
const chargeFor = (ctx, id, battery) => chargeWanted({ ...battery, vbus_sag: isFlappingOrSagged(phonePower(ctx, id)) });
const thermalGuard = {
  params: { serial: 'serial' }, device: (a, ctx) => phoneBySerial(ctx, a.serial).id, max: 24, per_ms: DAY,
  check: ({ serial }, ctx) => (phoneBySerial(ctx, serial).health === 'disconnected' ? 'PHONE_DISCONNECTED' : null),
  async run({ serial }, ctx) {
    const { id } = phoneBySerial(ctx, serial);
    const battery = await readBattery(ctx, serial);
    const charge = chargeFor(ctx, id, battery);
    let work = null;
    if (battery.temp_c >= BATTERY_RULES.pause_c) work = await ctx.guard?.restAtLeast(id, BATTERY_RULES.pause_min, ['THERMAL'], ctx.now());
    else if (battery.temp_c <= BATTERY_RULES.resume_c) work = await ctx.guard?.liftOwn(id, 'THERMAL', ctx.now());
    if (charge) {
      await ctx.adb(serial, ['shell', charge === 'stop' ? SHELL.chargeStop : SHELL.chargeStart]);
      if ((await readBattery(ctx, serial)).suspended !== (charge === 'stop')) return fail('CHARGE_SWITCH_REFUSED', battery);
    }
    if (battery.temp_c >= BATTERY_RULES.pause_c && !work?.ok) return fail(work?.code || 'GUARD_UNAVAILABLE', battery);
    if (charge === null && !work?.changed) return { ok: true, noop: true, ...battery, charge: null, work: null };
    return { ok: true, ...battery, charge, work: work?.changed || null };
  },
  // The switch alone proves nothing: with it off the OPPO went on running on USB power and stayed at 100% (12-23).
  async verify({ serial }, ctx, { last }) {
    const battery = await readBattery(ctx, serial);
    if (chargeFor(ctx, phoneBySerial(ctx, serial).id, battery) !== null) return false;
    const same = battery.temp_c >= BATTERY_RULES.pause_c || (battery.stays_awake && battery.level >= BATTERY_RULES.still_full_pct && battery.status !== 'Discharging');
    return !same || (last ? false : null);
  },
};

module.exports = {
  PLAYBOOKS: {
    'vision.inspect_screen': inspect,
    'device.dismiss_harmless_popup': dismissPopup,
    'phone.adb_reconnect_single': reconnect,
    'phone.usb_port_power_cycle': usbCycle,
    'phone.frida_recycle': fridaRecycle,
    'phone.proxy_restart_and_verify': proxyRestart,
    'phone.thermal_charge_guard': thermalGuard,
  },
  BATTERY_RULES, findUhubctl, proxyHealthy, chargeWanted, screenOff, withPhone, inUse, sameFailureSince, deviceById, phoneBySerial, has,
};
