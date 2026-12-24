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
  run: ({ serial }, ctx) => withPhone(ctx, phoneBySerial(ctx, serial), async () => {
    const was = Number.parseInt(await shell(ctx, serial, SHELL.brightnessRead).catch(() => ''), 10);
    const dim = !(was <= DIMMED);
    if (dim) await shell(ctx, serial, SHELL.dimBrightness);
    const seen = ctx.telemetry?.(serial);
    const cpu = await hiddenCpu(ctx, serial, seen?.display?.xhs_foreground === false ? seen.runtime?.xhs_bg_cpu_pct ?? null : null);
    const app_stopped = cpu !== null && cpu >= BUSY_CPU_PCT;
    if (app_stopped) await shell(ctx, serial, SHELL.appStop);
    // `brightness_was`: what a person sets it back to.
    return { ok: true, ...(dim || app_stopped ? {} : { noop: true }), brightness_was: Number.isFinite(was) ? was : null, app_stopped, app_cpu_pct: cpu };
  }),
  async verify({ serial }, ctx, { result }) {
    if (!(Number.parseInt(await shell(ctx, serial, SHELL.brightnessRead), 10) <= DIMMED)) return false;
    // Work that came in since has started the App again, and that is as it should be.
    if (!result?.app_stopped || inUse(ctx, idOf(ctx, serial))) return true;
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
