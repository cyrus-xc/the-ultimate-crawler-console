'use strict';
// The power state of one phone, step by step. The numbers are the Redmi's on its loose charger (2026-12-24):
// present 1, online 0, 4000 mV, 50 mA, 30 disconnects a day, 3 % an hour.
const test = require('node:test');
const assert = require('node:assert/strict');
const { STATES, POWER_RULES, updatePhonePowerState, isFlapping, isFlappingOrSagged, shouldShedNonCampaign, shouldParkAll } = require('../tools/brain/phone_power_fsm');

const MIN = 60000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 24, 4);
const REDMI = 'android:7e9c701e';

function phone() {
  let state = {};
  let now = T0;
  return {
    get now() { return now; },
    get state() { return state; },
    // One round of the watcher `after` minutes later, over the JSON that state.json would keep.
    step(battery, { after = 5, drops = 0, day = 0, warnings = [], stale = false } = {}) {
      now += after * MIN;
      state = JSON.parse(JSON.stringify(state));
      const telemetry = battery && { collected_at: new Date(now).toISOString(), stale, warnings, battery: { charge_switch_suspended: false, ...battery } };
      const entry = updatePhonePowerState(state, REDMI, { telemetry, presenceDrops30m: drops, disconnects24h: day, now });
      assert.equal(state[REDMI], entry);
      return entry.state;
    },
    entry: () => state[REDMI],
  };
}
const charging = (level_pct) => ({ level_pct, status: 'charging', powered: true, usb_present: true, usb_online: true, vbus_mv: 5000 });
const loose = (level_pct) => ({ level_pct, status: 'discharging', powered: false, usb_present: true, usb_online: false, vbus_mv: 4000, input_settled_ma: 50 });
const unplugged = (level_pct) => ({ level_pct, status: 'discharging', powered: false, usb_present: false, usb_online: false, vbus_mv: null });

test('three drops in half an hour are flapping, and it ends only after half an hour without one', () => {
  const p = phone();
  assert.equal(p.step(charging(60), { drops: 2 }), STATES.NORMAL);
  assert.equal(p.step(charging(60), { drops: 3, day: 12 }), STATES.USB_FLAPPING);
  const { since } = p.entry();
  assert.equal(p.step(charging(60), { drops: 1, day: 12 }), STATES.USB_FLAPPING, 'still one in the last half hour');
  assert.equal(p.entry().since, since, 'since when it lasts is kept');
  assert.deepEqual([p.entry().drops_30m, p.entry().disconnects_24h], [1, 12]);
  assert.equal(p.step(charging(60), { drops: 0, day: 12 }), STATES.NORMAL);
  assert.equal(p.step(null, { drops: 4 }), STATES.USB_FLAPPING, 'the drops count without any telemetry');
});

test('a charger that is there and gives nothing is a degraded one; our own switch is not', () => {
  const p = phone();
  assert.equal(p.step(loose(60)), STATES.POWER_DEGRADED);
  assert.equal(p.step(charging(60)), STATES.NORMAL);
  assert.equal(p.step({ ...loose(60), charge_switch_suspended: true }), STATES.NORMAL, 'switched off by us');
  assert.equal(p.step({ ...loose(60), charge_switch_suspended: null }), STATES.POWER_DEGRADED, 'an unreadable switch excuses nothing');
  assert.equal(p.step({ ...loose(60), vbus_mv: 4500 }), STATES.NORMAL);
  assert.equal(p.step({ level_pct: 60, status: 'charging', powered: true }, { warnings: ['USB_VBUS_SAG'] }), STATES.POWER_DEGRADED, 'or what the telemetry warns of');
});

test('a low battery sheds at 25 % and parks at 15 %, and comes back ten points higher or on a charger', () => {
  const p = phone();
  const seen = (level) => p.step(unplugged(level));
  assert.deepEqual([26, 25, 30, 34, 35].map(seen), [STATES.NORMAL, STATES.LOW_BATTERY_SHED, STATES.LOW_BATTERY_SHED, STATES.LOW_BATTERY_SHED, STATES.NORMAL]);
  assert.deepEqual([25, 16, 15, 20, 24, 25, 34, 35].map(seen), [
    STATES.LOW_BATTERY_SHED, STATES.LOW_BATTERY_SHED, STATES.CRITICAL_BATTERY_PARK, STATES.CRITICAL_BATTERY_PARK, STATES.CRITICAL_BATTERY_PARK,
    STATES.LOW_BATTERY_SHED, STATES.LOW_BATTERY_SHED, STATES.NORMAL]);
  assert.equal(seen(10), STATES.CRITICAL_BATTERY_PARK);
  assert.equal(p.step(charging(10)), STATES.NORMAL, 'a phone that charges is on its way up');
  assert.equal(p.step({ level_pct: 20, status: 'not_charging', powered: true }), STATES.NORMAL, 'low, but it does not empty');
});

test('the worst state gives the name, and the flags keep the others', () => {
  const p = phone();
  assert.equal(p.step(loose(12), { drops: 5, day: 30 }), STATES.CRITICAL_BATTERY_PARK);
  const { flapping, degraded, low, critical } = p.entry();
  assert.deepEqual([flapping, degraded, low, critical], [true, true, true, true]);
  assert.equal(p.step(loose(60), { drops: 5 }), STATES.POWER_DEGRADED);
  assert.equal(isFlapping(p.entry()), true);
});

test('what was known holds for an hour without a reading, and then no longer', () => {
  const p = phone();
  p.step(loose(20));
  assert.equal(p.step(null, { after: 30 }), STATES.LOW_BATTERY_SHED, 'off USB it does not charge either');
  assert.equal(p.step(loose(90), { after: 5, stale: true }), STATES.LOW_BATTERY_SHED, 'an old file is no reading');
  assert.equal(p.entry().level_pct, 20);
  assert.equal(p.step(null, { after: 26 }), STATES.NORMAL);
  // An entry of a phone that adb does not see has no battery part.
  p.step(loose(20));
  assert.equal(updatePhonePowerState(p.state, REDMI, { telemetry: { collected_at: new Date(p.now).toISOString(), connection: 'offline', warnings: ['NOT_CONNECTED'] }, now: p.now + MIN }).state, STATES.LOW_BATTERY_SHED);
});

test('the rate it empties at and how often its power flips', () => {
  const p = phone();
  p.step(charging(80));
  for (let i = 0; i <= 12; i++) p.step(loose(80 - Math.floor(i / 4))); // 3 % in an hour
  assert.equal(p.entry().discharge_pct_per_h, 3);
  // The same telemetry file read twice is one reading.
  const { levels } = p.entry();
  updatePhonePowerState(p.state, REDMI, { telemetry: { collected_at: new Date(p.now).toISOString(), battery: loose(77) }, now: p.now + MIN });
  assert.deepEqual(p.entry().levels, levels);
  p.step(charging(77));
  assert.equal(p.entry().discharge_pct_per_h, null, 'it starts again after charging');
  for (let i = 0; i < 6; i++) p.step(i % 2 ? charging(77) : loose(77));
  assert.equal(p.entry().powered_flips.length, 8);
  p.step(charging(77), { after: 25 * 60 });
  assert.equal(p.entry().powered_flips.length, 0, 'flips of the last day only');
  assert.ok(JSON.stringify(p.state).length < 4000, 'small enough for state.json');
});

test('phones do not share a state, and the helpers also read an entry that is only a name', () => {
  const state = {};
  updatePhonePowerState(state, 'a', { presenceDrops30m: 3, now: T0 });
  updatePhonePowerState(state, 'b', { telemetry: { battery: unplugged(10) }, now: T0 });
  assert.deepEqual([state.a.state, state.b.state], [STATES.USB_FLAPPING, STATES.CRITICAL_BATTERY_PARK], 'a reading without a time is from now');
  const say = (entry) => [isFlappingOrSagged(entry), shouldShedNonCampaign(entry), shouldParkAll(entry)];
  assert.deepEqual(say(undefined), [false, false, false]);
  assert.deepEqual(Object.values(STATES).map((state) => say({ state })), [
    [false, false, false], [true, false, false], [true, false, false], [false, true, false], [false, true, true]]);
  assert.equal(POWER_RULES.flap_window_ms, 30 * MIN);
});
