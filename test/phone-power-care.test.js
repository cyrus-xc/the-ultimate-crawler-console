'use strict';
// The watcher's care for a phone that is short of power: the loose charger, the three small playbooks, and
// what they leave behind. A real queue database and service for the leases, with one made-up phone on adb.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { DeviceModes } = require('../service/device_modes');
const { Pacer, loadProfile } = require('../service/pacer');
const { createServer } = require('../service/server');
const { Watcher } = require('../tools/watcher/watcher');
const { Guard } = require('../tools/watcher/guard');
const { createHealer } = require('../tools/watcher/self_heal');
const { chargeWanted } = require('../tools/brain/playbook_phone');
const { isRestingOrParked, PLAYBOOKS } = require('../tools/brain/playbook_phone_power');
const { SHELL, assertAdb } = require('../tools/brain/red_lines');

const MIN = 60000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 11, 24, 4);
const REDMI = 'android:7e9c701e';
const SPARE = 'android:spare';
const SERIAL = '7e9c701e';
const XHS = 'com.xingin.xhs';

async function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'power-care-'));
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(runtime);
  let now = START;
  const clock = () => now;
  const store = new Store(path.join(runtime, 'queue.db'), { now: clock });
  store.modes = new DeviceModes(store);
  const profile = loadProfile('human_v1');
  for (const id of [REDMI, SPARE]) store.register({ id, kind: 'android', serial: id.split(':')[1], capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  profile.android.devices[SPARE] = {};
  profile.android.sleep[SPARE] = ['03:00', '08:00'];
  const pacer = new Pacer(store, profile, { now: clock });
  for (const id of [REDMI, SPARE]) pacer.row(id, now);
  const token = 'fixture-power-credential-0000000000';
  const server = createServer({ store, token, pacer });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // What the phone shows. `mv` is the charger's line, `cpu` that of an XHS in the background, `refuses` the commands that fail.
  const phone = { level: 60, temp: 300, suspended: 0, timeout: 2147483647, brightness: 120, front: 'com.miui.home', cpu: 0, wifi: true, airplane: 0, rssi: -55, refuses: {} };
  const commands = [];
  const adb = async ([flag, serial, verb, line = '', ...rest]) => {
    assert.deepEqual([flag, rest], ['-s', []]);
    commands.push(`${serial} ${verb} ${line}`.trim());
    if (verb === 'reconnect') return '';
    if (verb === 'get-state') return 'offline\n';
    assert.equal(verb, 'shell');
    if (phone.refuses[line]) throw phone.refuses[line];
    switch (line) {
      case SHELL.batteryRead: return [phone.level, phone.temp, phone.suspended, phone.suspended ? 'Discharging' : 'Charging'].join('\n') + '\n';
      case SHELL.screenTimeout: return phone.timeout + '\n';
      case SHELL.chargeStop: phone.suspended = 1; return '';
      case SHELL.chargeStart: phone.suspended = 0; return '';
      case SHELL.brightnessRead: return phone.brightness + '\n';
      case SHELL.dimBrightness: phone.brightness = 10; return '';
      case SHELL.topWindowRead: return `  mCurrentFocus=Window{a1 u0 ${phone.front}/${phone.front}.Main}\n`;
      case SHELL.xhsProcessRead: return `%CPU   PID ARGS\n 1.0     1 init second_stage\n 0.5  4100 sh -c ${SHELL.xhsProcessRead}\n${phone.cpu === null ? '' : ` ${phone.cpu}  4242 ${XHS}\n 0.2  4300 ${XHS}:pushservice\n`}`;
      case SHELL.appStop: phone.cpu = null; return '';
      case SHELL.airplaneRead: return phone.airplane + '\n';
      case SHELL.wifiEnable: phone.wifi = true; return '';
      case SHELL.wifiRead: return `Wi-Fi is ${phone.wifi ? 'enabled' : 'disabled'}\nmWifiInfo SSID: ${phone.wifi && phone.ssid ? `"${phone.ssid}"` : '<unknown ssid>'}, BSSID: <none>, RSSI: ${phone.wifi ? phone.rssi : -127}, Link speed: 0Mbps\n`;
      default: throw new Error('unexpected ' + line);
    }
  };
  const sent = [];
  const w = new Watcher({
    runtime, now: clock, service: { url: base, token }, env: { FEISHU_APP_ID: 'a', FEISHU_APP_SECRET: 's', FEISHU_CHAT_ID: 'c', FEISHU_QUIET_HOURS: 'off' },
    fetchImpl: async (url, options = {}) => {
      if (url.startsWith(base)) return fetch(url, options);
      if (url.includes('/im/v1/messages')) sent.push(JSON.parse(JSON.parse(options.body).content).text);
      return { ok: true, json: async () => (url.includes('tenant_access_token') ? { tenant_access_token: 't' } : { code: 0 }) };
    },
  });
  w.guard = new Guard(w);
  w.healer = createHealer(w, { adb, sleep: async () => {}, standbys: () => [SPARE], proxySpec: () => null, findUhubctl: () => '/usr/bin/uhubctl' });
  t.after(async () => { w._brain?.close(); w.db.close(); await new Promise((resolve) => server.close(resolve)); store.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const file = (name) => { try { return JSON.parse(fs.readFileSync(path.join(runtime, 'brain', name + '.json'), 'utf8')); } catch { return null; } };
  const device = () => store.devices().find((d) => d.id === REDMI);
  // The 5-minute telemetry of the Redmi, as device_telemetry.js writes it.
  const telemetry = ({ battery = {}, network = {}, display = {}, cpu = 0, warnings = [], stays_awake = true } = {}) => {
    fs.mkdirSync(path.join(runtime, 'watcher'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'watcher', 'device-telemetry.json'), JSON.stringify({ devices: { [SERIAL]: {
      collected_at: new Date(now).toISOString(), connection: 'device', stays_awake, warnings,
      battery: { level_pct: 60, temp_c: 30, status: 'charging', powered: true, charge_switch_suspended: false, usb_present: true, usb_online: true, vbus_mv: 5000, ...battery },
      network: { wifi_enabled: true, ssid: 'office', rssi: -55, airplane_mode: 0, ...network },
      display: { wakefulness: 'Awake', brightness: 10, locked: false, xhs_foreground: false, ...display }, runtime: { xhs_bg_cpu_pct: cpu } } } }));
  };
  // The service sees what adb sees: alerts() keeps since when a phone is gone, selfHeal() acts.
  const round = async (ms = 5 * MIN, seen = null) => { now += ms; if (seen) telemetry(seen); if (device().health === 'disconnected') (w.state.disconnected ??= {})[REDMI] ??= now; else delete w.state.disconnected?.[REDMI]; await w.selfHeal(now); };
  const episodes = (tool) => w.brain().db.prepare('SELECT * FROM episodes WHERE tool_name=? ORDER BY id').all(tool);
  const log = (name) => { try { return fs.readFileSync(path.join(runtime, 'watcher', name), 'utf8'); } catch { return ''; } };
  // What the service's own pacer gives this phone, over the file the watcher writes.
  const takes = () => ['background', 'normal', 'campaign'].filter((priority) => !pacer.excludes(REDMI, 'profile.posts', now, { priority }));
  return { w, store, pacer, takes, sent, phone, commands, telemetry, round, file, device, episodes, log, now: clock, pass: (ms) => { now += ms; },
    run: (tool, args = { serial: SERIAL }, code = 'TEST_FAULT') => w.healer.execute(tool, args, { code }),
    playbooks: () => log('playbooks.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    drop: (away = 1000, back = 1000) => { store.setPresence(REDMI, false); now += away; store.setPresence(REDMI, true); now += back; } };
}
const LOOSE = { status: 'discharging', powered: false, usb_online: false, vbus_mv: 4000, input_settled_ma: 50 };
const touched = (f, pattern) => f.commands.filter((c) => pattern.test(c));

test('a charger is switched off for heat alone when it is loose, sagging or below half', () => {
  const of = (o) => chargeWanted({ level: 80, temp_c: 30, suspended: false, stays_awake: true, ...o });
  assert.equal(of({}), 'stop');
  for (const bad of [{ flapping: true }, { vbus_sag: true }]) {
    assert.equal(of(bad), null, JSON.stringify(bad));
    assert.equal(of({ ...bad, level: 100 }), null);
    assert.equal(of({ ...bad, temp_c: 42 }), 'stop', 'heat is worth it');
    assert.equal(of({ ...bad, suspended: true, level: 50 }), 'start');
  }
  for (const level of [0, 20, 49]) assert.notEqual(of({ level }), 'stop');
  assert.equal(of({ level: 20, temp_c: 43 }), 'stop');
  assert.equal(of({ stays_awake: false, level: 100 }), null, 'a phone with a PIN would lock');
});

test('the loose charger: the switch is on and no power arrives, so the charge playbook is not asked at all', async (t) => {
  const f = await world(t);
  for (let i = 0; i < 12; i++) await f.round(5 * MIN, { battery: { level_pct: 40 - i, ...LOOSE }, warnings: ['USB_VBUS_SAG', 'POWER_DISCHARGING_ON_USB'] });
  assert.deepEqual(touched(f, /power_supply|screen_off_timeout/), []);
  assert.equal(f.playbooks().length, 0, JSON.stringify(f.playbooks()));
  assert.equal(f.w.state.power[REDMI].state, 'POWER_DEGRADED');
  // At 42 C it is asked, and may switch charging off.
  Object.assign(f.phone, { level: 28, temp: 430 });
  await f.round(5 * MIN, { battery: { level_pct: 28, ...LOOSE, temp_c: 43 } });
  assert.equal(f.phone.suspended, 1);
  assert.equal(f.store.modes.get(REDMI).mode, 'off');
  // Cooled down and still without power: only the rest ends, without a command to the phone.
  f.commands.length = 0;
  await f.round(20 * MIN, { battery: { level_pct: 27, ...LOOSE, temp_c: 30 } });
  assert.equal(f.store.modes.get(REDMI).mode, 'mixed');
  assert.deepEqual(touched(f, /power_supply/), []);
});

test('our own switch that is off is still put back on when the level asks for it', async (t) => {
  const f = await world(t);
  Object.assign(f.phone, { level: 45, suspended: 1 });
  await f.round(5 * MIN, { battery: { level_pct: 45, status: 'discharging', powered: false, charge_switch_suspended: true } });
  assert.equal(f.phone.suspended, 0);
  // A switch the telemetry could not read: the playbook reads it itself. It is on, so nothing is left behind.
  f.pass(HOUR);
  const before = f.episodes('phone.thermal_charge_guard').length;
  await f.round(0, { battery: { level_pct: 45, status: 'discharging', powered: false, charge_switch_suspended: null } });
  assert.equal(f.playbooks().at(-1).status, 'noop');
  assert.equal(f.episodes('phone.thermal_charge_guard').length, before);
});

test('a look that changed nothing is no episode, no journal line and no healing', async (t) => {
  const f = await world(t);
  for (let i = 0; i < 30; i++) {
    const r = await f.run('phone.thermal_charge_guard');
    assert.deepEqual([r.ok, r.noop, r.status, r.episode_id, r.charge, r.work], [true, true, 'noop', null, null, null]);
  }
  assert.equal((await f.w.playbook('phone.thermal_charge_guard', { serial: SERIAL }, { code: 'BATTERY_CHARGE_RANGE' })).status, 'noop');
  assert.equal(f.episodes('phone.thermal_charge_guard').length, 0, 'and it uses up none of the day\'s runs');
  assert.doesNotMatch(f.log('journal.md') + f.log('watcher.md'), /thermal_charge_guard/);
  f.phone.level = 75;
  assert.equal((await f.run('phone.thermal_charge_guard')).status, 'pending');
  f.pass(16 * MIN);
  await f.w.verifyPlaybooks(f.now());
  assert.equal(f.w.healScorecard(f.now()).healed_count, 1);
  // Hot, but the rest could not be set: that is a failure and not a look without a result.
  Object.assign(f.phone, { temp: 430, suspended: 1 });
  f.w.guard.restAtLeast = async () => ({ ok: false, code: 'SERVICE_UNREACHABLE' });
  assert.equal((await f.run('phone.thermal_charge_guard')).ok, false);
});

test('asking collectors to wait a second time only moves the end, and counts once', async (t) => {
  const f = await world(t);
  for (const id of [REDMI, SPARE]) f.store.modes.set(id, { mode: 'off' });
  const ask = (reason = 'NO_READY_DEVICE') => f.run('fleet.apply_collector_backpressure', { platform: 'xiaohongshu', pause_min: 30, reason });
  const held = () => f.file('backpressure').platforms.xiaohongshu;
  assert.equal((await ask()).status, 'pending');
  const first = held();
  for (let i = 0; i < 3; i++) {
    f.pass(20 * MIN);
    const r = await ask();
    assert.deepEqual([r.ok, r.noop, r.refreshed, r.status, r.expires_at], [true, true, true, 'noop', f.now() + 30 * MIN]);
    assert.deepEqual([held().since, held().expires_at], [first.since, f.now() + 30 * MIN]);
  }
  await f.w.verifyPlaybooks(f.now());
  assert.equal(f.episodes('fleet.apply_collector_backpressure').length, 1);
  assert.equal(f.w.healScorecard(f.now()).healed_count, 1);
  assert.equal((await ask('OTHER_REASON')).status, 'pending', 'another reason is another case');
  f.pass(31 * MIN);
  assert.equal((await ask('OTHER_REASON')).noop, undefined, 'and so is one that had ended');
});

test('Wi-Fi that has been off for ten minutes is switched on, on that phone alone, and must reach a network', async (t) => {
  const f = await world(t);
  const off = { network: { wifi_enabled: false, ssid: null, rssi: null } };
  Object.assign(f.phone, { wifi: false, ssid: null, rssi: -127 });
  await f.round(5 * MIN, off);
  await f.round(5 * MIN, off);
  assert.deepEqual(touched(f, /wifi/), [], 'not after five minutes');
  assert.equal((await f.run('phone.wifi_enable_single')).code, 'WIFI_OFF_TOO_SHORT');
  await f.round(5 * MIN, off);
  assert.deepEqual(touched(f, /svc wifi/), [`${SERIAL} shell su -c 'svc wifi enable'`]);
  f.pass(3 * MIN);
  await f.w.verifyPlaybooks(f.now());
  const [e] = f.episodes('phone.wifi_enable_single');
  assert.deepEqual([e.verify_status, JSON.parse(e.verify_detail_json).first_check], ['pending', 'unknown'], 'on, but in no network yet');
  f.phone.rssi = -91;
  f.pass(13 * MIN);
  await f.w.verifyPlaybooks(f.now());
  assert.equal(f.episodes('phone.wifi_enable_single')[0].verify_status, 'still_failing', 'too weak to work with');
  f.phone.rssi = -60;
  const run = async () => { const r = await f.run('phone.wifi_enable_single', { serial: SERIAL }, 'WIFI_OFF_AGAIN'); f.pass(16 * MIN); return [r.status, (await f.w.healer.verifyDue()).map((v) => v.status)]; };
  f.telemetry(off);
  assert.deepEqual(await run(), ['pending', ['healed']]);
  f.telemetry(off);
  assert.equal((await f.run('phone.wifi_enable_single')).code, 'RATE_LIMIT', 'twice a day');
});

test('Wi-Fi is left alone in airplane mode, while an item runs, and on a phone that is gone', async (t) => {
  const f = await world(t);
  const off = (airplane_mode) => ({ network: { wifi_enabled: false, airplane_mode } });
  for (let i = 0; i < 4; i++) await f.round(5 * MIN, off(1));
  assert.equal((await f.run('phone.wifi_enable_single')).code, 'WIFI_NOT_OFF');
  const lease = f.store.externalLease(REDMI, 'work');
  for (let i = 0; i < 4; i++) { f.store.heartbeat(lease); await f.round(20000, null); }
  for (let i = 0; i < 4; i++) { await f.round(5 * MIN, off(0)); f.store.db.prepare('UPDATE leases SET expires=?').run(f.now() + 10 * MIN); }
  assert.deepEqual(f.commands, []);
  f.store.releaseExternal(lease);
  f.phone.airplane = 1;
  await f.round(5 * MIN, off(0));
  assert.deepEqual(f.commands, [`${SERIAL} shell ${SHELL.airplaneRead}`], 'a person has set airplane mode since the telemetry');
  assert.equal(f.playbooks().at(-1).status, 'noop');
  f.store.setPresence(REDMI, false);
  assert.equal((await f.run('phone.wifi_enable_single')).code, 'PHONE_DISCONNECTED');
});

const braked = (f, until = f.now() + 10 * HOUR) => f.store.db.prepare('UPDATE device_pacing SET brake_until=? WHERE device_id=?').run(until, REDMI);
const EMPTYING = { battery: { level_pct: 40, ...LOOSE }, display: { brightness: 120 }, cpu: 12 };

// consumer.js keeps XHS and its observer warm between two reads. Ended there, every next read is a cold start.
test('a phone in service keeps its App and its screen between two items, however it empties', async (t) => {
  const f = await world(t);
  f.phone.cpu = 12;
  for (let i = 0; i < 8; i++) await f.round(5 * MIN, { ...EMPTYING, battery: { level_pct: 40 - 3 * i, ...LOOSE } });
  assert.equal(f.w.state.power[REDMI].state, 'LOW_BATTERY_SHED');
  assert.deepEqual([f.commands, f.phone.cpu, f.phone.brightness], [[], 12, 120], 'nothing reached the phone');
  assert.equal(f.playbooks().filter((p) => p.tool === 'phone.idle_power_save').length, 0);
  const r = await f.run('phone.idle_power_save');
  assert.deepEqual([r.status, r.code, f.commands], ['refused', 'PHONE_ACTIVE', []]);
});

test('resting is a brake, a fault, isolation, a mode, a dark screen, a parked battery or the hours of sleep; a gap between items is not', async (t) => {
  const f = await world(t);
  const { ctx } = f.w.healer;
  const rests = (seen = { display: { wakefulness: 'Awake' } }) => isRestingOrParked(ctx, f.w.db.prepare('SELECT * FROM devices WHERE id=?').get(REDMI), seen);
  assert.equal(rests(), false);
  assert.equal(rests(null), false, 'without telemetry it counts as working');
  assert.equal(rests({ display: { wakefulness: 'Asleep' } }), true);
  const set = (sql, table = 'devices', key = 'id') => f.store.db.prepare(`UPDATE ${table} SET ${sql} WHERE ${key}=?`).run(REDMI);
  for (const [out, back, ...where] of [["health='unavailable'", "health='ready'"], ['quarantined=1', 'quarantined=0'], ["faults='{\"xiaohongshu\":\"LOGIN_REQUIRED\"}'", "faults='{}'"],
    [`brake_until=${f.now() + HOUR}`, 'brake_until=0', 'device_pacing', 'device_id']]) {
    set(out, ...where);
    assert.equal(rests(), true, out);
    set(back, ...where);
    assert.equal(rests(), false, back);
  }
  f.store.modes.set(REDMI, { mode: 'off', hours: 1 });
  assert.equal(rests(), true);
  f.pass(HOUR + MIN);
  assert.equal(rests(), false, 'its hour of rest is over');
  for (const [state, expected] of [['LOW_BATTERY_SHED', false], ['POWER_DEGRADED', false], ['USB_FLAPPING', false], ['CRITICAL_BATTERY_PARK', true]]) {
    f.w.state.power = { [REDMI]: { state } };
    assert.equal(rests(), expected, state);
  }
  f.w.state.power = {};
  f.w.guard.asleep = (id) => id === REDMI;
  assert.equal(rests(), true);
});

test('an emptying phone that is braked, dark or parked is dimmed, and its busy XHS out of sight is ended', async (t) => {
  for (const [why, seen, rest] of [['braked', EMPTYING, braked], ['dark', { ...EMPTYING, display: { brightness: 120, wakefulness: 'Asleep' } }], ['parked', { ...EMPTYING, battery: { level_pct: 14, ...LOOSE } }]]) {
    const f = await world(t);
    f.phone.cpu = 12;
    rest?.(f);
    await f.round(5 * MIN, seen);
    assert.deepEqual([f.phone.brightness, f.phone.cpu], [10, null], why);
    assert.deepEqual(f.commands.filter((c) => /put|force-stop/.test(c)), [`${SERIAL} shell su -c 'settings put system screen_brightness 10'`, `${SERIAL} shell am force-stop ${XHS}`], why);
  }
});

test('a phone at rest is dimmed and its XHS ended once, and that is checked', async (t) => {
  const f = await world(t);
  const seen = EMPTYING;
  f.phone.cpu = 12;
  braked(f);
  await f.round(5 * MIN, seen);
  assert.deepEqual([f.phone.brightness, f.phone.cpu], [10, null]);
  const r = f.playbooks().find((p) => p.tool === 'phone.idle_power_save');
  assert.deepEqual([r.status, r.brightness_was, r.app_stopped, r.app_cpu_pct], ['pending', 120, true, 12.2]);
  assert.deepEqual(touched(f, /screen_off_timeout|input_suspend'$|kill/), [], 'neither the timeout nor the charge switch');
  assert.equal(f.device().owner, null, 'its lease is given back');
  f.pass(3 * MIN); await f.w.verifyPlaybooks(f.now());
  f.pass(13 * MIN); await f.w.verifyPlaybooks(f.now());
  assert.deepEqual(f.episodes('phone.idle_power_save').map((e) => e.verify_status), ['healed']);
  // Dimmed already and nothing to end: a look without a trace.
  f.telemetry(seen);
  assert.equal((await f.run('phone.idle_power_save')).status, 'noop');
  // Asked again no sooner than after half an hour, whatever the telemetry says.
  const asked = () => f.playbooks().filter((p) => p.tool === 'phone.idle_power_save').length;
  const before = asked();
  await f.round(MIN, seen);
  assert.equal(asked(), before);
  await f.round(20 * MIN, seen);
  assert.equal(asked(), before + 1);
});

test('power is saved on no phone that works, charges, or shows XHS', async (t) => {
  const f = await world(t);
  const seen = EMPTYING;
  f.telemetry(seen);
  braked(f);
  const lease = f.store.externalLease(REDMI, 'work');
  assert.equal((await f.run('phone.idle_power_save')).code, 'DEVICE_BUSY');
  await f.round(1000);
  assert.deepEqual(f.commands, []);
  f.store.releaseExternal(lease);
  Object.assign(f.phone, { front: XHS, cpu: 40 });
  const r = await f.run('phone.idle_power_save');
  assert.deepEqual([r.ok, r.app_stopped, f.phone.cpu, f.phone.brightness], [true, false, 40, 10], 'an App in front is left running');
  f.telemetry({ display: { brightness: 120 }, cpu: 12 });
  assert.equal((await f.run('phone.idle_power_save')).code, 'PHONE_HAS_POWER');
  // An App that went on working in spite of it is no success; one that a new item started again is.
  f.telemetry(seen);
  Object.assign(f.phone, { front: 'com.miui.home', brightness: 90, cpu: 12 });
  assert.equal((await f.run('phone.idle_power_save', { serial: SERIAL }, 'POWER_DISCHARGING')).app_stopped, true);
  f.phone.cpu = 30;
  f.pass(16 * MIN);
  assert.deepEqual((await f.w.healer.verifyDue()).filter((v) => v.code === 'POWER_DISCHARGING').map((v) => v.status), ['still_failing']);
});

// As execFile throws it: the code is a number, the message only repeats the command, and the cause is somewhere in stderr.
const refusal = (code, stderr) => Object.assign(new Error(`Command failed: adb -s ${SERIAL} shell ...\n${stderr}`), { code, stderr });
const NO_WRITE_SETTINGS = refusal(255, "\nException occurred while executing 'put':\njava.lang.SecurityException: com.android.shell was not granted android.permission.WRITE_SETTINGS\n\tat android.os.Parcel.readException(Parcel.java)\n");
const DIM_ERROR = '255: java.lang.SecurityException: com.android.shell was not granted android.permission.WRITE_SETTINGS';
const PHONE_GONE = refusal(1, `adb: device '${SERIAL}' not found\n`);
const STOP_ERROR = `1: adb: device '${SERIAL}' not found`;
const held = (f, result) => PLAYBOOKS['phone.idle_power_save'].verify({ serial: SERIAL }, f.w.healer.ctx, { result });

// The Redmi (Android 11) and the OPPO (Android 12) did this while the command ran without root.
test('a phone that refuses the brightness is judged by the busy XHS that was ended, and the tool stays open to it', async (t) => {
  const f = await world(t);
  Object.assign(f.phone, { cpu: 12, refuses: { [SHELL.dimBrightness]: NO_WRITE_SETTINGS } });
  braked(f);
  await f.round(5 * MIN, EMPTYING);
  assert.deepEqual(touched(f, /screen_brightness 10|force-stop/), [`${SERIAL} shell ${SHELL.dimBrightness}`, `${SERIAL} shell ${SHELL.appStop}`]);
  assert.deepEqual([f.phone.brightness, f.phone.cpu], [120, null]);
  const r = f.playbooks().find((p) => p.tool === 'phone.idle_power_save');
  assert.deepEqual([r.ok, r.status, r.dimmed, r.dim_error, r.app_stopped, r.stop_error, r.brightness_was, r.app_cpu_pct], [true, 'pending', false, DIM_ERROR, true, undefined, 120, 12.2]);
  assert.equal(await held(f, r), true, 'the XHS is quiet, and dim_error says the rest');
  f.phone.cpu = 30;
  assert.equal(await held(f, r), false, 'one that works unseen again is no success');
  // The same again later that day: two failures would have closed the tool, with the next XHS at work.
  for (let i = 0; i < 2; i++) {
    f.phone.cpu = null;
    f.pass(3 * MIN); await f.w.verifyPlaybooks(f.now());
    f.pass(13 * MIN); await f.w.verifyPlaybooks(f.now());
    f.phone.cpu = 12;
    await f.round(30 * MIN, EMPTYING);
    assert.equal(f.phone.cpu, null, 'ended each time');
  }
  const [first, second, third] = f.episodes('phone.idle_power_save');
  assert.deepEqual([first, second, third].map((e) => e.verify_status), ['healed', 'healed', 'pending']);
  assert.equal(JSON.parse(first.verify_detail_json).result.dim_error, DIM_ERROR, 'and it is on record that the screen stayed bright');
});

test('the brightness counts on a phone that is always awake, and not on one that wakes by itself or for work', async (t) => {
  const f = await world(t);
  f.phone.cpu = 12;
  braked(f);
  f.telemetry(EMPTYING);
  const r = await f.run('phone.idle_power_save');
  assert.deepEqual([r.dimmed, r.app_stopped, f.phone.brightness, f.phone.cpu], [true, true, 10, null]);
  f.phone.brightness = 342;   // what the Redmi itself had set eight hours later (2026-12-25)
  const now = async (stays_awake, wakefulness = 'Awake') => { f.telemetry({ ...EMPTYING, stays_awake, display: { brightness: 342, wakefulness } }); return held(f, r); };
  assert.equal(await now(true), false, 'it never goes dark: the dimming did not hold');
  assert.deepEqual([await now(false), await now(false, 'Asleep')], [true, true], 'it woke, and may be dark again');
  const lease = f.store.externalLease(REDMI, 'work');
  assert.equal(await now(true), true, 'it works');
  f.store.releaseExternal(lease);
  f.phone.cpu = 30;
  assert.equal(await now(false), false, 'its XHS has to be quiet all the same');
  // Without telemetry nothing excuses it.
  f.phone.cpu = null;
  fs.rmSync(path.join(f.w.dir, 'device-telemetry.json'));
  assert.equal(await held(f, r), false);
});

test('an XHS that cannot be ended leaves the screen dimmed all the same, and is not called healed while it works on', async (t) => {
  const f = await world(t);
  Object.assign(f.phone, { cpu: 12, refuses: { [SHELL.appStop]: PHONE_GONE } });
  braked(f);
  f.telemetry(EMPTYING);
  const r = await f.run('phone.idle_power_save');
  assert.deepEqual([r.ok, r.status, r.dimmed, r.dim_error, r.app_stopped, r.stop_error, f.phone.brightness], [true, 'pending', true, undefined, false, STOP_ERROR, 10]);
  f.pass(3 * MIN);
  assert.deepEqual((await f.w.healer.verifyDue()).map((v) => v.status), ['still_failing'], 'dark, but the XHS works on');
  const lease = f.store.externalLease(REDMI, 'work');
  assert.equal(await held(f, r), true, 'work that came in since may use it');
  f.store.releaseExternal(lease);
  assert.equal(await held(f, r), false);
  f.phone.cpu = 1;
  assert.equal(await held(f, r), true, 'it became quiet by itself');
});

test('power saving of which no step worked is a failure at once, with both reasons', async (t) => {
  const f = await world(t);
  Object.assign(f.phone, { cpu: 12, refuses: { [SHELL.dimBrightness]: NO_WRITE_SETTINGS, [SHELL.appStop]: PHONE_GONE } });
  braked(f);
  f.telemetry(EMPTYING);
  const { episode_id, ...r } = await f.run('phone.idle_power_save');
  assert.deepEqual(r, { ok: false, code: 'IDLE_POWER_SAVE_FAILED', status: 'failed', dim_error: DIM_ERROR, stop_error: STOP_ERROR, brightness_was: 120, app_stopped: false, app_cpu_pct: 12.2, tool: 'phone.idle_power_save', device_id: REDMI });
  assert.deepEqual([f.phone.brightness, f.phone.cpu, f.device().owner], [120, 12, null], 'and its lease is given back');
  // The brightness alone, with no XHS to end, is all there was to do.
  f.phone.cpu = 0;
  const alone = await f.run('phone.idle_power_save', { serial: SERIAL }, 'POWER_DISCHARGING');
  assert.deepEqual([alone.ok, alone.code, alone.dim_error, 'stop_error' in alone, touched(f, /force-stop/).length], [false, 'IDLE_POWER_SAVE_FAILED', DIM_ERROR, false, 1]);
  assert.deepEqual(f.episodes('phone.idle_power_save').map((e) => [e.verify_status, JSON.parse(e.verify_detail_json).reason]), [['still_failing', 'tool_failed'], ['still_failing', 'tool_failed']]);
});

test('a USB link that drops three times in half an hour is marked: its port and charge switch are left alone', async (t) => {
  const f = await world(t);
  f.w.healer.ctx.env = { UHUBCTL_MAP_FILE: path.join(os.tmpdir(), 'none.json') };
  f.drop(); f.drop();
  await f.round(MIN, {});
  assert.equal(f.file('power-state'), null, 'twice is nothing yet');
  f.drop();
  await f.round(MIN, {});
  const mark = f.file('power-state').flapping[REDMI];
  assert.deepEqual([mark.state, mark.serial, mark.expires_at - f.now()], ['USB_FLAPPING', SERIAL, 30 * MIN]);
  assert.deepEqual([f.w.state.power[REDMI].drops_30m, f.w.state.power[REDMI].disconnects_24h], [3, 3]);
  Object.assign(f.phone, { level: 90 });
  assert.equal((await f.run('phone.thermal_charge_guard')).status, 'noop', 'not switched off at 90 %');
  // Renewed while it goes on, without a second episode.
  for (let i = 0; i < 4; i++) { f.drop(); await f.round(9 * MIN, {}); }
  assert.equal(f.file('power-state').flapping[REDMI].since, mark.since);
  await f.w.verifyPlaybooks(f.now());
  assert.deepEqual(f.episodes('phone.degrade_flapping_usb').map((e) => e.verify_status), ['healed']);
  // Gone for good now: reconnect is tried, the port stays as it is.
  f.store.setPresence(REDMI, false);
  await f.round(MIN); await f.round(5 * MIN);
  assert.deepEqual(touched(f, /reconnect/), [`${SERIAL} reconnect`]);
  assert.equal(f.playbooks().filter((p) => p.tool === 'phone.usb_port_power_cycle').length, 0);
  assert.equal((await f.run('phone.usb_port_power_cycle')).status, 'refused');
  f.store.setPresence(REDMI, true);
  await f.round(31 * MIN, {}); await f.round(31 * MIN, {});
  assert.deepEqual([f.w.state.power[REDMI].state, (await f.run('phone.degrade_flapping_usb')).code], ['NORMAL', 'USB_NOT_FLAPPING']);
  assert.equal((await f.run('phone.thermal_charge_guard')).charge, 'stop', 'a steady charger is switched off at 90 % again');
});

test('without a port map or uhubctl nobody asks for the USB port, round after round', async (t) => {
  const f = await world(t);
  f.store.setPresence(REDMI, false);
  for (let i = 0; i < 8; i++) await f.round();
  f.w.healer.ctx.env = { UHUBCTL_MAP_FILE: 'map.json' };
  f.w.healer.ctx.findUhubctl = () => null;
  for (let i = 0; i < 4; i++) await f.round();
  assert.equal(f.playbooks().filter((p) => p.tool === 'phone.usb_port_power_cycle').length, 0);
  assert.ok(f.playbooks().some((p) => p.tool === 'phone.adb_reconnect_single'));
});

test('a standby covers a phone that stays gone or runs empty, slowly in both directions, and its follows stay', async (t) => {
  const f = await world(t);
  const cover = () => Object.entries(f.file('standby')?.promoted || {}).map(([id, e]) => [id, e.for_device_id, e.reason]);
  f.store.setPresence(REDMI, false);
  await f.round(5 * MIN); await f.round(4 * MIN);
  assert.deepEqual(cover(), []);
  await f.round(MIN);
  assert.deepEqual(cover(), [[SPARE, REDMI, 'PHONE_DISCONNECTED']]);
  f.store.setPresence(REDMI, true);
  for (const wait of [MIN, 15 * MIN, 13 * MIN]) { await f.round(wait, {}); assert.equal(cover().length, 1); }
  await f.round(MIN, {});
  assert.deepEqual(cover(), []);
  // 25 % and emptying. On and off a bad charger it says "charging" now and then: the phone works in those minutes, and
  // its standby stays all the time.
  const low = { battery: { level_pct: 24, ...LOOSE } };
  await f.round(5 * MIN, low);
  assert.deepEqual(cover(), [[SPARE, REDMI, 'PHONE_LOW_BATTERY']]);
  assert.equal(f.file('power-state').battery[REDMI].state, 'LOW_BATTERY_SHED');
  for (let i = 0; i < 4; i++) {
    await f.round(10 * MIN, { battery: { level_pct: 24 } });
    assert.deepEqual([f.file('power-state').battery, f.takes().length, cover().length], [{}, 3, 1]);
    await f.round(5 * MIN, low);
    assert.deepEqual([f.takes(), cover().length], [['campaign'], 1]);
  }
  await f.round(29 * MIN, { battery: { level_pct: 40 } });
  assert.deepEqual([f.takes().length, cover().length], [3, 1]);
  await f.round(MIN, { battery: { level_pct: 41 } });
  assert.deepEqual(cover(), []);
  assert.equal(f.playbooks().filter((p) => /reroute/.test(p.tool)).length, 0);
  assert.equal(f.episodes('fleet.promote_hot_standby').length, 2, 'one for each time, none in between');
});

test('at 25 % the phone keeps campaign work only, at 15 % none, and above the marks or on a charger it works again at once', async (t) => {
  const f = await world(t);
  const at = async (level_pct, power = LOOSE) => { await f.round(5 * MIN, { battery: { level_pct, ...power } }); return f.takes(); };
  const ALL = ['background', 'normal', 'campaign'];
  const parked = () => f.pacer.state(REDMI).reason === 'CRITICAL_BATTERY_PARK';
  const entry = () => f.file('power-state')?.battery[REDMI]?.state;
  assert.deepEqual([await at(26), entry()], [ALL, undefined], 'its bad charger alone holds nothing back');
  assert.deepEqual([await at(25), entry(), parked()], [['campaign'], 'LOW_BATTERY_SHED', false]);
  assert.deepEqual([await at(34), await at(35), entry()], [['campaign'], ALL, undefined], 'until 35 %');
  assert.deepEqual([await at(15), entry(), parked()], [[], 'CRITICAL_BATTERY_PARK', true]);
  assert.deepEqual([await at(24), parked()], [[], true]);
  assert.deepEqual([await at(25), parked()], [['campaign'], false], 'parked until 25 %, then low until 35 %');
  assert.deepEqual([await at(12), parked()], [[], true]);
  assert.deepEqual([await at(12, {}), entry(), parked()], [ALL, undefined, false], 'it charges');
});

test('a person is told once of a parked phone: not at each flicker of its loose charger, and by no second message', async (t) => {
  const f = await world(t);
  const empty = (level_pct = 14) => ({ battery: { level_pct, ...LOOSE }, warnings: ['BATTERY_LOW', 'USB_VBUS_SAG'] });
  const round = async (seen) => { await f.round(5 * MIN, seen); await f.w.batteryAlerts(f.now()); };
  await round({ battery: { level_pct: 20, ...LOOSE } });
  assert.deepEqual(f.sent, [], 'a low battery alone calls nobody');
  await round(empty());
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /^Crawler watcher alert \(person needed\)[\s\S]*Redmi \(android:7e9c701e\): 14%[\s\S]*CRITICAL_BATTERY_PARK[\s\S]*gives no power[\s\S]*Please: charge it/);
  assert.doesNotMatch(f.sent[0], /[\u3131-\uD79D\u4e00-\u9fff]/, 'team messages are in English');
  for (let i = 0; i < 8; i++) { await round({ battery: { level_pct: 14 }, warnings: ['BATTERY_LOW'] }); await round(empty(16 - (i % 3))); }
  assert.equal(f.sent.length, 1);
  assert.equal(f.episodes('person').length, 1);
  // Back at 25 % the case is over, and the next one is told again.
  await round({ battery: { level_pct: 30 } });
  assert.deepEqual(f.w.state.powerAlerted, {});
  await round(empty(15));
  assert.equal(f.sent.length, 2);
  // Half an hour on the charger ends it as well, whatever the level.
  for (let i = 0; i < 7; i++) await round({ battery: { level_pct: 20 } });
  assert.deepEqual(f.w.state.powerAlerted, {});
});

test('overnight the message is held once, and goes out in the morning only for a phone that is still empty', async (t) => {
  const empty = { battery: { level_pct: 14, ...LOOSE } };
  const held = (f) => JSON.parse(f.log('overnight-held.json')).items.map((i) => [i.key, i.tier, i.count]);
  const night = async () => { const f = await world(t); f.w.settings.FEISHU_QUIET_HOURS = '11:00-13:00'; for (let i = 0; i < 6; i++) await f.round(5 * MIN, empty); return f; }; // it is noon there
  const f = await night();
  assert.deepEqual([f.sent, held(f)], [[], [['critical_battery:' + REDMI, 'action', 1]]]);
  assert.deepEqual(f.takes(), [], 'parked all the same');
  for (let i = 0; i < 9; i++) await f.round(5 * MIN, empty);
  assert.equal(f.sent.length, 1, 'once the quiet hours are over');
  const g = await night();
  await g.round(5 * MIN, { battery: { level_pct: 60 } });
  for (let i = 0; i < 9; i++) await g.round(5 * MIN, { battery: { level_pct: 60 } });
  assert.deepEqual(g.sent, []);
});

test('a message that could not be sent is tried again at the next round', async (t) => {
  const f = await world(t);
  f.w.settings.FEISHU_CHAT_ID = '';
  const empty = { battery: { level_pct: 14, ...LOOSE } };
  await f.round(5 * MIN, empty); await f.round(5 * MIN, empty);
  assert.deepEqual([f.sent, f.w.state.powerAlerted], [[], {}]);
  f.w.settings.FEISHU_CHAT_ID = 'c';
  await f.round(5 * MIN, empty); await f.round(5 * MIN, empty);
  assert.equal(f.sent.length, 1);
});

test('collectors wait for a platform whose phones are all parked, and a parked or low standby is passed over', async (t) => {
  const f = await world(t);
  const mark = (battery) => fs.writeFileSync(path.join(path.dirname(f.store.db.name), 'brain', 'power-state.json'), JSON.stringify({ battery: Object.fromEntries(Object.entries(battery).map(([id, state]) => [id, { state, expires_at: f.now() + HOUR }])) }));
  fs.mkdirSync(path.join(path.dirname(f.store.db.name), 'brain'), { recursive: true });
  const promote = () => f.run('fleet.promote_hot_standby', { standby_id: SPARE, for_device_id: REDMI, reason: 'TEST_COVER' });
  const wait = () => f.run('fleet.apply_collector_backpressure', { platform: 'xiaohongshu', pause_min: 30, reason: 'NO_READY_DEVICE' });
  mark({ [REDMI]: 'CRITICAL_BATTERY_PARK', [SPARE]: 'LOW_BATTERY_SHED' });
  assert.deepEqual([(await promote()).code, (await wait()).code], ['STANDBY_NOT_READY', 'PLATFORM_HAS_READY_DEVICE']);
  mark({ [REDMI]: 'CRITICAL_BATTERY_PARK', [SPARE]: 'CRITICAL_BATTERY_PARK' });
  assert.deepEqual([(await promote()).code, (await wait()).ok], ['STANDBY_NOT_READY', true]);
  mark({ [REDMI]: 'CRITICAL_BATTERY_PARK' });
  assert.equal((await promote()).ok, true);
});

test('the new commands are allowed word for word, for one phone', () => {
  for (const name of ['wifiEnable', 'wifiRead', 'airplaneRead', 'dimBrightness', 'brightnessRead', 'xhsProcessRead', 'topWindowRead']) {
    assert.deepEqual(assertAdb(SERIAL, ['shell', SHELL[name]]), ['-s', SERIAL, 'shell', SHELL[name]]);
    assert.throws(() => assertAdb('', ['shell', SHELL[name]]), { code: 'RED_LINE_ADB_SERIAL' });
  }
  // These two as root only; red_lines.js says why.
  assert.deepEqual([SHELL.wifiEnable, SHELL.dimBrightness], ["su -c 'svc wifi enable'", "su -c 'settings put system screen_brightness 10'"]);
  for (const line of ['svc wifi enable', 'settings put system screen_brightness 10', "su -c 'svc wifi disable'", "su -c 'settings put system screen_brightness 255'", 'svc wifi disable', 'settings put system screen_brightness 255', 'settings put system screen_off_timeout 1000', 'settings put global airplane_mode_on 1', 'dumpsys wifi; reboot', 'svc power shutdown'])
    assert.throws(() => assertAdb(SERIAL, ['shell', line]), { code: 'RED_LINE_ADB_COMMAND' }, line);
});
