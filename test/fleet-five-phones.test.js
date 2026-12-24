'use strict';
// Five phones at once: two active, one warming in, two standbys. Every test is a case that two phones never showed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer } = require('../service/pacer');
const { Scheduler } = require('../service/scheduler');
const { pacedAccepts } = require('../service/worker');
const { WebActivity } = require('../service/web_activity');
const { PhoneWarmup } = require('../service/phone_warmup');
const { readPowerBattery } = require('../service/fleet_roles');
const { applyReroutes } = require('../service/activity_reroute');
const { sharedExits } = require('../tools/watcher/phone_proxy');
const planner = require('../tools/watcher/behavior_planner');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOON = Date.parse('2026-12-22T12:00:00+08:00');
const [P1, P2, P3, P4, P5] = ['android:p1', 'android:p2', 'android:p3', 'android:p4', 'android:p5'];
const FIVE = [P1, P2, P3, P4, P5];
const HOURS = Object.fromEntries(FIVE.map((id) => [id, ['02:00', '07:00']]));
const ROLES = { [P1]: {}, [P2]: {}, [P3]: { role: 'warm_in' }, [P4]: { role: 'hot_standby' }, [P5]: { role: 'hot_standby' } };

function fleet(t, { file = ':memory:', at = NOON, devices = ROLES, android = {}, random = () => 0.5, config = {} } = {}) {
  const clock = { at }, now = () => clock.at;
  const store = new Store(file, { now });
  t.after(() => store.close());
  for (const id of FIVE) store.register({ id, kind: 'android', serial: id.slice(8), capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const profile = {
    android: { gap_s: { median: 8, sigma: 0.2, min: 5, max: 20 }, burst: [20, 30], break_s: [60, 120], daily_cap: 120, start_stagger_s: [0, 0], devices, ...android },
    web: { gap_s: { median: 15, sigma: 0.2, min: 8, max: 30 }, burst: [15, 20], break_s: [120, 180], daily_cap: 100, start_stagger_s: [0, 0], devices: {} },
    brake: { codes: ['VERIFICATION_REQUIRED'], repeat_window_h: 48, after_wake_min: [10, 40] },
  };
  const exits = { config };
  const pacer = new Pacer(store, profile, { now, random, standbyFile: null, sharedExits: () => sharedExits(exits.config) });
  let n = 0;
  const read = (extra = {}) => store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'r' + n++, platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: String(n).padStart(24, 'a') }], params: { max_items: 1 }, ...extra });
  const claim = (deviceIds = FIVE.filter((id) => pacer.ready(id))) => store.claim({ deviceIds, accepts: pacedAccepts(pacer) });
  const events = (type) => store.db.prepare('SELECT payload FROM events WHERE type=? ORDER BY seq').all(type).map((e) => JSON.parse(e.payload));
  return { clock, store, profile, pacer, exits, read, claim, events, covers: () => FIVE.filter((id) => pacer.roleStatus(id).standby_promoted) };
}

// 11-20, 11-26 and 12-15 adb lost both phones in the same second. The queue answered NO_AVAILABLE_DEVICE to all that waited.
test('a hub that drops all five phones holds the queue, and the same reads run when they are back', (t) => {
  const f = fleet(t, { devices: Object.fromEntries(FIVE.map((id) => [id, {}])) });
  const reads = [f.read(), f.read(), f.read()];
  for (const id of FIVE) f.store.setPresence(id, false);
  assert.equal(f.store.claim(), null);
  for (const r of reads) {
    const seen = f.store.request(r.id);
    assert.equal(seen.state, 'waiting_resources');
    assert.equal(seen.reason, 'DEVICE_DISCONNECTED');
  }
  f.clock.at += 5 * MIN;
  for (const id of FIVE) f.store.setPresence(id, true);
  const claims = [f.store.claim(), f.store.claim(), f.store.claim()];
  assert.equal(new Set(claims.map((c) => c.device_id)).size, 3, 'three phones, one read each');
  assert.equal(f.store.claim(), null);
});

test('the wait for a lost phone ends with the queue timeout, and never starts for a phone that needs a person', (t) => {
  const f = fleet(t);
  const bounded = f.read();
  for (const id of FIVE) f.store.setPresence(id, false);
  f.store.claim();
  f.clock.at += 1800 * 1000;
  f.store.claim();
  assert.equal(f.store.request(bounded.id).state, 'failed');
  assert.equal(f.store.request(bounded.id).units[0].error.code, 'QUEUE_DEADLINE');
  for (const [what, change] of [['a phone out of service', "health='unavailable'"], ['a lost phone whose login is out', `faults='{"xiaohongshu":"LOGIN_REQUIRED"}'`]]) {
    f.store.db.exec(`UPDATE devices SET ${change}`);
    const r = f.read();
    f.store.claim();
    assert.equal(f.store.request(r.id).units[0].error.code, 'NO_AVAILABLE_DEVICE', what);
    f.store.db.exec("UPDATE devices SET health='disconnected',faults='{}'");
  }
});

test('a read that one phone failed waits for the other phone while that is only unplugged', (t) => {
  const f = fleet(t);
  const r = f.read({ routing: { device_ids: [P1, P2] } });
  const first = f.store.claim();
  const other = first.device_id === P1 ? P2 : P1;
  f.store.setPresence(other, false);
  f.store.fail(first, { code: 'OBSERVER_DETACHED', scope: 'device' });
  assert.equal(f.store.claim(), null);
  assert.equal(f.store.request(r.id).reason, 'DEVICE_DISCONNECTED');
  f.store.setPresence(other, true);
  assert.equal(f.store.claim().device_id, other);
});

test('two processes on one queue give five phones five different reads and nothing twice', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'five-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fleet(t, { file: path.join(dir, 'queue.db') });
  const other = new Store(path.join(dir, 'queue.db'), { now: () => f.clock.at });
  t.after(() => other.close());
  for (let i = 0; i < 8; i++) f.read();
  const claims = [];
  for (let i = 0; i < 6; i++) claims.push(f.store.claim(), other.claim());
  const got = claims.filter(Boolean);
  assert.equal(got.length, 5);
  assert.equal(new Set(got.map((c) => c.device_id)).size, 5);
  assert.equal(new Set(got.map((c) => c.unit_id)).size, 5);
});

test('a process that stood still for longer than a lease isolates nobody, and a holder that is gone is still found', async (t) => {
  const store = new Store(':memory:', { leaseMs: 300 });
  t.after(() => store.close());
  for (const id of FIVE) store.register({ id, kind: 'android', serial: id.slice(8), capabilities: [] });
  const scheduler = new Scheduler(store, new Map());
  const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  scheduler.tick();
  const leases = FIVE.map((id) => store.externalLease(id, 'work'));
  stall();
  store.heartbeat(leases[0]);
  scheduler.tick();
  for (const lease of leases) store.heartbeat(lease);
  assert.ok(store.devices().every((d) => d.owner && !d.quarantined));
  assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE type='service.stalled'").get().n, 1);
  await scheduler.close();
  stall();
  store.expire();
  assert.ok(store.devices().every((d) => !d.owner && d.quarantined), 'without a scheduler of its own the store trusts the clock');
});

test('a standby covers for a phone that stays away for ten minutes, and leaves once it has been back for thirty', (t) => {
  const f = fleet(t);
  f.store.setPresence(P1, false);
  assert.deepEqual(f.covers(), []);
  f.clock.at += 9 * MIN;
  assert.deepEqual(f.covers(), []);
  f.clock.at += MIN;
  assert.deepEqual(f.covers(), [P4]);
  f.store.setPresence(P1, true);
  assert.deepEqual(f.covers(), [P4], 'back for a moment is not back');
  f.clock.at += 29 * MIN;
  assert.deepEqual(f.covers(), [P4]);
  f.clock.at += MIN;
  assert.deepEqual(f.covers(), []);
});

// The Redmi's loose charger: up to 30 disconnects a day, most of them for seconds.
test('a loose plug that drops every few minutes brings no standby in, and does not send one away', (t) => {
  const f = fleet(t);
  const away = (gone, back) => { f.store.setPresence(P1, false); f.clock.at += gone * MIN; const seen = f.covers(); f.store.setPresence(P1, true); f.clock.at += back * MIN; return [seen, f.covers()]; };
  for (let i = 0; i < 8; i++) assert.deepEqual(away(4, 2), [[], []], 'never ten minutes in a row');
  assert.deepEqual(away(11, 5), [[P4], [P4]]);
  for (let i = 0; i < 4; i++) assert.deepEqual(away(2, 20), [[P4], [P4]], 'never thirty minutes in a row');
  f.clock.at += 10 * MIN;
  assert.deepEqual(f.covers(), []);
  // Other events of a busy phone in between change nothing about it.
  f.store.setPresence(P1, false); f.clock.at += 10 * MIN;
  for (let i = 0; i < 450; i++) f.store.event(null, 'lease.acquired', { device_id: P1, n: i });
  assert.deepEqual(f.covers(), [P4]);
});

test('a brake, a fault and a phone out of service still bring the standby at once, and it leaves at once', (t) => {
  const f = fleet(t);
  const set = (sql) => f.store.db.prepare(`UPDATE devices SET ${sql} WHERE id=?`).run(P1);
  for (const [out, back] of [["health='unavailable'", "health='ready'"], ['quarantined=1', 'quarantined=0'], ["faults='{\"xiaohongshu\":\"LOGIN_REQUIRED\"}'", "faults='{}'"]]) {
    set(out);
    assert.deepEqual(f.covers(), [P4], out);
    set(back);
    assert.deepEqual(f.covers(), [], back);
  }
});

test('a phone whose plug went under a running item keeps its standby for half an hour after the repair', (t) => {
  const f = fleet(t);
  const lose = () => f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(P1);
  const repair = (extra) => { f.clock.at += 10 * MIN; f.store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(P1); f.store.event(null, 'device.connection_verified', { device_id: P1, healthy: true, auto: 'ui_miss', ...extra }); f.clock.at += MIN; };
  lose();
  assert.deepEqual(f.covers(), [P4], 'out of service brings it in at once, as before');
  repair({ usb_blip: true });
  assert.deepEqual(f.covers(), [P4]);
  f.clock.at += 28 * MIN;
  assert.deepEqual(f.covers(), [P4]);
  f.clock.at += MIN;
  assert.deepEqual(f.covers(), []);
  lose();
  assert.deepEqual(f.covers(), [P4]);
  repair({});
  assert.deepEqual(f.covers(), [], 'a missed control on its screen says nothing about the plug');
});

test('a phone taken off USB on purpose brings no standby, not even in the half hour after it', (t) => {
  const f = fleet(t);
  f.store.db.exec('CREATE TABLE IF NOT EXISTS device_charge_hold(device_id TEXT PRIMARY KEY, reason TEXT, started INTEGER, until INTEGER, ended INTEGER, failed INTEGER DEFAULT 0)');
  const hold = (started, until, ended) => f.store.db.prepare('INSERT OR REPLACE INTO device_charge_hold(device_id,reason,started,until,ended) VALUES (?,?,?,?,?)').run(P1, 'full', started, until, ended);
  const from = f.clock.at;
  hold(from, from + 2 * HOUR, null);
  f.store.setPresence(P1, false);
  f.clock.at += 2 * HOUR;
  assert.deepEqual(f.covers(), []);
  hold(from, from + 2 * HOUR, f.clock.at);
  f.store.setPresence(P1, true);
  f.clock.at += MIN;
  assert.deepEqual(f.covers(), []);
  // One that does not come back after its hold is away like any other.
  f.clock.at += 3 * HOUR;
  const again = f.clock.at;
  hold(again, again + HOUR, null);
  f.store.setPresence(P1, false);
  f.clock.at += HOUR;
  hold(again, again + HOUR, f.clock.at);
  f.clock.at += 9 * MIN;
  assert.deepEqual(f.covers(), []);
  f.clock.at += MIN;
  assert.deepEqual(f.covers(), [P4]);
});

// power-state.json as the watcher writes it, half an hour at a time. `states`: {phone: name of its power state}.
function powered(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'power-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fleet(t, options);
  f.pacer.standbyFile = path.join(dir, 'standby.json');
  const entries = (states = {}) => Object.fromEntries(Object.entries(states).map(([id, state]) => [id, { state, since: f.clock.at, expires_at: f.clock.at + 30 * MIN }]));
  const say = (battery, { cover = battery, flapping } = {}) => fs.writeFileSync(path.join(dir, 'power-state.json'), JSON.stringify({ version: 1, battery: entries(battery), cover: entries(cover), flapping: entries(flapping) }));
  // Which of these phones the queue would give a read of this priority.
  const takes = (priority, ids = FIVE) => ids.filter((id) => f.pacer.ready(id) && pacedAccepts(f.pacer)(id, { operation: 'profile.posts', priority }));
  return { ...f, say, takes };
}

test('a phone at 25 % keeps campaign work only, its other work goes to the healthy ones, and a standby comes in', (t) => {
  const f = powered(t);
  f.say({ [P1]: 'LOW_BATTERY_SHED' });
  for (const priority of ['background', 'normal']) assert.deepEqual(f.takes(priority), [P2, P3, P4], priority);
  assert.deepEqual(f.takes('campaign'), [P1, P2, P3, P4]);
  assert.deepEqual(f.covers(), [P4]);
  assert.equal(f.pacer.view(P4).promoted_reason, 'peer_low_battery:' + P1);
  assert.deepEqual([f.pacer.view(P1).state, f.pacer.view(P1).battery_state], ['ready', 'LOW_BATTERY_SHED'], 'and it says why');
  // The real queue: an ordinary read waits rather than going to it, a campaign read does not.
  f.read({ priority: 'normal' });
  assert.equal(f.claim([P1]), null);
  assert.equal(f.claim([P2]).device_id, P2);
  f.read({ priority: 'campaign' });
  assert.equal(f.claim([P1]).device_id, P1);
});

test('a phone at 15 % takes nothing at all, not even a campaign read, an approved follow or browsing', (t) => {
  const f = powered(t);
  const activity = new WebActivity(f.store, new Map(FIVE.map((id) => [id, { activity: async () => ({}) }])), { pacer: f.pacer, plan: { devices: {} }, phoneActivity: true });
  activity.due = () => 'an approved follow';
  const warmup = new PhoneWarmup(f.store, {}, { browse: async () => {}, pacer: f.pacer });
  const does = (id) => [activity.phoneJob(id, f.clock.at), warmup.inSession(id, { manual: 1 }, f.clock.at)];
  assert.deepEqual(does(P1), ['an approved follow', true]);
  f.say({ [P1]: 'CRITICAL_BATTERY_PARK' });
  for (const priority of ['background', 'normal', 'campaign']) {
    assert.equal(f.takes(priority).includes(P1), false, priority);
    assert.equal(f.pacer.excludes(P1, 'profile.posts', f.clock.at, { priority, pinned: true }), true, priority);
  }
  const seen = f.pacer.view(P1);
  assert.deepEqual([seen.state, seen.reason, seen.battery_state], ['rest', 'CRITICAL_BATTERY_PARK', 'CRITICAL_BATTERY_PARK']);
  assert.deepEqual(does(P1), [null, false]);
  f.read({ priority: 'campaign', routing: { device_ids: [P1] } });
  assert.equal(f.claim([P1]), null);
  assert.deepEqual(f.covers(), [P4]);
  // At 25 % it still does its approved work, and no longer browses to pass the time.
  f.say({ [P1]: 'LOW_BATTERY_SHED' });
  assert.deepEqual(does(P1), ['an approved follow', false]);
});

test('a phone that charges or is back above the mark works again at once, while its standby stays for half an hour', (t) => {
  const f = powered(t);
  f.read({ priority: 'normal', routing: { device_ids: [P1] } });
  for (const state of ['LOW_BATTERY_SHED', 'CRITICAL_BATTERY_PARK']) {
    f.say({ [P1]: state });
    assert.equal(f.claim([P1]), null, state);
  }
  // The watcher took the entry out: same second, same read.
  f.say({}, { cover: { [P1]: 'CRITICAL_BATTERY_PARK' } });
  assert.deepEqual([f.pacer.view(P1).state, 'battery_state' in f.pacer.view(P1)], ['ready', false]);
  assert.equal(f.claim([P1]).device_id, P1);
  assert.deepEqual(f.covers(), [P4]);
  f.clock.at += 30 * MIN;
  assert.deepEqual(f.covers(), []);
  // A watcher that stopped renews nothing: the phone is not held for good.
  f.say({ [P2]: 'CRITICAL_BATTERY_PARK' });
  assert.equal(f.takes('normal').includes(P2), false);
  f.clock.at += 30 * MIN;
  assert.equal(f.takes('normal').includes(P2), true);
});

test('a bad charger, a loose plug or no file at all changes nothing for a phone', (t) => {
  const f = powered(t);
  const all = () => ['background', 'normal', 'campaign'].map((priority) => f.takes(priority));
  const before = [all(), FIVE.map((id) => f.pacer.view(id)), f.covers()];
  f.say({ [P1]: 'NORMAL', [P2]: 'POWER_DEGRADED', [P3]: 'USB_FLAPPING' }, { cover: {}, flapping: { [P1]: 'USB_FLAPPING' } });
  assert.deepEqual([all(), FIVE.map((id) => f.pacer.view(id)), f.covers()], before);
  f.say({}, { flapping: { [P1]: 'USB_FLAPPING', [P2]: 'USB_FLAPPING' } });
  assert.deepEqual([all(), FIVE.map((id) => f.pacer.view(id)), f.covers()], before);
  f.pacer.standbyFile = null;
  assert.deepEqual(all(), before[0]);
  assert.deepEqual([readPowerBattery(null), readPowerBattery(path.join(os.tmpdir(), 'none', 'standby.json'))], [{}, {}]);
});

test('a standby that is nearly empty itself covers for nobody, and a brake still comes before the battery', (t) => {
  const f = powered(t);
  f.say({ [P1]: 'CRITICAL_BATTERY_PARK', [P4]: 'LOW_BATTERY_SHED' });
  assert.deepEqual(f.covers(), [P5]);
  f.pacer.finished(P1, 'VERIFICATION_REQUIRED', f.clock.at, 'profile.posts');
  const until = f.pacer.view(P1).brake_until;
  assert.deepEqual([f.pacer.view(P1).state, f.pacer.view(P1).reason], ['brake', 'VERIFICATION_REQUIRED']);
  f.say({});
  assert.deepEqual([f.pacer.view(P1).state, f.pacer.view(P1).brake_until], ['brake', until], 'charging ends no brake');
});

test('a parked phone leaves its exit free for a standby, one that still works does not', (t) => {
  const relay = { host: 'relay.example.net', port: 1080 };
  const f = powered(t, { config: { [P1]: relay, [P4]: relay } });
  f.say({ [P1]: 'LOW_BATTERY_SHED' });
  assert.deepEqual(f.covers(), [P5], 'it reads campaigns there');
  f.say({ [P1]: 'CRITICAL_BATTERY_PARK' });
  assert.deepEqual(f.covers(), [P4]);
  f.say({}, { cover: { [P1]: 'CRITICAL_BATTERY_PARK' } });
  assert.deepEqual(f.covers(), [P5], 'it works again');
});

test('a phone that is just back works again, so no standby joins it on its own exit', (t) => {
  const relay = { host: 'relay.example.net', port: 1080 };
  const f = fleet(t, { config: { [P1]: relay, [P4]: relay } });
  f.store.setPresence(P1, false);
  f.clock.at += 10 * MIN;
  assert.deepEqual(f.covers(), [P4], 'nobody works there now');
  f.store.setPresence(P1, true);
  assert.deepEqual(f.covers(), [P5], 'two working phones never share an exit');
});

test('two standbys behind one relay never work side by side, and neither blocks the other while both wait', (t) => {
  const relay = { host: 'relay.example.net', port: 1080 };
  const f = fleet(t, { config: { [P4]: relay, [P5]: relay } });
  f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(P1);
  assert.deepEqual(f.covers(), [P4]);
  f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(P2);
  assert.deepEqual(f.covers(), [P4], 'two phones are out, but the second standby leaves through the exit of the first');
  f.exits.config = { [P4]: relay, [P5]: { ...relay, port: 1081 } };
  assert.deepEqual(f.covers(), [P4, P5]);
});

test('the standby that is awake covers, not the one that sleeps until morning', (t) => {
  const f = fleet(t, { android: { sleep: { ...HOURS, [P4]: ['11:00', '16:00'] } } });
  f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(P1);
  assert.deepEqual(f.covers(), [P5]);
  f.clock.at = Date.parse('2026-12-22T16:30:00+08:00');
  assert.deepEqual(f.covers(), [P4]);
});

test('the ramp of a new phone starts with its first item and starts again after a night', (t) => {
  const f = fleet(t, { at: Date.parse('2026-12-22T19:00:00+08:00'), android: { sleep: { [P3]: ['23:00', '04:00'] } } });
  const ramp = (when) => { f.clock.at = Date.parse(when + ':00+08:00'); return f.pacer.view(P3).warm_in_progress; };
  assert.equal(ramp('2026-12-22T19:00'), 0);
  assert.equal(ramp('2026-12-22T22:00'), 0, 'three hours without work ramp nothing up');
  f.pacer.started(P3, 'profile.posts');
  assert.equal(ramp('2026-12-22T22:48'), 0.4);
  assert.equal(ramp('2026-12-23T04:00'), 0, 'a phone that went to bed at 40 % does not get up at 100 %');
  assert.equal(ramp('2026-12-23T05:00'), 0.5);
  assert.equal(ramp('2026-12-23T06:00'), 1);
  assert.equal(ramp('2026-12-24T04:30'), 1, 'the next night does not start it again');
});

test('a phone without its own line, or without its hours of sleep, in config/pacing.json takes no work and says why', (t) => {
  const { [P5]: left, ...listed } = ROLES;
  const f = fleet(t, { devices: listed });
  f.read({ routing: { device_ids: [P5] }, priority: 'campaign' });
  assert.equal(f.claim(), null);
  assert.equal(f.claim([P5]), null, 'also when a caller asks for this phone by name');
  const seen = f.pacer.view(P5);
  assert.deepEqual([seen.state, seen.reason, seen.role], ['standby', 'PACING_ENTRY_MISSING', 'unlisted']);
  f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(P1);
  assert.deepEqual(f.covers(), [P4], 'and it covers for nobody');
  f.profile.android.devices[P5] = { role: 'warm_in' };
  f.profile.android.sleep = { ...HOURS };
  delete f.profile.android.sleep[P5];
  assert.equal(f.claim([P5]), null, 'it would read around the clock');
  assert.deepEqual([f.pacer.view(P5).state, f.pacer.view(P5).reason], ['standby', 'PACING_SLEEP_MISSING']);
  f.profile.android.sleep[P5] = ['03:00', '08:00'];
  assert.equal(f.claim([P5]).device_id, P5);
});

// 12-22 and 12-23: four moves were ordered and not one follow moved. The new follow is created a moment after the look.
test('the follows of a stopped phone move to a phone that works, not to one that waits as a standby', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reroute-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fleet(t, { file: path.join(dir, 'queue.db') });
  const activity = new WebActivity(f.store, new Map(FIVE.map((id) => [id, { activity: async () => ({}) }])), { pacer: f.pacer, plan: { devices: {} }, phoneActivity: true });
  const follow = activity.propose('follow', P1, { user_id: 'a'.repeat(24) });
  f.pacer.started(P1, 'profile.posts');
  f.pacer.finished(P1, 'VERIFICATION_REQUIRED');
  fs.mkdirSync(path.join(dir, 'brain'));
  fs.writeFileSync(path.join(dir, 'brain', 'reroute.json'), JSON.stringify({ sources: { [P1]: { to: [P5, P2], since: NOON, expires_at: NOON + HOUR } } }));
  assert.deepEqual(f.covers(), [P4], 'the first standby covers, the second one goes on waiting');
  let at = NOON + MIN;
  Object.defineProperty(f.clock, 'at', { get: () => at++ });
  const [done] = applyReroutes(activity);
  assert.deepEqual([done.moved.length, done.parked], [1, 0]);
  const moved = activity.get(done.moved[0]);
  assert.deepEqual([moved.device_id, moved.payload.user_id], [P2, 'a'.repeat(24)]);
  assert.equal(activity.get(follow.id).result.code, 'REROUTED');
});

test('phones told to sleep after each other in a circle keep their own hours instead of stopping the scheduler', (t) => {
  const sleep = { [P1]: ['23:00', '04:00'], [P2]: ['03:00', '08:00'], [P3]: ['06:00', '10:00'] };
  const f = fleet(t, { android: { sleep, sleep_after: { [P1]: P2, [P2]: P1, [P3]: P3 } } });
  for (const id of [P1, P2, P3]) assert.equal(f.pacer.state(id).state, 'ready');
  f.clock.at = Date.parse('2026-12-23T06:30:00+08:00');
  assert.deepEqual([P1, P2, P3].map((id) => f.pacer.state(id).state), ['ready', 'sleep', 'sleep']);
});

test('a second signal never ends the rest of the first one sooner', (t) => {
  let draw = 1;
  const f = fleet(t, { random: () => draw });
  f.pacer.finished(P1, 'VERIFICATION_REQUIRED', NOON, 'profile.posts');
  const first = f.pacer.view(P1).brake_until;
  assert.ok(first > NOON);
  f.pacer.profile.brake.repeat_window_h = 0;
  draw = 0;
  f.pacer.finished(P1, 'VERIFICATION_REQUIRED', NOON + MIN, 'profile.posts');
  assert.equal(f.pacer.view(P1).brake_until, first);
});

test('five phones, one tick: the active ones and the new one work, the standbys wait until one is braked', (t) => {
  const f = fleet(t);
  for (let i = 0; i < 5; i++) f.read();
  const work = () => { const ids = []; for (let c; (c = f.claim());) { ids.push(c.device_id); f.pacer.started(c.device_id, 'profile.posts'); } return ids.sort(); };
  assert.deepEqual(work(), [P1, P2, P3]);
  f.pacer.finished(P2, 'VERIFICATION_REQUIRED', f.clock.at, 'profile.posts');
  assert.deepEqual(work(), [P4]);
  assert.equal(f.pacer.view(P4).promoted_reason, 'peer_braked:' + P2);
});

// ---- the daily plan (tools/watcher/behavior_planner.js)

const RANGE = { daily_cap: 80, daily_cap_range: [68, 95] };
function planning(t, devices) {
  const f = fleet(t, { devices }), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { ...f, plan: (ask) => planner.planDailyRhythm({ db: f.store.db, pacingCfg: { human_v1: f.profile }, outFile: path.join(dir, 'watcher', 'plan.json'), now: NOON, ask }) };
}

test('every phone in config/pacing.json gets a daily plan, also one the planner has no persona for', async (t) => {
  const f = planning(t, Object.fromEntries(FIVE.map((id) => [id, { ...RANGE }])));
  let asked;
  const answer = { daily_cap: 80, peak_hours: [12, 13, 20, 21], quiet_hours: [15, 16], burst_style: 'medium_casual', gap_multiplier: 1, friction_prebrake: false, reason: 'day' };
  const res = await f.plan(async (_system, user, options) => {
    asked = { devices: JSON.parse(user).devices, options };
    return JSON.stringify(Object.fromEntries(asked.devices.map((d) => [d.device_id, answer])));
  });
  const phones = res.planned.filter((p) => p.device_id.startsWith('android:p'));
  assert.deepEqual(phones.map((p) => p.device_id), FIVE);
  assert.ok(asked.options.maxTokens >= 260 * asked.devices.length, 'room for the answer of every device');
  // All five were given the same four busy hours; at most two may keep any of them.
  const busy = new Map();
  for (const p of phones) { assert.ok(p.peak_hours.length >= 2, p.device_id); for (const h of p.peak_hours) busy.set(h, (busy.get(h) || 0) + 1); }
  assert.ok(Math.max(...busy.values()) <= 2, JSON.stringify([...busy]));
  // The daily summary and the checkup ask without a list: one new phone that works keeps the platform in.
  const out = () => planner.collectFleetShare(f.store.db, NOON).excluded_platforms;
  f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id<>?").run(P5);
  assert.deepEqual(out(), []);
  f.store.db.prepare("UPDATE devices SET health='unavailable'").run();
  assert.deepEqual(out(), ['xiaohongshu']);
});

// 12-23 01:00 KST: no usable answer, and both braked phones got cap 68, gap x1.18 and quiet hours 10, 15, 16.
test('braked phones without an answer from the model get plans that differ', async (t) => {
  const f = planning(t, Object.fromEntries(FIVE.map((id) => [id, { ...RANGE }])));
  for (const id of FIVE) { f.pacer.row(id); f.store.db.prepare('UPDATE device_pacing SET last_brake_at=?,brake_until=? WHERE device_id=?').run(NOON - HOUR, NOON + HOUR, id); }
  const { planned } = await f.plan(async () => null);
  assert.deepEqual(planned.map((p) => p.device_id), FIVE);
  for (const p of planned) {
    assert.ok(p.friction_prebrake && p.burst_style === 'cautious_slow' && p.gap_multiplier >= 1.12, 'still protected');
    assert.ok(p.daily_cap >= 68 && p.daily_cap <= 68 + Math.round(27 * 0.35), String(p.daily_cap));
  }
  assert.ok(new Set(planned.map((p) => [p.daily_cap, p.gap_multiplier, p.quiet_hours].join())).size >= 4, JSON.stringify(planned.map((p) => [p.daily_cap, p.gap_multiplier, p.quiet_hours])));
});
