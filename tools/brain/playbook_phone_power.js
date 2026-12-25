'use strict';
// Playbooks for a phone that is short of power, or without Wi-Fi: small steps while nobody uses it.
//   phone.wifi_enable_single    Wi-Fi off for ten minutes, not in airplane mode: switch it on again
//   phone.idle_power_save       emptying while it rests: dim the screen, end an XHS that is busy unseen
//   phone.degrade_flapping_usb  mark a USB link that drops again and again (runtime/brain/power-state.json)
// None of them touches the charge switch or the screen's timeout: a phone with a PIN whose screen goes dark
// waits for a person.
const { SHELL } = require('./red_lines');
const { readPower, markPower, phonePower, POWER_TTL } = require('./directives');
const { STATES, isFlapping, shouldParkAll, shouldShedNonCampaign } = require('./phone_power_fsm');
const { withPhone, inUse, phoneBySerial } = require('./playbook_phone');
const { notReady } = require('./playbook_fleet');
const { parseWifi, xhsInFront, xhsCpu } = require('../watcher/device_telemetry');

const MIN = 60000;
const DAY = 24 * 60 * MIN;
const WIFI_OFF_MS = 10 * MIN;
const WEAKEST_DBM = -90;
const DIMMED = 15;     // 10 is written; some builds keep a value close to it
const BUSY_CPU_PCT = 5;
const idOf = (ctx, serial) => phoneBySerial(ctx, serial).id;
const shell = async (ctx, serial, command) => String(await ctx.adb(serial, ['shell', command]));
// Why a command failed, in one line: the exit code, and the exception the phone names or else the first thing it said.
// The message of execFile alone only repeats the command.
function reasonOf(error) {
  const said = String(error.stderr || '').trim() || String(error.message).trim();
  const line = /^\S+Exception: .*/m.exec(said)?.[0] ?? said.split('\n', 1)[0];
  return `${error.code ?? error.signal ?? 'ERROR'}: ${line}`.slice(0, 160);
}

const wifiEnable = {
  params: { serial: 'serial' }, device: (a, ctx) => idOf(ctx, a.serial), max: 2, per_ms: DAY,
  check({ serial }, ctx) {
    const { id, health } = phoneBySerial(ctx, serial);
    if (health === 'disconnected') return 'PHONE_DISCONNECTED';
    const seen = ctx.telemetry?.(serial)?.network;
    if (seen?.wifi_enabled !== false || seen.airplane_mode !== 0) return 'WIFI_NOT_OFF';
    const since = ctx.wifiOffSince?.(id) ?? null;
    return since !== null && ctx.now() - since < WIFI_OFF_MS ? 'WIFI_OFF_TOO_SHORT' : null;
  },
  async run({ serial }, ctx) {
    // The telemetry is minutes old. A person who has set airplane mode since then meant it.
    const airplane = await shell(ctx, serial, SHELL.airplaneRead).catch(() => '');
    if (airplane.trim() === '1') return { ok: true, noop: true, reason: 'AIRPLANE_MODE' };
    await shell(ctx, serial, SHELL.wifiEnable);
    return { ok: true };
  },
  // On, and with a network it can use. The first look may come before it has joined one.
  async verify({ serial }, ctx, { last }) {
    const wifi = parseWifi(await shell(ctx, serial, SHELL.wifiRead));
    if (wifi.wifi_enabled !== true) return false;
    return (wifi.rssi !== null && wifi.rssi > WEAKEST_DBM) || !!wifi.ssid || (last ? false : null);
  },
};

// On its battery: Android sees no power, or the battery is low, or the charger gives nothing. What the
// telemetry says of charging now goes before what was known earlier.
function emptying(ctx, serial) {
  const b = ctx.telemetry?.(serial)?.battery || {};
  if (['charging', 'full'].includes(b.status)) return false;
  const power = phonePower(ctx, idOf(ctx, serial));
  return b.powered === false || b.status === 'discharging' || power?.degraded === true || power?.state === STATES.POWER_DEGRADED || shouldShedNonCampaign(power);
}
// Is no work expected of this phone now? It is out (fault, isolation, brake, stopped day, unavailable), switched off or
// resting, parked for its battery, in its hours of sleep, or its screen is off. A phone in service is none of these
// between two items: the next read goes on with the App and the observer the last one left warm (xhs-phone/consumer.js).
function isRestingOrParked(ctx, device, seen) {
  return !!notReady(ctx, device) || shouldParkAll(phonePower(ctx, device.id)) || seen?.display?.wakefulness === 'Asleep'
    || ctx.guard?.asleep?.(device.id, ctx.now()) === true;
}
// How busy an XHS out of sight is; null when it is in front or the phone does not say. `known`: what the
// telemetry saw, for a phone that gives no process list now.
async function hiddenCpu(ctx, serial, known = null) {
  if (xhsInFront(await shell(ctx, serial, SHELL.topWindowRead)) !== false) return null;
  return xhsCpu(await shell(ctx, serial, SHELL.xhsProcessRead)) ?? known;
}
const idlePowerSave = {
  params: { serial: 'serial' }, device: (a, ctx) => idOf(ctx, a.serial), max: 6, per_ms: DAY,
  check({ serial }, ctx) {
    const device = phoneBySerial(ctx, serial);
    if (device.health === 'disconnected') return 'PHONE_DISCONNECTED';
    if (inUse(ctx, device.id)) return 'DEVICE_BUSY';
    if (!emptying(ctx, serial)) return 'PHONE_HAS_POWER';
    return isRestingOrParked(ctx, device, ctx.telemetry?.(serial)) ? null : 'PHONE_ACTIVE';
  },
  // Two steps that do not wait for each other: a ROM that refuses the brightness still has its busy XHS ended.
  run: ({ serial }, ctx) => withPhone(ctx, phoneBySerial(ctx, serial), async () => {
    let dimmed = false, app_stopped = false, dim_error, stop_error;
    const was = Number.parseInt(await shell(ctx, serial, SHELL.brightnessRead).catch(() => ''), 10);
    const dim = !(was <= DIMMED);
    if (dim) {
      try { await shell(ctx, serial, SHELL.dimBrightness); dimmed = true; } catch (error) { dim_error = reasonOf(error); }
    }
    const seen = ctx.telemetry?.(serial);
    const cpu = await hiddenCpu(ctx, serial, seen?.display?.xhs_foreground === false ? seen.runtime?.xhs_bg_cpu_pct ?? null : null);
    const shouldStop = cpu !== null && cpu >= BUSY_CPU_PCT;
    if (shouldStop) {
      try { await shell(ctx, serial, SHELL.appStop); app_stopped = true; } catch (error) { stop_error = reasonOf(error); }
    }
    // `brightness_was`: what a person sets it back to.
    const found = { brightness_was: Number.isFinite(was) ? was : null, app_stopped, app_cpu_pct: cpu };
    if (!dim && !shouldStop) return { ok: true, noop: true, ...found };
    const errors = { ...(dim_error ? { dim_error } : {}), ...(stop_error ? { stop_error } : {}) };
    return dimmed || app_stopped ? { ok: true, dimmed, ...errors, ...found } : { ok: false, code: 'IDLE_POWER_SAVE_FAILED', ...errors, ...found };
  }),
  // Each step is judged by itself: two failures close the tool for a day, and then nothing ends the next busy XHS.
  // The brightness counts only where this run has set it, and only on a phone that never goes dark by itself: any other
  // sets its own again when it wakes (the Redmi). The XHS that was ended, or could not be, has to be quiet.
  async verify({ serial }, ctx, { result }) {
    // Work that came in since has lit the screen and started the App again, and that is as it should be.
    if (inUse(ctx, idOf(ctx, serial))) return true;
    const own = ctx.telemetry?.(serial)?.stays_awake === false;
    if (result?.dimmed && !own && !(Number.parseInt(await shell(ctx, serial, SHELL.brightnessRead), 10) <= DIMMED)) return false;
    if (!(result?.app_stopped || result?.stop_error)) return true;
    const cpu = await hiddenCpu(ctx, serial);
    return cpu === null || cpu < BUSY_CPU_PCT;
  },
};

// The mark keeps the charge switch and the USB port as they are (playbook_phone.js). While the link goes on
// dropping, the watcher has it renewed; it is gone half an hour after the last time.
const degradeFlappingUsb = {
  params: { serial: 'serial' }, device: (a, ctx) => idOf(ctx, a.serial), max: 6, per_ms: DAY,
  check({ serial }, ctx) {
    const seen = ctx.powerState?.(idOf(ctx, serial));
    return seen && !isFlapping(seen) ? 'USB_NOT_FLAPPING' : null;
  },
  async run({ serial }, ctx) {
    const before = markPower(ctx, 'flapping', idOf(ctx, serial), { serial, state: STATES.USB_FLAPPING });
    return { ok: true, ...(before ? { noop: true, refreshed: true } : {}), expires_at: ctx.now() + POWER_TTL };
  },
  verify: ({ serial }, ctx, { result }) => !!readPower(ctx, 'flapping')[idOf(ctx, serial)] || ctx.now() >= result.expires_at,
};

module.exports = {
  PLAYBOOKS: {
    'phone.wifi_enable_single': wifiEnable,
    'phone.idle_power_save': idlePowerSave,
    'phone.degrade_flapping_usb': degradeFlappingUsb,
  },
  WIFI_OFF_MS, DIMMED, BUSY_CPU_PCT, isRestingOrParked,
};
