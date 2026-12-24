'use strict';
// How one phone stands with its power, worked out from readings others take. No I/O here: the caller
// keeps `state` (plain data, one entry for each phone) between the calls and saves it.
//   NORMAL
//   USB_FLAPPING           its USB link dropped 3 times in 30 minutes; over after 30 minutes without a drop
//   POWER_DEGRADED         a charger is there and gives no power: under 4.5 V on its line while the phone empties
//   LOW_BATTERY_SHED       25% or less and emptying, until 35% or charging
//   CRITICAL_BATTERY_PARK  15% or less and emptying, until 25% or charging
// `state` is the worst of them. The flags keep the others, because a loose plug mostly shows several at
// once. A charge switch we turned off ourselves (input_suspend) is never a bad charger.
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const STATES = Object.freeze({
  NORMAL: 'NORMAL',
  USB_FLAPPING: 'USB_FLAPPING',
  POWER_DEGRADED: 'POWER_DEGRADED',
  LOW_BATTERY_SHED: 'LOW_BATTERY_SHED',
  CRITICAL_BATTERY_PARK: 'CRITICAL_BATTERY_PARK',
});
const POWER_RULES = Object.freeze({
  flap_drops: 3, flap_window_ms: 30 * MIN, vbus_low_mv: 4500,
  low_pct: 25, low_resume_pct: 35, critical_pct: 15, critical_resume_pct: 25,
});
const READING_MS = HOUR;       // an older battery reading says nothing any more
const TREND_MS = 3 * HOUR;     // how far back the rate of discharge looks
const TREND_MIN_MS = 20 * MIN; // one percent of rounding over less than this is no rate
const FLIPS_KEPT = 200;

const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// The time of a telemetry entry that still counts, or null. An entry without a time is from now.
function readAt(telemetry, now) {
  if (!telemetry?.battery && !telemetry?.warnings?.includes('USB_VBUS_SAG')) return null;
  const at = telemetry.collected_at === undefined ? now : Date.parse(telemetry.collected_at);
  return telemetry.stale === true || !Number.isFinite(at) || now - at > READING_MS ? null : at;
}

// One step for one phone. Writes the new entry into `state` and returns it.
//   telemetry        its entry in device-telemetry.json (battery, warnings, collected_at), or null
//   presenceDrops30m how often its USB link dropped in the last 30 minutes; disconnects24h: in 24 hours
function updatePhonePowerState(state, deviceId, { telemetry = null, presenceDrops30m = 0, disconnects24h = 0, now = Date.now() } = {}) {
  const was = state[deviceId] || {};
  const at = readAt(telemetry, now);
  const fresh = at !== null;
  const b = (fresh && telemetry.battery) || {};
  const level = number(b.level_pct);
  const vbus = number(b.vbus_mv);
  const charging = b.status === 'charging' || b.status === 'full';
  const emptying = b.status === 'discharging' || (b.powered === false && !charging);
  // No new reading (the phone is off USB, or the collector stands): what was known holds for an hour.
  const holds = !fresh && Number.isFinite(was.read_at) && now - was.read_at <= READING_MS;

  const drops = Number(presenceDrops30m) || 0;
  const flapping = drops >= POWER_RULES.flap_drops || (was.flapping === true && drops > 0);
  const degraded = fresh
    ? !!telemetry.warnings?.includes('USB_VBUS_SAG')
      || (vbus !== null && vbus < POWER_RULES.vbus_low_mv && b.charge_switch_suspended !== true && emptying)
    : holds && was.degraded === true;
  // Entered at `enter`, left at `leave` or on a charger; in between it stays as it was.
  const below = (flag, enter, leave) => {
    if (!fresh) return holds && was[flag] === true;
    if (charging) return false;
    if (level === null) return was[flag] === true;
    return (level <= enter && emptying) || (level < leave && was[flag] === true);
  };
  const low = below('low', POWER_RULES.low_pct, POWER_RULES.low_resume_pct);
  const critical = below('critical', POWER_RULES.critical_pct, POWER_RULES.critical_resume_pct);
  const name = critical ? STATES.CRITICAL_BATTERY_PARK : low ? STATES.LOW_BATTERY_SHED
    : degraded ? STATES.POWER_DEGRADED : flapping ? STATES.USB_FLAPPING : STATES.NORMAL;

  // Levels since it last charged, one for each reading: they give the rate it empties at.
  let levels = charging ? [] : (was.levels || []).filter(([t]) => now - t <= TREND_MS);
  if (fresh && level !== null && !charging && levels.at(-1)?.[0] !== at) levels = [...levels, [at, level]];
  const [first, last] = [levels[0], levels.at(-1)];
  const span = levels.length > 1 ? last[0] - first[0] : 0;

  const powered = typeof b.powered === 'boolean' ? b.powered : was.powered ?? null;
  const flips = (was.powered_flips || []).filter((t) => now - t < DAY);
  if (typeof was.powered === 'boolean' && powered !== was.powered) flips.push(at ?? now);

  state[deviceId] = {
    state: name,
    since: was.state === name ? was.since : now,
    flapping, degraded, low, critical,
    drops_30m: drops,
    disconnects_24h: Number(disconnects24h) || 0,
    powered,
    powered_flips: flips.slice(-FLIPS_KEPT),
    vbus_mv: fresh ? vbus : was.vbus_mv ?? null,
    level_pct: level ?? was.level_pct ?? null,
    levels,
    discharge_pct_per_h: span >= TREND_MIN_MS ? Math.round(((first[1] - last[1]) / (span / HOUR)) * 10) / 10 : null,
    read_at: at ?? was.read_at ?? null,
    updated_at: now,
  };
  return state[deviceId];
}

const is = (entry, ...names) => !!entry && names.includes(entry.state);
const isFlapping = (entry) => entry?.flapping === true || is(entry, STATES.USB_FLAPPING);
// Its charger or cable cannot be relied on: what little it gives is not to be switched off.
const isFlappingOrSagged = (entry) => isFlapping(entry) || entry?.degraded === true || is(entry, STATES.POWER_DEGRADED);
// Only the work that matters most is worth what is left in the battery.
const shouldShedNonCampaign = (entry) => shouldParkAll(entry) || entry?.low === true || is(entry, STATES.LOW_BATTERY_SHED);
const shouldParkAll = (entry) => entry?.critical === true || is(entry, STATES.CRITICAL_BATTERY_PARK);

module.exports = { STATES, POWER_RULES, READING_MS, updatePhonePowerState, isFlapping, isFlappingOrSagged, shouldShedNonCampaign, shouldParkAll };
