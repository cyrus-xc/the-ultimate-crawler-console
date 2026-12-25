'use strict';
// The bounded self-healing playbooks, against a real queue database and service API with fake phones.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { DeviceModes } = require('../service/device_modes');
const { Pacer, loadProfile } = require('../service/pacer');
const { WebActivity } = require('../service/web_activity');
const { createServer } = require('../service/server');
const { Watcher, explainAlert } = require('../tools/watcher/watcher');
const { Guard } = require('../tools/watcher/guard');
const { createHealer } = require('../tools/watcher/self_heal');
const { PLAYBOOKS } = require('../tools/brain/playbooks');
const redLines = require('../tools/brain/red_lines');

const MIN = 60000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 10, 27, 4);
const OPPO = 'android:c7dee0b3';
const REDMI = 'android:7e9c701e';
const SPARE = 'android:spare';
const WEB = 'web:xhs:default';
const DOUYIN = 'web:douyin:default';
const EXIT = { ip: '203.0.113.7', asn: 'AS64500' };
const CREATOR = (n) => String(n).padStart(24, 'a');

async function world(t, { answer = 'x' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'playbooks-'));
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(runtime);
  let now = START;
  const clock = () => now;
  const store = new Store(path.join(runtime, 'queue.db'), { now: clock });
  store.modes = new DeviceModes(store);
  const xhs = [{ platform: 'xiaohongshu', operation: 'profile.posts' }];
  for (const id of [OPPO, REDMI, SPARE]) store.register({ id, kind: 'android', serial: id.split(':')[1], capabilities: xhs });
  store.register({ id: DOUYIN, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'post.detail' }] });
  const profile = loadProfile('human_v1');
  profile.android.devices[SPARE] = {};
  profile.android.sleep[SPARE] = ['03:00', '08:00'];
  const pacer = new Pacer(store, profile, { now: clock });
  for (const id of [OPPO, REDMI, SPARE]) pacer.row(id, now);
  const closed = [];
  const token = 'fixture-playbook-credential-0000000';
  const adapter = { activity: async () => ({}), close: async () => { closed.push(DOUYIN); } };
  const server = createServer({ store, token, pacer, scheduler: { worker: { adapters: new Map([[DOUYIN, adapter]]) } } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const phones = Object.fromEntries(['c7dee0b3', '7e9c701e', 'spare'].map((serial) => [serial, {
    observers: [], forwards: [], app: true, proxy: true, startWorks: true, exit: EXIT, rtt: 0.4, battery: { level: 60, temp: 300, suspended: 0 }, state: 'device',
  }]));
  const commands = [];
  const adb = async (args) => {
    const [flag, serial, verb, ...rest] = args;
    assert.equal(flag, '-s');
    const phone = phones[serial];
    const line = rest.join(' ');
    commands.push(`${serial} ${verb} ${line}`.trim());
    const { SHELL } = redLines;
    if (verb === 'reconnect') { phone.state = phone.after || phone.state; return ''; }
    if (verb === 'get-state') return phone.state + '\n';
    if (verb === 'forward' && line === '--list') return Object.entries(phones).flatMap(([s, p]) => p.forwards.map(([l, r]) => `${s} ${l} ${r}`)).join('\n') + '\n';
    if (verb === 'forward') { phone.forwards = phone.forwards.filter(([l]) => l !== rest[1]); return ''; }
    if (line === SHELL.observerList) return phone.observers.map((pid) => `${pid} xhs-lab-frida-1`).join('\n');
    if (line === SHELL.observerStop) { if (!phone.observers.length) throw new Error('exit 1'); phone.observers = phone.unkillable ? phone.observers : []; return ''; }
    if (line === SHELL.appStop) { phone.app = false; return ''; }
    if (line === SHELL.appUid) return 'package:com.xingin.xhs uid:10024\n';
    if (line === SHELL.proxyStart) { assert.equal(phone.app, false, 'the app is stopped before the firewall rules change'); if (!phone.startWorks) return 'FAILED'; phone.proxy = true; return 'STARTED_OK uid=10024 pid=9\n'; }
    if (line === redLines.exitCommand('10024')) { if (!phone.exit) throw new Error('timeout'); return JSON.stringify({ ip: phone.exit.ip, org: `${phone.exit.asn} Example` }) + '\n' + phone.rtt; }
    if (line === SHELL.batteryRead) return [phone.battery.level, phone.battery.temp, phone.battery.suspended, phone.battery.status || (phone.battery.suspended ? 'Discharging' : 'Charging')].join('\n') + '\n';
    if (line === SHELL.screenTimeout) return `${phone.timeout ?? 2147483647}\n`;
    if (line === SHELL.chargeStop || line === SHELL.chargeStart) { if (!phone.stuck) phone.battery.suspended = line === SHELL.chargeStop ? 1 : 0; return ''; }
    throw new Error('unexpected ' + args.join(' '));
  };

  const sent = [];
  const calls = [];
  const w = new Watcher({
    runtime, now: clock, service: { url: base, token },
    env: { FEISHU_APP_ID: 'a', FEISHU_APP_SECRET: 's', FEISHU_CHAT_ID: 'c', FEISHU_QUIET_HOURS: 'off' },
    fetchImpl: async (url, options = {}) => {
      if (url.startsWith(base)) { calls.push([url.slice(base.length), JSON.parse(options.body)]); return fetch(url, options); }
      if (url.includes('/im/v1/messages')) sent.push(JSON.parse(JSON.parse(options.body).content).text);
      return { ok: true, json: async () => (url.includes('tenant_access_token') ? { tenant_access_token: 't' } : { code: 0, choices: [{ message: { content: answer } }] }) };
    },
  });
  w.guard = new Guard(w);
  w.proxyProbe = async (id) => (id === OPPO ? { configured: true, ok: phones.c7dee0b3.proxy, reason: phones.c7dee0b3.proxy ? null : 'SINGBOX_NOT_RUNNING' } : { configured: false, ok: true });
  const looks = [];
  const seams = {
    adb, sleep: async () => {}, standbys: () => [SPARE], proxySpec: (id) => (id === OPPO ? { serial: 'c7dee0b3', exit: EXIT } : null),
    inspect: async (fault) => { looks.push(fault); return { status: 'ok', screen_class: 'popup', subject: 'harmless_popup', visible_error: '', confidence: 0.9 }; },
    findUhubctl: () => '/usr/bin/uhubctl',
  };
  w.healer = createHealer(w, seams);
  t.after(async () => { w._brain?.close(); w.db.close(); await new Promise((resolve) => server.close(resolve)); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const episodes = (tool) => w.brain().db.prepare('SELECT * FROM episodes WHERE tool_name=? ORDER BY id').all(tool);
  return {
    w, store, pacer, phones, commands, sent, calls, closed, looks, runtime, seams,
    run: (tool, args, code = 'TEST_FAULT') => w.healer.execute(tool, args, { code }),
    now: clock, pass: (ms) => { now += ms; }, later: async (ms) => { now += ms; await w.cycle(); },
    episodes, statuses: (tool) => episodes(tool).map((e) => e.verify_status),
    file: (name) => { try { return JSON.parse(fs.readFileSync(path.join(runtime, 'brain', name + '.json'), 'utf8')); } catch { return null; } },
    brake: (id, until) => store.db.prepare("UPDATE device_pacing SET brake_until=?,last_brake_at=?,reason='XHS_NOTE_IDS_ALTERED' WHERE device_id=?").run(until, now, id),
    pacing: () => store.db.prepare('SELECT * FROM device_pacing ORDER BY device_id').all(),
    mode: (id) => store.modes.get(id),
  };
}

test('only the seventeen agreed playbooks exist (promote and demote are one pair)', () => {
  assert.deepEqual(Object.keys(PLAYBOOKS).sort(), [
    'device.dismiss_harmless_popup', 'device.recover_web_session', 'device.soft_rest',
    'fleet.apply_collector_backpressure', 'fleet.clear_backpressure', 'fleet.demote_hot_standby', 'fleet.promote_hot_standby', 'fleet.reroute_or_park_activities',
    'phone.adb_reconnect_single', 'phone.frida_recycle', 'phone.proxy_restart_and_verify', 'phone.thermal_charge_guard', 'phone.usb_port_power_cycle',
    'phone.wifi_enable_single', 'phone.idle_power_save', 'phone.degrade_flapping_usb',
    'vision.inspect_screen', 'web.clean_stale_session'].sort());
});

test('an OPPO proxy that dropped is restarted, its exit proven, and the episode ends as healed', async (t) => {
  const f = await world(t);
  f.phones.c7dee0b3.proxy = false;
  await f.later(0);
  assert.equal(f.episodes('phone.proxy_restart_and_verify').length, 0, 'one bad probe is not yet a drop');
  await f.later(16 * MIN);
  assert.deepEqual(f.statuses('phone.proxy_restart_and_verify'), ['pending']);
  const own = f.commands.filter((c) => /force-stop|start\.sh|curl/.test(c));
  assert.match(own.join('\n'), /^c7dee0b3 shell am force-stop[^\n]*\nc7dee0b3 shell su -c \/data\/adb\/xhs-proxy\/start\.sh\nc7dee0b3 shell su 10024 -c 'curl /);
  assert.deepEqual(f.calls.map(([r]) => r).filter((r) => r.includes('lease')), ['/v1/device-leases', '/v1/device-leases/release'], 'held while it works');
  await f.later(3 * MIN);
  assert.equal(JSON.parse(f.episodes('phone.proxy_restart_and_verify')[0].verify_detail_json).first_check, 'ok');
  await f.later(13 * MIN);
  assert.deepEqual(f.statuses('phone.proxy_restart_and_verify'), ['healed']);
  assert.equal(f.w.healScorecard(f.now()).healed_count, 1);
  assert.deepEqual(f.sent, []);
  assert.equal(f.mode(OPPO).mode, 'mixed');
});

test('a proxy whose exit is not the expected one keeps the phone closed, tells a person once, and opens when the exit is right', async (t) => {
  const f = await world(t);
  f.phones.c7dee0b3.proxy = false;
  f.phones.c7dee0b3.exit = { ip: '198.51.100.1', asn: 'AS64501' };
  await f.later(0); await f.later(16 * MIN);
  assert.deepEqual(f.statuses('phone.proxy_restart_and_verify'), ['still_failing']);
  assert.equal(f.w.state.alerts[OPPO], 'PROXY_FAIL_CLOSED:EXIT_ASN_MISMATCH');
  assert.equal(f.mode(OPPO).mode, 'off');
  for (let i = 0; i < 20; i++) await f.later(5 * MIN);
  assert.equal(f.sent.filter((m) => m.includes('PROXY_FAIL_CLOSED')).length, 1);
  assert.ok(!f.sent.join().includes('198.51.100.1'));
  assert.equal(f.mode(OPPO).mode, 'off');
  assert.equal(f.episodes('phone.proxy_restart_and_verify').length, 2, 'the breaker stops a third restart');
  f.phones.c7dee0b3.exit = EXIT;
  await f.later(16 * MIN);
  assert.equal(f.w.state.alerts[OPPO], undefined);
  await f.later(65 * MIN);
  assert.equal(f.mode(OPPO).mode, 'mixed');
  assert.match(explainAlert('PROXY_FAIL_CLOSED:EXIT_ASN_MISMATCH'), /exit could not be proven/);
});

test('without an expected exit in the config nothing is proven, and a slow or silent exit is not enough', async (t) => {
  const f = await world(t);
  const run = async () => (await f.run('phone.proxy_restart_and_verify', { serial: 'c7dee0b3' }, 'CASE_' + Math.random().toString(36).slice(2).toUpperCase())).code;
  f.phones.c7dee0b3.rtt = 9;
  assert.equal(await run(), 'EXIT_TOO_SLOW');
  f.phones.c7dee0b3.exit = null;
  assert.equal(await run(), 'EXIT_UNREACHABLE');
  f.w.healer.ctx.proxySpec = () => ({ serial: 'c7dee0b3' });
  assert.equal(await run(), 'EXIT_EXPECTATION_MISSING');
  assert.equal(await run(), 'RATE_LIMIT');
});

test('the expected exit is found where config/phone-proxies.json keeps it: exit_ip and asn beside host', async (t) => {
  const f = await world(t);
  const run = async (spec) => { f.w.healer.ctx.proxySpec = () => spec; return f.run('phone.proxy_restart_and_verify', { serial: 'c7dee0b3' }, 'CASE_' + Math.random().toString(36).slice(2).toUpperCase()); };
  const live = require('../config/phone-proxies.json')[OPPO];
  f.phones.c7dee0b3.exit = { ip: '198.51.100.7', asn: live.asn };
  assert.equal((await run(live)).ok, true, 'the OPPO entry as committed proves its exit');
  f.phones.c7dee0b3.exit = { ip: '198.51.100.7', asn: 'AS64501' };
  assert.equal((await run(live)).code, 'EXIT_ASN_MISMATCH');
  assert.equal((await run({ exit_ip: '198.51.100.8' })).code, 'EXIT_IP_MISMATCH', 'an address pinned alone is exact');
  const { expectedExit } = require('../tools/watcher/phone_proxy');
  assert.deepEqual(expectedExit({ exit: { ip: '1.2.3.4', asn: 'AS1', max_rtt_ms: 500 } }), { ip: '1.2.3.4', asn: 'AS1', max_rtt_ms: 500 });
  assert.equal(expectedExit({ asn: 17621 }).asn, 'AS17621');
  assert.equal(expectedExit({ exit_ip: 'typo', asn: 'AS1' }).ip, 'typo', 'a wrong entry is a mismatch, never a missing check');
});

test('a residential line may change its address within the pinned ASN, but never to the exit of another phone', async (t) => {
  const f = await world(t);
  const run = async (specs) => { f.w.healer.ctx.proxySpec = (id) => specs[id] || null; return f.run('phone.proxy_restart_and_verify', { serial: 'c7dee0b3' }, 'CASE_' + Math.random().toString(36).slice(2).toUpperCase()); };
  const pinned = { exit_ip: '198.51.100.8', asn: 'AS64501' };
  f.phones.c7dee0b3.exit = { ip: '198.51.100.7', asn: 'AS64501' };
  assert.equal((await run({ [OPPO]: pinned })).ok, true);
  assert.equal((await run({ [OPPO]: pinned, [REDMI]: { mode: 'direct_wifi', exit_ip: '198.51.100.7', asn: 'AS64501' } })).code, 'EXIT_SHARED', 'the office line of the same operator is a leak past the proxy');
  f.phones.c7dee0b3.exit = { ip: '198.51.100.8', asn: undefined };
  assert.equal((await run({ [OPPO]: pinned })).code, 'EXIT_ASN_MISMATCH', 'an answer without an ASN proves nothing');
});

test('a Redmi brake brings in the standby, moves its follows, and holds collectors only when nobody is ready', async (t) => {
  const f = await world(t);
  const activity = new WebActivity(f.store, new Map([OPPO, REDMI, SPARE].map((id) => [id, { activity: async () => ({}) }])), { pacer: f.pacer, plan: { devices: {} }, phoneActivity: true });
  const insert = (kind, n, { state = 'approved', device = REDMI, age = HOUR, result = null } = {}) => Number(f.store.db.prepare(`INSERT INTO activities(kind,device_id,payload,state,created,decided,done_at,result)
    VALUES (?,?,?,?,?,?,?,?)`).run(kind, device, JSON.stringify({ user_id: CREATOR(n), message: 'hi' }), state, f.now() - age, f.now() - age, state === 'failed' ? f.now() - age : null, result && JSON.stringify({ code: result })).lastInsertRowid);
  const plain = insert('follow', 1);
  const restricted = insert('follow', 2);
  insert('follow', 2, { state: 'failed', device: OPPO, result: 'TARGET_ACCOUNT_RESTRICTED' });
  const withDm = insert('follow', 3);
  const oldDm = insert('dm', 3, { age: 80 * HOUR });
  await f.later(0);
  assert.equal(f.file('standby'), null);

  f.brake(REDMI, f.now() + 10 * HOUR);
  const pacing = f.pacing();
  await f.later(5 * MIN);
  assert.deepEqual(Object.entries(f.file('standby').promoted).map(([id, e]) => [id, e.for_device_id, e.reason]), [[SPARE, REDMI, 'PHONE_BRAKED']]);
  const move = f.file('reroute').sources[REDMI];
  assert.deepEqual(move.to, [SPARE, OPPO], 'the standby first');
  assert.deepEqual([move.stale_dms, move.quarantined_targets], [[oldDm], [CREATOR(2)]]);
  assert.equal(f.file('backpressure'), null, 'two phones are still ready');
  assert.deepEqual(f.pacing(), pacing, 'no brake, cap or speed changed');

  activity.tick();
  const rows = f.store.db.prepare("SELECT id,device_id,state,json_extract(payload,'$.user_id') uid FROM activities WHERE kind='follow' AND state<>'failed' ORDER BY id").all();
  assert.deepEqual(rows.filter((r) => r.uid === CREATOR(1)).map((r) => [r.device_id, r.state]), [[REDMI, 'expired'], [SPARE, 'approved']]);
  assert.deepEqual(rows.filter((r) => [restricted, withDm].includes(r.id)).map((r) => [r.device_id, r.state]), [[REDMI, 'approved'], [REDMI, 'approved']], 'a bad target and a follow a message waits for stay');
  assert.equal(activity.get(oldDm).device_id, REDMI, 'a message never moves');
  assert.equal(activity.get(plain).result.code, 'REROUTED');

  for (const id of [OPPO, SPARE]) f.store.modes.set(id, { mode: 'off', hours: 5 });
  await f.later(5 * MIN);
  const held = f.file('backpressure').platforms;
  assert.deepEqual(Object.keys(held), ['xiaohongshu'], 'Douyin still has its session');
  assert.deepEqual([held.xiaohongshu.pause_min, held.xiaohongshu.ready_devices, Date.parse(held.xiaohongshu.until)], [30, 0, f.now() + 30 * MIN]);
  await f.later(15 * MIN);
  for (const tool of ['fleet.promote_hot_standby', 'fleet.reroute_or_park_activities']) assert.deepEqual(f.statuses(tool), ['healed'], tool);

  f.pass(10 * HOUR);
  for (const id of [OPPO, SPARE]) f.store.modes.set(id, { mode: 'mixed' });
  await f.later(0);
  assert.deepEqual(f.file('standby').promoted, {}, 'the standby goes back when the brake is over');
});

test('the breaker is asked first, two strikes close a tool, and without the memory nothing runs', async (t) => {
  const f = await world(t);
  f.phones.spare.unkillable = true;
  f.phones.spare.observers = [1];
  const recycle = (code) => f.run('phone.frida_recycle', { serial: 'spare' }, code);
  assert.deepEqual([(await recycle()).code, (await recycle()).code], ['OBSERVER_STILL_RUNNING', 'OBSERVER_STILL_RUNNING']);
  const before = f.commands.length;
  const r = await recycle();
  assert.deepEqual([r.status, r.code, f.commands.length], ['refused', 'CIRCUIT_OPEN', before]);
  assert.equal((await recycle('OTHER_FAULT')).code, 'OBSERVER_STILL_RUNNING', 'the breaker is for one fault');
  assert.equal((await recycle('THIRD_FAULT')).code, 'RATE_LIMIT', 'three a day, whatever the fault');
  f.w.brain().close();
  f.w.healer.ctx.brain = () => null;
  assert.equal((await f.run('phone.frida_recycle', { serial: '7e9c701e' })).code, 'MEMORY_UNAVAILABLE');
});

test('an episode is pending before the action starts, and one that never started leaves no trace', async (t) => {
  const f = await world(t);
  let seen;
  f.w.healer.ctx.adb = async () => { seen ??= f.statuses('phone.frida_recycle'); return '1 xhs-lab-frida-1'; };
  await f.run('phone.frida_recycle', { serial: 'spare' });
  assert.deepEqual(seen, ['pending']);
  const lease = f.store.externalLease(REDMI, 'person');
  assert.equal((await f.run('phone.frida_recycle', { serial: '7e9c701e' })).code, 'DEVICE_BUSY');
  assert.equal(f.episodes('phone.frida_recycle').length, 1);
  assert.equal(f.store.assertLease(lease).owner, 'person');
});

test('only the named arguments of the right type are taken', async (t) => {
  const f = await world(t);
  const refused = async (tool, args) => { const r = await f.run(tool, args); assert.equal(r.status, 'refused', JSON.stringify([tool, args, r])); return r.code; };
  assert.equal(await refused('shell.run', { cmd: 'ls' }), 'PLAYBOOK_UNKNOWN');
  assert.equal(await refused('constructor', {}), 'PLAYBOOK_UNKNOWN');
  assert.match(await refused('phone.frida_recycle', { serial: 'spare; reboot' }), /ARGS_INVALID:serial/);
  assert.match(await refused('phone.frida_recycle', { serial: 'unknown' }), /ARGS_INVALID:serial/);
  assert.match(await refused('phone.frida_recycle', { serial: 'spare', force: true }), /ARGS_INVALID:force/);
  for (const minutes of [29, 121, 45.5, '60', -60]) assert.match(await refused('device.soft_rest', { device_id: OPPO, minutes, reason: 'TEST_REST' }), /minutes/);
  assert.match(await refused('device.recover_web_session', { device_id: DOUYIN, mode: 'login' }), /mode/);
  assert.match(await refused('device.recover_web_session', { device_id: OPPO, mode: 'soft' }), /device_id/);
  assert.match(await refused('fleet.apply_collector_backpressure', { platform: 'xiaohongshu', pause_min: 600, reason: 'TEST_WAIT' }), /pause_min/);
  assert.equal(await refused('fleet.apply_collector_backpressure', { platform: 'xiaohongshu', pause_min: 30, reason: 'TEST_WAIT' }), 'PLATFORM_HAS_READY_DEVICE');
  assert.equal(await refused('fleet.promote_hot_standby', { standby_id: SPARE, for_device_id: REDMI, reason: 'TEST_COVER' }), 'COVER_NOT_NEEDED');
  assert.equal(await refused('fleet.promote_hot_standby', { standby_id: OPPO, for_device_id: REDMI, reason: 'TEST_COVER' }), 'NOT_A_STANDBY');
  assert.equal(await refused('fleet.reroute_or_park_activities', { from_device_id: REDMI }), 'NO_ACTIVITIES');
  assert.deepEqual(f.commands, []);
});

// ---- the five red lines ----
test('red line: no login, CAPTCHA, verification or unreadable screen is ever tapped', async (t) => {
  const f = await world(t);
  const taps = [];
  let nodes;
  f.w.healer.ctx.screen = () => ({ serial: 'spare', ui: async () => { if (!nodes) throw new Error('ui'); return nodes; }, tap: async (n) => { taps.push(n.text); nodes = [{ text: 'Home', center: [5, 5] }]; }, shell: async (...a) => { taps.push(a.join(' ')); nodes = [{ text: 'Home', center: [5, 5] }]; }, wait: async () => {} });
  const popup = (...texts) => texts.map((text, i) => ({ text, clickable: 'true', enabled: 'true', center: [500, 1000 + i * 200], width: 200, height: 100 }));
  const dismiss = async (target, on) => { nodes = on; const r = await f.run('device.dismiss_harmless_popup', { device_id: SPARE, label_or_box: target }, 'CASE_' + taps.length + '_' + Math.random().toString(36).slice(2).toUpperCase()); f.pass(HOUR); return r; };
  for (const screen of ['请完成验证', '拖动滑块', '登录', 'Log in', '验证码', '账号异常', 'Security check']) {
    const r = await dismiss('取消', popup(screen, '取消'));
    assert.deepEqual([r.status, r.code], ['blocked', 'RED_LINE_AUTH_SCREEN'], screen);
  }
  assert.equal((await dismiss('取消', null)).code, 'RED_LINE_SCREEN_UNREADABLE');
  assert.equal((await dismiss('取消', [])).code, 'RED_LINE_SCREEN_UNREADABLE');
  for (const label of ['登录', '去验证', '允许', '同意', 'Verify', 'Agree', 'Install', '立即支付', 'anything else']) assert.match((await dismiss(label, popup(label))).code, /ARGS_INVALID/, label);
  f.w.healer.ctx.inspect = async () => ({ status: 'ok', screen_class: 'security_verification', subject: 'captcha_wall' });
  assert.equal((await dismiss([0.5, 0.3], popup('promo'))).code, 'RED_LINE_POPUP_UNCONFIRMED');
  assert.deepEqual(taps, []);
  assert.ok(f.statuses('device.dismiss_harmless_popup').every((s) => s === 'escalated'), 'a refusal is no strike');
  assert.equal((await dismiss('取消', popup('New feature', '取消'))).ok, true);
  assert.deepEqual(taps, ['取消']);
});

test('red line: no playbook can write a brake, a cap or a speed', async (t) => {
  const f = await world(t);
  for (const key of ['brake_until', 'daily_cap', 'caps', 'pace', 'pacing', 'rate', 'gap_s', 'speed_level', 'hourly_limit', 'sleep', 'approved'])
    assert.throws(() => redLines.assertDirective({ a: [{ [key]: 0 }] }), { code: 'RED_LINE_DIRECTIVE' }, key);
  f.brake(REDMI, f.now() + 10 * HOUR);
  f.phones['7e9c701e'].observers = [1];
  f.store.db.prepare("UPDATE devices SET faults='{\"xiaohongshu\":\"LOGIN_REQUIRED\"}' WHERE id=?").run(OPPO);
  const before = [f.pacing(), f.store.db.prepare('SELECT id,faults,quarantined FROM devices ORDER BY id').all()];
  for (const [tool, args] of [
    ['device.soft_rest', { device_id: REDMI, minutes: 30, reason: 'TEST_REST' }], ['phone.thermal_charge_guard', { serial: '7e9c701e' }],
    ['phone.frida_recycle', { serial: '7e9c701e' }], ['vision.inspect_screen', { device_id: REDMI }],
    ['fleet.promote_hot_standby', { standby_id: SPARE, for_device_id: REDMI, reason: 'TEST_COVER' }], ['fleet.demote_hot_standby', { standby_id: SPARE }],
    ['device.recover_web_session', { device_id: DOUYIN, mode: 'soft' }], ['phone.proxy_restart_and_verify', { serial: 'c7dee0b3' }],
  ]) { const r = await f.run(tool, args); assert.equal(r.ok, true, `${tool} ${r.code}`); }
  assert.deepEqual([f.pacing(), f.store.db.prepare('SELECT id,faults,quarantined FROM devices ORDER BY id').all()], before);
});

test('red line: a platform fault on a web session waits for a person', async (t) => {
  const f = await world(t);
  f.store.db.prepare("UPDATE devices SET health='unavailable',faults='{\"douyin\":\"VERIFICATION_REQUIRED\"}' WHERE id=?").run(DOUYIN);
  assert.equal((await f.run('device.recover_web_session', { device_id: DOUYIN, mode: 'soft' })).code, 'PERSON_REQUIRED');
  // The fault can also come up between the check and the call: the older path must not clear it either.
  await f.w.recoverWeb(DOUYIN, 'ETIMEDOUT');
  assert.equal(f.store.db.prepare('SELECT faults FROM devices WHERE id=?').get(DOUYIN).faults, '{"douyin":"VERIFICATION_REQUIRED"}');
  const route = `/v1/devices/${encodeURIComponent(DOUYIN)}/recover`;
  const safe = { clear_faults: false, unquarantine: false, by: 'x', reason: 'y' };
  redLines.assertServiceCall(route, safe);
  for (const [r, body] of [[route, { ...safe, confirmed: true }], [route, { ...safe, clear_faults: true }], [route, { by: 'x' }], ['/v1/activities/3/decide', { approve: true }],
    ['/v1/activities', {}], ['/v1/devices/mode', { device_id: OPPO, mode: 'mixed' }], ['/v1/device-leases', { device_id: OPPO, owner: 'x', preempt: true }], ['/v1/requests', {}]])
    assert.throws(() => redLines.assertServiceCall(r, body), { code: 'RED_LINE_SERVICE_CALL' }, r);
});

test('red line: adb serves one phone by serial with a fixed list of commands, and never kill-server', async (t) => {
  const f = await world(t);
  const refused = (args, serial = 'spare') => assert.throws(() => redLines.assertAdb(serial, args), { redLine: true }, args.join(' '));
  for (const args of [['kill-server'], ['start-server'], ['reconnect', 'offline'], ['disconnect'], ['reboot'], ['root'], ['tcpip', '5555'], ['uninstall', 'com.xingin.xhs'], ['devices'],
    ['forward', '--remove-all'], ['forward', '--remove', 'tcp:1;id'], ['shell'], ['shell', 'input tap 1 1'], ['shell', 'am', 'force-stop', 'com.xingin.xhs'],
    ['shell', redLines.SHELL.appStop + '; adb kill-server'], ['shell', "su 0 -c 'curl https://ipinfo.io/json'"], ['shell', redLines.exitCommand('10024') + ' x']]) refused(args);
  refused(['reconnect'], ''); refused(['reconnect'], null); refused(['reconnect'], 'a b');
  await assert.rejects(f.w.healer.ctx.adb('spare', ['kill-server']), { code: 'RED_LINE_ADB_COMMAND' });
  const sources = ['playbooks', 'playbook_phone', 'playbook_phone_power', 'playbook_fleet', 'playbook_web', 'directives', 'qwen_brain', 'health_snapshot'].map((n) => fs.readFileSync(path.join(__dirname, '..', 'tools', 'brain', n + '.js'), 'utf8')).join('\n');
  assert.doesNotMatch(sources, /child_process|kill-server|DROP TABLE|ALTER TABLE|new Database\(/);
});

// ---- the single playbooks ----
test('the observer recycle touches only that phone\'s observer, its forward and its state file', async (t) => {
  const f = await world(t);
  f.phones.spare.observers = [11, 12];
  f.phones.spare.forwards = [['tcp:40001', 'tcp:27043'], ['tcp:40002', 'localabstract:scrcpy_1']];
  f.phones['7e9c701e'].observers = [21];
  f.phones['7e9c701e'].forwards = [['tcp:40003', 'tcp:27043']];
  const state = path.join(f.runtime, 'phone-runtime-spare.json');
  fs.writeFileSync(state, '{"forward":40001,"ownedServer":{"pid":11,"start":"x"}}');
  const r = await f.run('phone.frida_recycle', { serial: 'spare' }, 'OBSERVER_DETACHED');
  assert.deepEqual([r.ok, r.stopped, r.forwards_removed], [true, 2, 1]);
  assert.deepEqual([f.phones.spare.forwards, f.phones['7e9c701e'].observers, f.phones['7e9c701e'].forwards], [[['tcp:40002', 'localabstract:scrcpy_1']], [21], [['tcp:40003', 'tcp:27043']]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), { forward: null, ownedServer: null });
  assert.ok(f.commands.every((c) => c.startsWith('spare ')));
  f.phones.spare.observers = [31, 32];
  f.pass(3 * MIN);
  assert.deepEqual((await f.w.healer.verifyDue()).map((v) => v.status), ['still_failing'], 'two observers again: the orphan is back');
});

// Redmi 12-23 11:46 and 11:56 KST: nothing ran, only the App was stopped, and it was remembered as "healed".
test('a recycle with nothing to stop leaves the App alone and is neither a strike nor a cure', async (t) => {
  const f = await world(t);
  const r = await f.run('phone.frida_recycle', { serial: 'spare' }, 'OBSERVER_START_TIMEOUT');
  assert.deepEqual([r.ok, r.status, r.code], [false, 'refused', 'NOTHING_TO_RECYCLE']);
  assert.equal(f.phones.spare.app, true);
  assert.equal(f.episodes('phone.frida_recycle').length, 0);
  // A list that cannot be read is not "nothing": the phone is left as it is.
  f.w.healer.ctx.adb = async () => { throw Object.assign(new Error('exit 1'), { stderr: 'su: permission denied\n' }); };
  assert.equal((await f.run('phone.frida_recycle', { serial: 'spare' }, 'OBSERVER_START_TIMEOUT')).code, 'OBSERVER_LIST_UNREADABLE');
});

test('the recycle lets go of a phone the service took back meanwhile', async (t) => {
  for (const back of ['ready', 'repair']) {
    const f = await world(t);
    f.phones.spare.observers = [1];
    f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(SPARE);
    const adb = f.w.healer.ctx.adb;
    f.w.healer.ctx.adb = async (...a) => {
      const out = await adb(...a);
      if (back === 'ready') f.store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(SPARE);
      else if (!f.store.devices().find((d) => d.id === SPARE).owner) f.store.externalLease(SPARE, 'local:connection-repair', { connectionRepair: true });
      return out;
    };
    assert.equal((await f.run('phone.frida_recycle', { serial: 'spare' })).code, 'DEVICE_BUSY', back);
    assert.deepEqual([f.phones.spare.app, f.phones.spare.observers], [true, [1]], back);
  }
});

test('a recycle held only when the phone is back in service without the fault', async (t) => {
  for (const [state, expected] of [['unavailable', 'still_failing'], ['disconnected', 'escalated'], ['ready', 'healed']]) {
    const f = await world(t);
    f.phones.spare.observers = [1];
    f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(SPARE);
    assert.equal((await f.run('phone.frida_recycle', { serial: 'spare' }, 'OBSERVER_START_TIMEOUT')).ok, true);
    f.store.db.prepare('UPDATE devices SET health=? WHERE id=?').run(state, SPARE);
    f.pass(3 * MIN);
    assert.deepEqual(await f.w.healer.verifyDue(), [], `${state}: too early to say`);
    f.pass(13 * MIN);
    assert.deepEqual((await f.w.healer.verifyDue()).map((v) => v.status), [expected], state);
  }
});

test('the same failure is recognised under the name it is handled by', async (t) => {
  const f = await world(t);
  f.phones.spare.observers = [1];
  assert.equal((await f.run('phone.frida_recycle', { serial: 'spare' }, 'OBSERVER_START_TIMEOUT')).ok, true);
  f.pass(MIN);
  f.store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'again', platform: 'xiaohongshu', operation: 'profile.posts', effort: 'full', targets: [{ user_id: CREATOR(9) }] });
  const claim = f.store.claim();
  f.pass(1000);
  f.store.fail(claim, { code: 'CAPTURE_FAILED', scope: 'device', diagnostics: { stage: 'attachment', exception_type: 'ObserverStartTimeout' } });
  f.store.db.prepare("UPDATE attempts SET device_id=? WHERE state='failed'").run(SPARE);
  f.pass(2 * MIN);
  assert.deepEqual((await f.w.healer.verifyDue()).map((v) => v.status), ['still_failing']);
});

test('a rest only ever grows, and a person\'s own setting stays', async (t) => {
  const f = await world(t);
  const rest = (minutes, device_id = SPARE) => f.run('device.soft_rest', { device_id, minutes, reason: 'TEST_REST' });
  await rest(60);
  const until = f.mode(SPARE).until;
  assert.equal(until, f.now() + HOUR);
  assert.equal((await rest(30)).changed, null);
  assert.equal(f.mode(SPARE).until, until);
  f.pass(30 * MIN);
  assert.equal((await rest(120)).changed, 'extended');
  assert.equal(f.mode(SPARE).until, f.now() + 2 * HOUR);
  f.store.modes.set(OPPO, { mode: 'off' });
  assert.equal((await rest(30, OPPO)).changed, null);
  assert.equal(f.mode(OPPO).until, null);
  f.store.modes.set(SPARE, { mode: 'mixed' });
  assert.equal((await rest(120)).ok, false, 'a person put it back to work');
  assert.equal(f.mode(SPARE).mode, 'mixed');
});

test('charging stays between 50 and 70 %, a hot phone pauses at 42C and only its own pause ends at 36C', async (t) => {
  const f = await world(t);
  const battery = f.phones.spare.battery;
  const at = async (level, temp) => { Object.assign(battery, { level, temp: temp * 10 }); const r = await f.run('phone.thermal_charge_guard', { serial: 'spare' }, 'BATTERY_HOT'); assert.ok(r.ok, r.code); return [battery.suspended, f.mode(SPARE).mode]; };
  assert.deepEqual(await at(69, 30), [0, 'mixed']);
  assert.deepEqual(await at(70, 30), [1, 'mixed']);
  assert.deepEqual(await at(51, 30), [1, 'mixed']);
  assert.deepEqual(await at(50, 37), [1, 'mixed'], 'still warm');
  assert.deepEqual(await at(50, 36), [0, 'mixed']);
  assert.deepEqual(await at(55, 42), [1, 'off']);
  assert.deepEqual(await at(55, 37), [1, 'off'], 'between 36 and 42 nothing changes');
  assert.deepEqual(await at(55, 36), [1, 'mixed']);
  await at(55, 43);
  await f.run('device.soft_rest', { device_id: SPARE, minutes: 120, reason: 'TEST_REST' });
  assert.deepEqual(await at(55, 30), [1, 'off'], 'another reason keeps the phone resting');
  f.phones.spare.stuck = true;
  battery.level = 40;
  assert.equal((await f.run('phone.thermal_charge_guard', { serial: 'spare' })).code, 'CHARGE_SWITCH_REFUSED');
});

test('a phone whose screen would go dark is kept from charging by heat only, and gets its charging back', async (t) => {
  // The OPPO on 12-23: 30 minutes screen timeout and a PIN; switched off at 100% it was locked an hour later.
  const f = await world(t);
  const phone = f.phones.spare;
  phone.timeout = 1800000;
  const at = async (level, temp) => { Object.assign(phone.battery, { level, temp: temp * 10 }); const r = await f.run('phone.thermal_charge_guard', { serial: 'spare' }, 'BATTERY_CHARGE_RANGE'); assert.ok(r.ok, r.code); return [phone.battery.suspended, r.charge]; };
  assert.deepEqual(await at(100, 21), [0, null]);
  phone.battery.suspended = 1;
  assert.deepEqual(await at(100, 21), [0, 'start']);
  f.pass(3 * MIN); await f.w.verifyPlaybooks(f.now());
  f.pass(13 * MIN); await f.w.verifyPlaybooks(f.now());
  assert.deepEqual(f.statuses('phone.thermal_charge_guard'), ['healed'], 'full is no failure here, and the look that changed nothing is no healing');
  assert.deepEqual(await at(100, 42), [1, 'stop'], 'heat is worth a dark screen');
  assert.deepEqual(await at(100, 37), [1, null]);
  assert.deepEqual(await at(100, 36), [0, 'start']);
  phone.timeout = 'null';
  assert.deepEqual(await at(100, 21), [0, null], 'an unreadable timeout counts as dark');
});

test('the watcher itself gives a phone that went dark its charging back', async (t) => {
  const f = await world(t);
  Object.assign(f.phones.spare, { timeout: 1800000 });
  Object.assign(f.phones.spare.battery, { level: 100, temp: 224, suspended: 1 });
  const write = (powered) => fs.writeFileSync(path.join(f.runtime, 'watcher', 'device-telemetry.json'), JSON.stringify({ devices: { spare: { collected_at: new Date(f.now()).toISOString(), battery: { temp_c: 22.4, level_pct: 100, powered } } } }));
  write(false);
  await f.later(0);
  assert.equal(f.phones.spare.battery.suspended, 0);
  for (let i = 0; i < 6; i++) { f.pass(5 * MIN); write(true); await f.later(0); }
  assert.equal(f.phones.spare.battery.suspended, 0, 'full and charging is left alone');
  assert.equal(f.episodes('phone.thermal_charge_guard').length, 1);
});

test('a charge stop is judged by the battery and not by the switch', async (t) => {
  // The OPPO on 12-23: switch off at 100%, the phone goes on running on USB power, still 100% hours later.
  for (const [name, battery, verdict] of [
    ['full, and the phone runs on USB power', { level: 100, temp: 209, status: 'Full' }, 'still_failing'],
    ['full, and it runs on its battery now', { level: 100, temp: 209 }, 'healed'],
    ['stays where charging stopped', { level: 71, temp: 300, status: 'Not charging' }, 'healed'],
    ['no cooler', { level: 60, temp: 430 }, 'still_failing'],
  ]) {
    await t.test(name, async (t) => {
      const f = await world(t);
      Object.assign(f.phones.spare.battery, battery);
      assert.ok((await f.run('phone.thermal_charge_guard', { serial: 'spare' }, 'BATTERY_CHARGE_RANGE')).ok);
      assert.equal(f.phones.spare.battery.suspended, 1);
      f.pass(3 * MIN); await f.w.verifyPlaybooks(f.now());
      assert.deepEqual(f.statuses('phone.thermal_charge_guard'), ['pending']);
      f.pass(13 * MIN); await f.w.verifyPlaybooks(f.now());
      assert.deepEqual(f.statuses('phone.thermal_charge_guard'), [verdict]);
    });
  }
});

test('the battery is looked after when the 5-minute telemetry asks for it, and stale telemetry is ignored', async (t) => {
  const f = await world(t);
  const write = (temp_c, level_pct, collected = f.now()) => fs.writeFileSync(path.join(f.runtime, 'watcher', 'device-telemetry.json'), JSON.stringify({ devices: { spare: { collected_at: new Date(collected).toISOString(), battery: { temp_c, level_pct, powered: true } } } }));
  write(43, 60, f.now() - HOUR);
  await f.later(0);
  write(30, 60);
  await f.later(0);
  assert.equal(f.episodes('phone.thermal_charge_guard').length, 0);
  Object.assign(f.phones.spare.battery, { level: 60, temp: 430 });
  write(43, 60);
  await f.later(0);
  assert.deepEqual([f.phones.spare.battery.suspended, f.mode(SPARE).mode], [1, 'off']);
});

test('trouble with one phone does not stop the watcher\'s round', async (t) => {
  const f = await world(t);
  f.brake(REDMI, f.now() + 10 * HOUR);
  f.w.coverFor = async () => { throw new Error('broken'); };
  for (const id of [OPPO, SPARE]) f.store.modes.set(id, { mode: 'off' });
  await f.later(0);
  assert.ok(f.file('backpressure').platforms.xiaohongshu);
  assert.equal(f.w.state.lastCycle, f.now());
});

test('a phone gone from USB is reconnected by itself; if that fails its port is switched through the service', async (t) => {
  const f = await world(t);
  const map = path.join(f.runtime, 'map.json');
  fs.writeFileSync(map, JSON.stringify({ spare: { location: '1-1', port: 3 } }));
  f.store.setPresence(SPARE, false);
  f.phones.spare.state = 'offline';
  const repairs = [];
  const real = f.w.fetchImpl;
  f.w.fetchImpl = async (url, options) => {
    if (!url.includes('repair-connection')) return real(url, options);
    repairs.push(JSON.parse(options.body));
    f.store.event(null, 'device.usb_power_cycled', { device_id: SPARE });
    f.store.setPresence(SPARE, true);
    return { ok: true, json: async () => ({ connection_state: 'device', health: 'ready' }) };
  };
  await f.later(0); await f.later(MIN);
  assert.equal(f.episodes('phone.adb_reconnect_single').length, 0, 'gone for a minute only');
  await f.later(5 * MIN);
  assert.deepEqual(f.commands.filter((c) => c.includes('reconnect')), ['spare reconnect']);
  assert.deepEqual([f.statuses('phone.adb_reconnect_single'), repairs], [['still_failing'], []]);
  f.w.healer.ctx.env = { UHUBCTL_MAP_FILE: map };
  await f.later(5 * MIN);
  assert.deepEqual(repairs, [{ device_id: SPARE }]);
  await f.later(3 * MIN); await f.later(15 * MIN);
  assert.deepEqual(f.statuses('phone.usb_port_power_cycle'), ['healed']);
  assert.equal((await f.run('phone.adb_reconnect_single', { serial: '7e9c701e' })).code, 'PHONE_CONNECTED');
});

test('a web session: a soft reset, or its worker closed under a lease and started again', async (t) => {
  const f = await world(t);
  f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(DOUYIN);
  assert.equal((await f.run('device.recover_web_session', { device_id: DOUYIN, mode: 'soft' })).ok, true);
  assert.deepEqual(f.closed, []);
  const r = await f.run('device.recover_web_session', { device_id: DOUYIN, mode: 'worker_restart' });
  assert.equal(r.ok, true, r.code);
  assert.deepEqual(f.closed, [DOUYIN]);
  assert.equal(f.store.devices().find((d) => d.id === DOUYIN).owner, null);
});

test('a look at the screen taps nothing, and is neither a healed case nor something to learn from', async (t) => {
  const f = await world(t);
  assert.equal((await f.run('vision.inspect_screen', { device_id: SPARE }, 'OBSERVER_DETACHED')).screen_class, 'popup');
  f.pass(16 * MIN);
  assert.deepEqual([await f.w.healer.verifyDue(), f.statuses('vision.inspect_screen')], [[], ['pending']], 'no check is ever due for it');
  const { healed_count, pending } = f.w.healScorecard(f.now());
  assert.deepEqual([healed_count, pending], [0, 0]);
  assert.equal(f.w.recall(SPARE, 'OBSERVER_DETACHED', f.now()), null);
  assert.deepEqual(f.commands, []);
});

test('Qwen may pick the observer recycle for an observer fault, and the phone returns after it', async (t) => {
  const f = await world(t, { answer: '{"action":"phone.frida_recycle","why":"It came back.","code_change":null}' });
  f.store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'k1', platform: 'xiaohongshu', operation: 'profile.posts', effort: 'full', targets: [{ user_id: CREATOR(9) }] });
  const claim = f.store.claim();
  assert.ok(claim, 'a phone took the item');
  for (const phone of Object.values(f.phones)) phone.observers = [1];
  f.pass(5000);
  f.store.fail(claim, { code: 'OBSERVER_DETACHED', scope: 'device' });
  const id = f.w.db.prepare("SELECT id FROM devices WHERE health='unavailable'").get().id;
  const repairs = [];
  const real = f.w.fetchImpl;
  f.w.fetchImpl = async (url, options) => { if (!url.includes('repair-connection')) return real(url, options); repairs.push(id); f.store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(id); return { ok: true, json: async () => ({ health: 'ready' }) }; };
  await f.later(6 * MIN);
  assert.deepEqual([f.episodes('phone.frida_recycle').map((e) => [e.device_id, e.error_code]), repairs, f.episodes('reconnect').length], [[[id, 'OBSERVER_DETACHED']], [id], 0]);
});
