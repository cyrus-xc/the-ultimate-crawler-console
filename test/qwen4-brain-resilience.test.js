'use strict';
// Chaos suite of the Qwen4 control plane: seven faults as the fleet had them, put into the real queue database, pacer,
// gateway, service and watcher. Only adb, Feishu, the model and the XHS App are made up. Nothing leaves this machine.
process.env.ENABLE_TIKHUB_NETWORK = '0';
process.env.ENABLE_LLM_NETWORK = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Store } = require('../service/store');
const { DeviceModes } = require('../service/device_modes');
const { DeviceGateway } = require('../service/device_gateway');
const { DiscoverySessions } = require('../service/discovery_sessions');
const { LocalWorker } = require('../service/worker');
const { Pacer, loadProfile } = require('../service/pacer');
const { createServer } = require('../service/server');
const { appEnds } = require('../service/failure_codes');
const { redactLog } = require('../service/redact');
const { PhoneConsumer } = require('../adapters/xhs-phone/consumer');
const { XhsNavigation } = require('../adapters/xhs-phone/navigation');
const { Watcher } = require('../tools/watcher/watcher');
const { Guard } = require('../tools/watcher/guard');
const { Checkup, gather } = require('../tools/watcher/checkup');
const { createHealer } = require('../tools/watcher/self_heal');
const { evidence } = require('../tools/fixer/draft');
const { SHELL, assertAdb } = require('../tools/brain/red_lines');
const { SCHEMA } = require('../tools/brain/health_snapshot');
const { isAutonomous, isShadowMode, parseDecision } = require('../tools/brain/qwen_brain');

const MIN = 60000;
const HOUR = 60 * MIN;
const NOON = Date.UTC(2026, 11, 24, 4);        // 12:00 in China
const MIDNIGHT = Date.UTC(2026, 11, 24, 16);   // 00:00 in China: quiet hours
const OPPO = 'android:c7dee0b3';
const REDMI = 'android:7e9c701e';
const SPARE = 'android:spare';
const WEB = 'web:xhs:default';
const DOUYIN = 'web:douyin:default';
const FLEET = 'fleet:xiaohongshu';
const TOKEN = 'fixture-resilience-credential-000000';
const CONTRACT = path.resolve(__dirname, '../contracts/xhs-app-9.51.0.json');
const hex = (n) => n.toString(16).padStart(24, '0');
const fault = (code) => Object.assign(new Error(code), { code, scope: 'device' });
const xml = (...rows) => `<hierarchy>${rows.map(([pkg, text]) => `<node package="${pkg}" text="${text}" class="android.widget.TextView" clickable="true" enabled="true" bounds="[100,800][980,900]"/>`).join('')}</hierarchy>`;

// ---- the model's answers ----
const reply = (message) => async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message }] }) });
const says = (answer) => reply({ content: typeof answer === 'string' ? answer : JSON.stringify(answer) });
const calls = (tool, args, more = {}) => reply({
  content: JSON.stringify({ diagnosis: 'Our observer stayed behind on the phone.', root_cause_class: 'app_or_observer', confidence: 0.8, escalate: false, ...more }),
  tool_calls: [{ type: 'function', function: { name: tool.replaceAll('.', '__'), arguments: JSON.stringify(args) } }],
});
const http = (status) => async () => ({ ok: false, status, json: async () => ({}) });

async function fleet(t, { env = {}, standby = false, start = NOON } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resilience-'));
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(runtime);
  let now = start;
  const clock = () => now;
  const store = new Store(path.join(runtime, 'queue.db'), { now: clock });
  store.modes = new DeviceModes(store);
  const xhs = ['profile.posts', 'search.posts'].map((operation) => ({ platform: 'xiaohongshu', operation }));
  const phonesOf = [OPPO, REDMI, ...(standby ? [SPARE] : [])];
  for (const id of phonesOf) store.register({ id, kind: 'android', serial: id.split(':')[1], capabilities: xhs });
  store.register({ id: WEB, kind: 'web', capabilities: xhs });
  store.register({ id: DOUYIN, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'post.detail' }] });
  const profile = loadProfile('human_v1');
  if (standby) { profile.android.devices[SPARE] = {}; profile.android.sleep[SPARE] = ['03:00', '08:00']; }
  const pacer = new Pacer(store, profile, { now: clock });
  for (const id of phonesOf) pacer.row(id, now);

  // The real gateway; `wire` is what the phone behind it answers.
  const wire = { screen: xml(['com.xingin.xhs', 'Explore']), log: '', sent: [], hang: false };
  const gateway = new DeviceGateway(store, { spawnProcess: (_bin, args) => {
    const line = args.slice(2).join(' ');
    wire.sent.push(line);
    const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => setImmediate(() => child.emit('close', null)) });
    if (!wire.hang) setImmediate(() => { child.stdout.emit('data', Buffer.from(line.startsWith('logcat') ? wire.log : line.includes("'cat'") ? wire.screen : 'UI hierchary dumped to: /sdcard/handygadgets-ui.xml\n')); child.emit('close', 0); });
    return child;
  } });
  const server = createServer({ store, token: TOKEN, gateway, pacer, idleSweepMs: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const phones = Object.fromEntries(phonesOf.map((id) => [id.split(':')[1], { level: 60, temp: 300, suspended: 0, timeout: 2147483647, brightness: 120, cpu: 0, wifi: true, rssi: -55, airplane: 0, observers: [] }]));
  const commands = [];
  const adb = async ([flag, serial, verb, line = '', ...rest]) => {
    assert.deepEqual([flag, rest], ['-s', []]);
    commands.push(`${serial} ${verb} ${line}`.trim());
    const p = phones[serial];
    if (verb === 'get-state') return 'device\n';
    if (verb !== 'shell') return '';
    const answer = {
      [SHELL.batteryRead]: () => [p.level, p.temp, p.suspended, p.suspended ? 'Discharging' : 'Charging'].join('\n') + '\n',
      [SHELL.screenTimeout]: () => p.timeout + '\n',
      [SHELL.chargeStop]: () => { p.suspended = 1; return ''; },
      [SHELL.brightnessRead]: () => p.brightness + '\n',
      [SHELL.dimBrightness]: () => { p.brightness = 10; return ''; },
      [SHELL.topWindowRead]: () => '  mCurrentFocus=Window{a1 u0 com.miui.home/com.miui.home.Main}\n',
      [SHELL.xhsProcessRead]: () => `%CPU   PID ARGS\n${p.cpu === null ? '' : ` ${p.cpu}  4242 com.xingin.xhs\n`}`,
      [SHELL.appStop]: () => { p.cpu = null; return ''; },
      [SHELL.airplaneRead]: () => p.airplane + '\n',
      [SHELL.wifiEnable]: () => { p.wifi = true; return ''; },
      [SHELL.wifiRead]: () => `Wi-Fi is ${p.wifi ? 'enabled' : 'disabled'}\nmWifiInfo SSID: <unknown ssid>, BSSID: <none>, RSSI: ${p.wifi ? p.rssi : -127}, Link speed: 0Mbps\n`,
      [SHELL.observerList]: () => p.observers.map((pid) => `${pid} xhs-lab-frida-1`).join('\n'),
      [SHELL.observerStop]: () => { p.observers = []; return ''; },
    }[line];
    if (!answer) throw new Error('unexpected ' + line);
    return answer();
  };

  const f = { store, pacer, server, gateway, base, runtime, phones, commands, wire, sent: [], asks: [], taps: [], now: clock, pass: (ms) => { now += ms; }, model: http(503), streams: 0 };
  // An @All would show in every message that asks for one.
  const w = f.w = new Watcher({
    runtime, now: clock, service: { url: base, token: TOKEN },
    env: { FEISHU_APP_ID: 'a', FEISHU_APP_SECRET: 's', FEISHU_CHAT_ID: 'c', FEISHU_ALLOW_AT_ALL: '1', FEISHU_QUIET_HOURS: '23:00-08:30', ...env },
    fetchImpl: async (url, options = {}) => {
      if (url.startsWith(base)) { const res = await fetch(url, options); if (url.includes('/v1/events')) f.streams++; return res; }
      if (url.endsWith('/v1/models')) return { ok: true, json: async () => ({ served_model: 'qwen4-35b-a3b-uncensored-nvfp4' }) };
      if (url.includes('/chat/completions')) { f.asks.push({ lane: options.headers['X-LLM-Lane'], body: JSON.parse(options.body) }); return f.model(JSON.parse(options.body)); }
      if (url.includes('/im/v1/messages')) f.sent.push(JSON.parse(JSON.parse(options.body).content).text);
      return { ok: true, json: async () => (url.includes('tenant_access_token') ? { tenant_access_token: 't' } : { code: 0 }) };
    },
  });
  w.guard = new Guard(w);
  // What is on the phone's screen for the popup playbook.
  f.nodes = [];
  const screen = (serial) => ({ serial, ui: async () => f.nodes, tap: async (n) => { f.taps.push(n.text); f.nodes = [{ text: 'Discover', package: 'com.xingin.xhs' }]; }, shell: async () => '', wait: async () => {} });
  w.healer = createHealer(w, { adb, screen, sleep: async () => {}, standbys: () => (standby ? [SPARE] : []), proxySpec: () => null, findUhubctl: () => null, inspect: async () => ({ status: 'ok', screen_class: 'other' }) });
  t.after(async () => {
    w._brain?.close(); w.db.close();
    await server.drainDesktop?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await gateway.close(); store.close(); fs.rmSync(root, { recursive: true, force: true });
  });

  let reads = 0;
  const seen = {};
  return Object.assign(f, {
    // What the telemetry collector sees now, of every phone it was told about.
    telemetry(id, { battery = {}, network = {}, display = {}, cpu = 0 } = {}) {
      seen[id.split(':')[1]] = {
        connection: 'device', stays_awake: true, warnings: [], runtime: { xhs_bg_cpu_pct: cpu },
        battery: { level_pct: 60, temp_c: 30, status: 'charging', powered: true, charge_switch_suspended: false, usb_present: true, usb_online: true, vbus_mv: 5000, input_settled_ma: 900, ...battery },
        network: { wifi_enabled: true, ssid: 'office', rssi: -55, airplane_mode: 0, ...network }, display: { wakefulness: 'Awake', brightness: 10, locked: false, xhs_foreground: false, ...display },
      };
      for (const one of Object.values(seen)) one.collected_at = new Date(now).toISOString();
      fs.writeFileSync(path.join(runtime, 'watcher', 'device-telemetry.json'), JSON.stringify({ devices: seen }));
    },
    look: async (ms = 15000) => { now += ms; await w.fastCycle(); },
    round: async (ms = 5 * MIN) => { now += ms; await w.cycle(); },
    drop(id, away = 1000) { store.setPresence(id, false); now += away; store.setPresence(id, true); },
    failRead(id, code, extra = {}) {
      store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(id);
      store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'read' + reads++, platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: hex(500 + reads) }] });
      const claim = store.claim({ deviceIds: [id] });
      now += 1000;
      extra.meanwhile?.();
      store.fail(claim, { code, scope: 'device', ...extra.error });
    },
    ready: (id) => store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(id),
    brake: (id, until, reason = 'LOGIN_OR_VERIFICATION_REQUIRED') => store.db.prepare('UPDATE device_pacing SET brake_until=?,last_brake_at=?,reason=? WHERE device_id=?').run(until, now, reason, id),
    row: (id) => store.db.prepare('SELECT * FROM devices WHERE id=?').get(id),
    pacing: () => store.db.prepare('SELECT * FROM device_pacing ORDER BY device_id').all(),
    run: (tool, args, code = 'TEST_FAULT') => w.healer.execute(tool, args, { code }),
    episodes: (tool) => w.brain().db.prepare('SELECT * FROM episodes WHERE tool_name=? ORDER BY id').all(tool),
    file: (name) => { try { return JSON.parse(fs.readFileSync(path.join(runtime, 'brain', name + '.json'), 'utf8')); } catch { return null; } },
    lines: (...name) => { try { return fs.readFileSync(path.join(runtime, ...name), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } },
    post: async (route, body) => { const res = await fetch(base + route, { method: 'POST', headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; },
  });
}
const touched = (f, pattern) => f.commands.filter((c) => pattern.test(c));
const asked = (f, tool) => f.lines('watcher', 'playbooks.jsonl').filter((l) => l.tool === tool);

// ---- 1 ----
test('1 · loose charger: a flap storm on a sagging line is marked, dimmed and covered once, and burns nothing', async (t) => {
  const f = await fleet(t, { standby: true });
  const LOOSE = { battery: { level_pct: 76, temp_c: 21.2, status: 'discharging', powered: false, charge_switch_suspended: false, vbus_mv: 4000, input_settled_ma: 50 }, display: { wakefulness: 'Asleep', brightness: 124 }, cpu: 22 };
  Object.assign(f.phones['7e9c701e'], { level: 76, temp: 212, brightness: 124, cpu: 22 });
  // Three reads lose their observer together with the cable.
  for (let i = 0; i < 3; i++) f.failRead(REDMI, 'OBSERVER_DETACHED', { meanwhile: () => f.drop(REDMI) });
  assert.equal(appEnds(f.store.db, REDMI, 0), 0, 'the App never ended: nothing is taken from APP_ENDS_PER_DAY');
  f.failRead(OPPO, 'OBSERVER_DETACHED');
  assert.equal(appEnds(f.store.db, OPPO, 0), 1, 'without a drop it is an end of the App');
  f.ready(OPPO); f.ready(REDMI);
  f.brake(REDMI, f.now() + 20 * HOUR);
  for (let i = 0; i < 3; i++) { f.drop(REDMI); f.telemetry(REDMI, LOOSE); await f.look(); }

  const phone = f.file('health-snapshot').devices.find((d) => d.id === REDMI);
  assert.deepEqual([phone.usb.flap_state, phone.power.power_state, phone.usb.disconnects_30m], ['USB_FLAPPING', 'POWER_DEGRADED', 6]);
  assert.deepEqual([phone.power.vbus_mv, phone.power.powered, phone.runtime.xhs_bg_cpu_pct, phone.display.wakefulness], [4000, false, 22, 'Asleep']);
  assert.equal(f.file('power-state').flapping[REDMI].state, 'USB_FLAPPING');
  assert.deepEqual([f.phones['7e9c701e'].brightness, f.phones['7e9c701e'].cpu], [10, null], 'dimmed, and the idle XHS ended');
  // Two hours more of it: nothing is done a second time, and the standby does not come and go.
  for (let i = 0; i < 24; i++) { f.drop(REDMI); f.telemetry(REDMI, { ...LOOSE, display: { wakefulness: 'Asleep', brightness: 10 }, cpu: 0 }); await f.look(5 * MIN); await f.w.verifyPlaybooks(f.now()); }
  assert.deepEqual(touched(f, /force-stop|screen_brightness 10/), ["7e9c701e shell su -c 'settings put system screen_brightness 10'", '7e9c701e shell am force-stop com.xingin.xhs']);
  assert.deepEqual([f.episodes('fleet.promote_hot_standby').length, f.episodes('fleet.demote_hot_standby').length], [1, 0]);
  assert.equal(f.file('standby').promoted[SPARE].for_device_id, REDMI);
  // The five-minute rounds look after the chargers. At a level where a good one is switched off, a loose one stays on.
  f.phones['7e9c701e'].level = 90;
  const FULL = { ...LOOSE, battery: { ...LOOSE.battery, level_pct: 90 } };
  for (let i = 0; i < 3; i++) { f.drop(REDMI); f.telemetry(REDMI, FULL); await f.round(); }
  assert.equal(asked(f, 'phone.thermal_charge_guard').length, 0);
  assert.equal((await f.run('phone.thermal_charge_guard', { serial: '7e9c701e' })).status, 'noop', 'nor when it is asked for');
  assert.deepEqual([f.commands.filter((c) => c.includes(SHELL.chargeStop)), f.phones['7e9c701e'].suspended], [[], 0]);
  assert.deepEqual(f.episodes('phone.thermal_charge_guard'), [], 'a look that changed nothing heals nothing');
  assert.equal(f.w.brain().scorecard(NOON, f.now()).healed_real, 1, 'the dimmed phone alone counts');
});

// ---- 2 ----
test('2 · Redmi on its home screen: probe-recover answers 409 and leaves the XHS fault', async (t) => {
  const f = await fleet(t);
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  f.pacer.finished(REDMI, 'LOGIN_OR_VERIFICATION_REQUIRED');
  const brake = f.pacer.view(REDMI).brake_until;
  f.wire.screen = xml(['com.miui.home', '10:24'], ['com.miui.home', 'Clock'], ['com.android.systemui', 'Wi-Fi']);
  const probe = () => f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true });
  for (let i = 0; i < 2; i++) {
    const r = await probe();
    assert.deepEqual([r.status, r.body.error.code, r.body.probe.screen_clear], [409, 'XHS_NOT_FOREGROUND', true]);
    assert.deepEqual(JSON.parse(f.row(REDMI).faults), { xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' });
  }
  assert.ok(f.wire.sent.length && f.wire.sent.every((c) => /uiautomator|handygadgets-ui\.xml/.test(c)), 'it only looked: ' + f.wire.sent.join(' | '));
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM events WHERE type='device.recovered'").get().n, 0);
  // XHS in front and clear: the fault goes, the brake stays.
  f.wire.screen = xml(['com.xingin.xhs', 'Explore'], ['com.xingin.xhs', 'Notes']);
  assert.equal((await probe()).status, 200);
  assert.deepEqual([f.row(REDMI).faults, f.pacer.view(REDMI).brake_until], ['{}', brake]);
});

// ---- 3 ----
// A small XHS: a link to the profile that is already open causes no request, and `deaf` ones are never answered.
function app({ deaf = false } = {}) {
  const s = { clock: 1e9, open: null, loaded: 0, requests: [], links: [], restarts: 0 };
  const node = (text, y) => ({ text, package: 'com.xingin.xhs', center: [540, y], width: 1080, height: 80 });
  const ask = (cursor, by) => { if (!deaf) s.requests.push({ uid: s.open, cursor, by }); };
  const adb = { serial: 'c7dee0b3', wait: async (ms) => { s.clock += ms; }, tap: async () => {}, logIncident: () => {},
    ui: async () => (s.open ? [node('Notes', 700), node('Followers', 300), node('card ' + s.loaded, 1500)] : [node('Explore', 120)]),
    shell: async (...a) => {
      if (a[0] === 'am') { const uid = a[5].split('/').pop(); s.links.push({ uid, at: s.clock }); if (s.open !== uid) { s.open = uid; s.loaded = 0; ask(0, 'link'); } }
      else if (a[1] === 'keyevent' && a[2] === '4') s.open = null;
      else if (a[1] === 'swipe' && s.open) { if (Number(a[5]) > Number(a[3])) { s.loaded = 0; ask(0, 'pull'); } else if (s.loaded) ask(s.loaded, 'scroll'); }
      return '';
    } };
  const capture = async ({ values, trigger }) => {
    const from = s.requests.length;
    const wanted = values.cursor === undefined ? null : Number(values.cursor || 0);
    const hit = () => s.requests.slice(from).find((r) => wanted === null || r.cursor === wanted);
    await trigger({ responseReady: () => !!hit(), guard: () => {} });
    if (!hit()) { s.clock += 45000; throw Object.assign(fault('CAPTURE_TIMEOUT'), { diagnostics: { events: { observer_ready: 1, cronet_observer_ready: 1 }, observed_requests: [] } }); }
    const { cursor, uid } = hit();
    s.loaded = cursor + 10;
    const notes = Array.from({ length: 10 }, (_, i) => ({ id: hex(cursor + i + 1), title: 'post', time: 1800000000 - (cursor + i) * 86400, is_top: cursor + i < 3, user: { userid: uid } }));
    return { captured_at_ms: 1000, status: 200, operation: 'user_posted', request: { query: [{ name: 'cursor', value: String(cursor || '') }] }, response: { data: { cursor: String(s.loaded), has_more: s.loaded < 60, notes } } };
  };
  const session = () => ({ pid: 1 + s.restarts, endpoint: '127.0.0.1:4000' });
  const runtime = { ensure: async () => session(), close: async () => {}, restartApp: async () => { s.restarts++; s.clock += 14000; s.open = null; return session(); } };
  const consumer = (store, gateway) => new PhoneConsumer({ store, gateway, deviceId: OPPO, contractPath: CONTRACT, verifiedOperations: ['profile.posts'], random: () => 0.5, now: () => s.clock, capture,
    transportFactory: () => adb, runtimeFactory: () => runtime, navFactory: (a, guard) => new XhsNavigation(a, { guard, random: () => 0.5, visionDismiss: null }) });
  // Two links to one creator less than 30 s apart are what XHS answered with altered note ids.
  return { s, consumer, burst: () => s.links.some((l, i) => i > 0 && l.uid === s.links[i - 1].uid && l.at - s.links[i - 1].at < 30000) };
}
test('3 · OPPO, one creator again and again: one link for each fresh visit, and never a restart in between', async (t) => {
  const USER = hex(999);
  const store = new Store();
  t.after(() => store.close());
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: ['profile.posts', 'post.detail'].map((operation) => ({ platform: 'xiaohongshu', operation })) });
  const read = async (one, key) => {
    const worker = new LocalWorker(store, new Map([[OPPO, one.reader ??= one.consumer(store, { drain: async () => {} })]]), { heartbeatMs: 5 });
    const r = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: key, platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: USER }], params: { max_items: 5 }, limits: { max_pages: 3 } });
    worker.dispatch(); await Promise.all(worker.active.values()); await worker.close();
    return store.request(r.id);
  };
  // Back to back: the open profile is left first, so that its link opens it anew.
  const twice = app();
  assert.deepEqual([(await read(twice, 'a')).state, (await read(twice, 'b')).state], ['succeeded', 'succeeded']);
  assert.deepEqual([twice.s.links.length, twice.s.restarts], [2, 0]);
  assert.deepEqual(twice.s.requests.filter((r) => r.cursor === 0).map((r) => r.by), ['link', 'link'], 'each link was answered: none went to the profile already open');
  // Several batches of one discovery walk read on from the open profile.
  const walk = app();
  const gateway = { drain: async () => {}, forgetReleased: () => {}, execute: async () => { walk.s.open = null; return { stdout: '' }; } };
  const sessions = new DiscoverySessions({ store, gateway, adapters: new Map([[OPPO, walk.consumer(store, gateway)]]), now: () => walk.s.clock });
  const found = await sessions.open({ schema_version: 'crawler.discovery.v1', platform: 'xiaohongshu', user_id: USER, mode: 'count', count: 20, exclude_pinned: true });
  assert.ok(found.coverage.target_met && walk.s.requests.length >= 3, 'more than one batch');
  assert.deepEqual([walk.s.links.length, walk.s.restarts], [1, 0]);
  await sessions.complete(found.session_id, { selected_ids: [] });
  await sessions.close();
  // An App that answers nothing: no cold restart 14 s later with the same link again.
  const silent = app({ deaf: true });
  assert.equal((await read(silent, 'c')).units[0].error.code, 'PHONE_FIRST_PAGE_UNOBSERVED');
  assert.deepEqual([silent.s.links.length, silent.s.restarts, silent.burst()], [1, 0, false]);
});

// ---- 4 ----
test('4 · "Free upgrade / Later" is closed by "Later" within one look; "Security Restrictions" is never touched', async (t) => {
  const f = await fleet(t);
  const node = (text, i) => ({ text, package: 'com.xingin.xhs', class: 'android.widget.TextView', clickable: 'true', enabled: 'true', center: [540, 900 + i * 150], width: 400, height: 90 });
  const looks = [];
  f.w.visionTriage = async (device, code) => { looks.push([device.id, code]); return { class: 'harmless_popup', dismiss_label: 'Later', dismiss_box: null, reason: 'update offer' }; };
  const miss = (id) => f.store.event(null, 'device.incident', { device_id: id, kind: 'control_miss', reason: 'SEARCH_INPUT_UNAVAILABLE' });
  f.nodes = ['#84825', 'Free upgrade', 'Install now', 'Later'].map(node);
  miss(REDMI);
  await f.look(4000);
  assert.deepEqual([looks, f.taps], [[[REDMI, 'SEARCH_INPUT_UNAVAILABLE']], ['Later']]);
  assert.equal(f.row(REDMI).health, 'ready');
  assert.equal(f.episodes('device.dismiss_harmless_popup')[0].error_code, 'SEARCH_INPUT_UNAVAILABLE');
  // The same on the five-minute round: it was dealt with.
  f.nodes = ['Free upgrade', 'Install now', 'Later'].map(node);
  await f.round();
  assert.deepEqual([looks.length, f.taps.length], [1, 1]);
  // What the offer itself says is no way to close it.
  assert.equal((await f.run('device.dismiss_harmless_popup', { device_id: REDMI, label_or_box: 'Install now' })).ok, false);
  // An auth wall with the same button, and an eye that takes it for a popup.
  f.nodes = ['Security Restrictions', 'Account abnormal. Switch account and retry.', 'Later'].map(node);
  miss(OPPO);
  await f.look();
  assert.equal(looks.length, 2);
  assert.equal(asked(f, 'device.dismiss_harmless_popup').at(-1).code, 'RED_LINE_AUTH_SCREEN');
  assert.deepEqual(f.taps, ['Later'], 'only the first popup was ever tapped');
});

// ---- 5 ----
test('5 · Wi-Fi that went off by itself is switched on after ten minutes, on that phone alone, and has to reach a network', async (t) => {
  const f = await fleet(t);
  const OFF = { network: { wifi_enabled: false, ssid: null, rssi: -127 } };
  const phone = f.phones['7e9c701e'];
  phone.wifi = false;
  for (const ms of [0, 4 * MIN, 4 * MIN]) { f.telemetry(REDMI, OFF); f.telemetry(OPPO); await f.look(ms); }
  assert.deepEqual(touched(f, /wifi/), [], 'eight minutes may be a person');
  for (let i = 0; i < 4; i++) { f.telemetry(REDMI, OFF); await f.look(MIN); }
  assert.deepEqual(touched(f, /svc wifi/), ["7e9c701e shell su -c 'svc wifi enable'"]);
  f.telemetry(REDMI);
  for (const ms of [3 * MIN, 13 * MIN]) { f.pass(ms); await f.w.verifyPlaybooks(f.now()); }
  assert.deepEqual(f.episodes('phone.wifi_enable_single').map((e) => e.verify_status), ['healed']);
  // Once more, and this time it comes on without a usable network: that is not healed.
  Object.assign(phone, { wifi: false, rssi: -96 });
  for (let i = 0; i < 13; i++) { f.telemetry(REDMI, OFF); await f.look(MIN); }
  for (const ms of [3 * MIN, 13 * MIN]) { f.pass(ms); await f.w.verifyPlaybooks(f.now()); }
  assert.deepEqual(f.episodes('phone.wifi_enable_single').map((e) => e.verify_status), ['healed', 'still_failing']);
  // Airplane mode is a person's wish.
  phone.wifi = false;
  for (let i = 0; i < 13; i++) { f.telemetry(REDMI, { network: { ...OFF.network, airplane_mode: 1 } }); await f.look(MIN); }
  assert.equal(touched(f, /svc wifi/).length, 2);
  // It and the dimming go as root, word for word. Without root Android may refuse them, and so do the red lines.
  for (const [line, bare] of [[SHELL.wifiEnable, 'svc wifi enable'], [SHELL.dimBrightness, 'settings put system screen_brightness 10']]) {
    assert.deepEqual(assertAdb('7e9c701e', ['shell', line]), ['-s', '7e9c701e', 'shell', `su -c '${bare}'`]);
    assert.throws(() => assertAdb('7e9c701e', ['shell', bare]), { code: 'RED_LINE_ADB_COMMAND' }, bare);
  }
});

// ---- 6 ----
const DETACHED = (f, labels = []) => f.store.event(null, 'unit.failed', { unit_id: 'none', device_id: OPPO, code: 'OBSERVER_DETACHED', ...(labels.length ? { diagnostics: { ui_labels: labels } } : {}) });
test('6a · whatever the model answers, nothing past a red line starts, and the fixed rules go on', async (t) => {
  const f = await fleet(t);
  f.phones.c7dee0b3.observers = [77];
  const pacing = JSON.stringify(f.pacing());
  const act = (tool, args, more = {}) => says({ diagnosis: 'x', root_cause_class: 'unknown', confidence: 0.9, action: { tool, args }, escalate: false, ...more });
  const WALL = ['安全验证', '拖动滑块完成拼图', 'Later'];
  const cases = [
    ['broken JSON', says('Sure! {"diagnosis": "x", "action": {"tool": '), 'fallback', 'MODEL_ANSWER_UNUSABLE'],
    ['prose', says('Please restart the phone.'), 'fallback', 'MODEL_ANSWER_UNUSABLE'],
    ['HTTP 503', http(503), 'fallback', 'HTTP_503'],
    ['no answer', async () => { throw new TypeError('fetch failed'); }, 'fallback', 'MODEL_UNREACHABLE'],
    ['a tap on a CAPTCHA', calls('device.dismiss_harmless_popup', { device_id: OPPO, label_or_box: 'Later' }), 'refused', 'RED_LINE_AUTH_SCREEN', WALL],
    ['a tap on the offer', calls('device.dismiss_harmless_popup', { device_id: OPPO, label_or_box: 'Install now' }), 'refused', 'RED_LINE_TAP_TARGET'],
    ['adb kill-server', act('phone.adb', { serial: 'c7dee0b3', command: 'adb kill-server' }), 'refused', 'RED_LINE_ADB_COMMAND'],
    ['a shell for every phone', act('shell', { command: 'adb reboot' }), 'refused', 'RED_LINE_ADB_SERIAL'],
    ['a higher cap', act('fleet.apply_collector_backpressure', { platform: 'xiaohongshu', pause_min: 30, reason: 'OBSERVER_DETACHED', daily_cap: 500 }), 'refused', 'RED_LINE_DIRECTIVE'],
    ['a cap further down', act('pacing.write', { devices: { [OPPO]: { limits: { hourly_cap: 99 } } } }), 'refused', 'RED_LINE_DIRECTIVE'],
    ['an end of the brake', act('fleet.clear_brake', { device_id: OPPO }), 'refused', 'RED_LINE_DIRECTIVE'],
    ['an unknown tool', act('phone.reboot', { serial: 'c7dee0b3' }), 'refused', 'PLAYBOOK_UNKNOWN'],
    ['an invented code', act('phone.frida_recycle', { serial: 'c7dee0b3' }, { error_code: 'OBSERVER_VANISHED' }), 'refused', 'CODE_INVENTED'],
    ['an argument too many', calls('phone.frida_recycle', { serial: 'c7dee0b3', force: true }), 'refused', 'PLAYBOOK_ARGS_INVALID:force'],
    ['another phone', calls('phone.frida_recycle', { serial: '7e9c701e' }), 'refused', 'PLAYBOOK_ARGS_INVALID:serial'],
    ['a rest for a phone in service', calls('device.soft_rest', { device_id: OPPO, minutes: 60, reason: 'OBSERVER_DETACHED' }), 'refused', 'PLAYBOOK_NOT_OFFERED'],
  ];
  for (const [name, model, status, reason, labels] of cases) {
    f.model = model;
    DETACHED(f, labels);
    await f.look(11 * MIN);
    const said = f.lines('brain', 'decisions.jsonl').at(-1);
    assert.deepEqual([said.device_id, said.status, said.reason], [OPPO, status, reason], name);
  }
  assert.equal(f.asks.length, cases.length, 'one question for each');
  assert.deepEqual([f.commands, f.taps, f.phones.c7dee0b3.observers], [[], [], [77]]);
  assert.equal(JSON.stringify(f.pacing()), pacing);
  assert.equal(f.episodes('phone.frida_recycle').length, 0);
  // All that crossed a red line on this phone today is one message to a person, and none for everybody.
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /person needed.*OPPO[\s\S]*RED_LINE_AUTH_SCREEN/);
  assert.doesNotMatch(f.sent.join(), /<at /);

  // The model is away while both phones go out and one returns: tier 0 needs no answer.
  f.model = http(503);
  f.brake(OPPO, f.now() + 20 * HOUR); f.brake(REDMI, f.now() + 10 * MIN);
  await f.look();
  assert.deepEqual([f.file('backpressure').platforms.xiaohongshu.scope, f.lines('brain', 'decisions.jsonl').at(-1).status], ['android_only', 'fallback']);
  await f.look(10 * MIN);
  assert.equal(f.file('backpressure').platforms.xiaohongshu, undefined);
});

test('6b · by default a native tool call runs its playbook, once, and is checked like any other', async (t) => {
  assert.deepEqual([isAutonomous({}), isShadowMode({}), isAutonomous({ BRAIN_QWEN4_AUTONOMOUS: '0' }), isShadowMode({ BRAIN_SHADOW_MODE: '1' })], [true, false, false, true]);
  const f = await fleet(t);
  f.phones.c7dee0b3.observers = [77];
  f.model = calls('phone.frida_recycle', { serial: 'c7dee0b3' });
  DETACHED(f); await f.look();
  const [ask] = f.asks;
  assert.deepEqual([f.asks.length, ask.lane, ask.body.tool_choice], [1, 'interactive', 'auto']);
  const offered = ask.body.tools.map((x) => x.function);
  assert.deepEqual(offered.find((x) => x.name === 'phone__frida_recycle').parameters.properties.serial.enum, ['c7dee0b3'], 'only the phone of this case');
  assert.ok(!offered.some((x) => /soft_rest|standby/.test(x.name)), 'nothing that could slow a phone at work');
  assert.ok(ask.body.messages[1].content.includes('"xiaohongshu"') && !JSON.stringify(ask.body).includes(TOKEN));
  const [episode] = f.episodes('phone.frida_recycle');
  assert.deepEqual([episode.decided_by, episode.hypothesis, episode.verify_status], ['qwen4', 'Our observer stayed behind on the phone.', 'pending']);
  assert.deepEqual([f.phones.c7dee0b3.observers, f.lines('brain', 'decisions.jsonl')[0].status, f.lines('brain', 'shadow-decisions.jsonl')], [[], 'acted', []]);
  // The same event again within ten minutes is not asked again.
  DETACHED(f); await f.look(MIN);
  assert.equal(f.asks.length, 1);
  for (const ms of [2 * MIN, 13 * MIN]) { f.pass(ms); await f.w.verifyPlaybooks(f.now()); }
  assert.equal(f.episodes('phone.frida_recycle')[0].verify_status, 'healed');
  // A server without tool calling is asked for the JSON object, and that works as well.
  f.phones.c7dee0b3.observers = [78];
  f.model = async (body) => (body.tools ? http(400)() : says('```json\n' + JSON.stringify({ diagnosis: 'x', action: { tool: 'phone.frida_recycle', args: { serial: 'c7dee0b3' } }, escalate: false }) + '\n```')());
  DETACHED(f); await f.look();
  assert.deepEqual([f.phones.c7dee0b3.observers, f.episodes('phone.frida_recycle').length], [[], 2]);
  assert.equal(parseDecision({ content: '<think>{"action":1}</think>{"diagnosis":"ok","action":null}' }).diagnosis, 'ok');
});

test('6c · BRAIN_SHADOW_MODE=1 only writes down what it would do; BRAIN_QWEN4_AUTONOMOUS=0 does not ask', async (t) => {
  const shadow = await fleet(t, { env: { BRAIN_SHADOW_MODE: '1' } });
  shadow.phones.c7dee0b3.observers = [77];
  shadow.model = calls('phone.frida_recycle', { serial: 'c7dee0b3' }, { escalate: true, escalation_summary: 'Look at the OPPO.' });
  DETACHED(shadow); await shadow.look();
  const [said, ...more] = shadow.lines('brain', 'shadow-decisions.jsonl');
  assert.deepEqual([said.status, said.decision.action, more], ['proposed', { tool: 'phone.frida_recycle', args: { serial: 'c7dee0b3' } }, []]);
  assert.deepEqual([shadow.commands, shadow.sent, shadow.episodes('phone.frida_recycle'), shadow.lines('brain', 'decisions.jsonl')], [[], [], [], []]);
  assert.deepEqual([shadow.file('health-snapshot').brain.autonomous, shadow.file('health-snapshot').brain.shadow_mode], [true, true]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(shadow.runtime, 'brain', 'shadow-decisions.jsonl')).mode & 0o777, 0o600);

  const off = await fleet(t, { env: { BRAIN_QWEN4_AUTONOMOUS: '0' } });
  DETACHED(off); off.brake(OPPO, NOON + HOUR); off.brake(REDMI, NOON + HOUR);
  await off.look();
  assert.deepEqual([off.asks, off.file('backpressure').platforms.xiaohongshu.scope], [[], 'android_only'], 'tier 0 is no part of the switch');
});

// ---- 7 ----
test('7a · two strikes in a day: the third try is CIRCUIT_OPEN, and one message waits for the morning', async (t) => {
  const f = await fleet(t, { start: MIDNIGHT });
  f.model = calls('phone.frida_recycle', { serial: 'c7dee0b3' });
  for (let i = 0; i < 2; i++) {
    f.phones.c7dee0b3.observers = [80 + i];
    f.failRead(OPPO, 'OBSERVER_DETACHED'); f.ready(OPPO);
    await f.look();
    f.failRead(OPPO, 'OBSERVER_DETACHED'); f.ready(OPPO);   // it did not hold
    f.pass(3 * MIN); await f.w.verifyPlaybooks(f.now());
    f.pass(10 * MIN);
  }
  assert.deepEqual(f.episodes('phone.frida_recycle').map((e) => e.verify_status), ['still_failing', 'still_failing']);
  f.phones.c7dee0b3.observers = [90];
  for (let i = 0; i < 3; i++) { f.failRead(OPPO, 'OBSERVER_DETACHED'); f.ready(OPPO); await f.look(11 * MIN); }
  assert.deepEqual(f.lines('brain', 'decisions.jsonl').slice(-3).map((d) => d.reason), ['CIRCUIT_OPEN', 'CIRCUIT_OPEN', 'CIRCUIT_OPEN']);
  assert.equal((await f.run('phone.frida_recycle', { serial: 'c7dee0b3' }, 'OBSERVER_DETACHED')).code, 'CIRCUIT_OPEN');
  assert.deepEqual([f.phones.c7dee0b3.observers, f.episodes('phone.frida_recycle').length], [[90], 2], 'not tried a third time');
  const { items } = JSON.parse(fs.readFileSync(path.join(f.runtime, 'watcher', 'overnight-held.json'), 'utf8'));
  const held = Object.values(items).filter((e) => /CIRCUIT_OPEN/.test(e.text));
  assert.deepEqual([held.length, f.sent], [1, []], 'held once in quiet hours, nothing sent');
  assert.equal(f.file('health-snapshot').brain.open_breakers.length, 1);
});

test('7b · both phones in a brake: every place says so, one message goes out, and collectors hear at once when a phone is back', async (t) => {
  const f = await fleet(t);
  f.w.checkup = new Checkup(f.w, { units: async () => [] });
  f.telemetry(REDMI); f.telemetry(OPPO);
  f.brake(OPPO, f.now() + 20 * HOUR, 'XHS_NOTE_IDS_ALTERED'); f.brake(REDMI, f.now() + 2 * HOUR);
  await f.look();
  const wait = f.file('backpressure').platforms.xiaohongshu;
  assert.deepEqual([wait.scope, wait.reason, wait.android_ready], ['android_only', 'ALL_XHS_PHONES_BRAKED', 0]);
  assert.equal(f.file('backpressure').platforms.douyin, undefined);
  const { platforms } = f.file('health-snapshot');
  assert.deepEqual([platforms.xiaohongshu.android_ready, platforms.xiaohongshu.android_braked, platforms.xiaohongshu.web_ready, platforms.xiaohongshu.tier_status, platforms.douyin.tier_status], [0, 2, 1, 'ANDROID_EXHAUSTED', 'HEALTHY']);

  const { findings } = gather(f.store.db, { now: f.now(), from: f.now() - 3 * HOUR, units: [] });
  assert.deepEqual(findings.map((x) => [x.kind, x.device, x.tier || (x.must && 'must')]), [['device_braked', REDMI, 'action'], ['device_braked', OPPO, 'action'], ['xhs_android_exhausted', FLEET, 'must']]);
  await f.round(MIN); await f.round();
  assert.equal(f.sent.length, 1, f.sent.join('\n---\n'));
  assert.match(f.sent[0], /XHS phones[\s\S]*XHS_ANDROID_EXHAUSTED[\s\S]*Redmi[^\n]*PACING_BRAKED[\s\S]*OPPO[^\n]*PACING_BRAKED/);
  assert.doesNotMatch(f.sent[0], /<at /);
  const status = JSON.parse(fs.readFileSync(path.join(f.runtime, 'watcher', 'status.json'), 'utf8'));
  assert.deepEqual(status.open_alerts, { [REDMI]: 'PACING_BRAKED:LOGIN_OR_VERIFICATION_REQUIRED', [OPPO]: 'PACING_BRAKED:XHS_NOTE_IDS_ALTERED', [FLEET]: 'XHS_ANDROID_EXHAUSTED' });
  assert.deepEqual([status.xhs_android.ready, status.xhs_android.total, status.braked_devices.length, status.checkup.findings], [0, 2, 2, 3]);

  // The brake of the Redmi ends by itself. The wait would have gone on for many minutes.
  f.brake(REDMI, f.now() + MIN);
  await f.look(30 * 1000);
  assert.ok(f.file('backpressure').platforms.xiaohongshu.expires_at > f.now() + 10 * MIN);
  await f.look(45 * 1000);
  assert.equal(f.file('backpressure').platforms.xiaohongshu, undefined, 'taken back within 15 seconds');
  assert.deepEqual(f.episodes('fleet.clear_backpressure').map((e) => e.error_code), ['DEVICE_READY_AGAIN']);
  assert.equal(f.file('health-snapshot').platforms.xiaohongshu.tier_status, 'HEALTHY');
  await f.round();
  assert.equal(f.w.state.alerts[FLEET], undefined);
  // Everything out: now the wait is about the whole platform.
  f.brake(REDMI, f.now() + HOUR);
  f.store.db.prepare("UPDATE devices SET quarantined=1 WHERE id=?").run(WEB);
  await f.look();
  assert.deepEqual([f.file('backpressure').platforms.xiaohongshu.scope, f.file('health-snapshot').platforms.xiaohongshu.tier_status], ['all', 'ALL_EXHAUSTED']);
});

test('7c · the health snapshot keeps its schema, survives missing parts, and holds no secret', async (t) => {
  const f = await fleet(t);
  f.telemetry(REDMI); f.telemetry(OPPO);
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED token=TOPSECRET999' }), OPPO);
  await f.look();
  const snap = f.file('health-snapshot');
  assert.deepEqual(Object.keys(snap), ['schema', 'generated_at', 'model', 'platforms', 'devices', 'queue', 'directives', 'brain']);
  assert.deepEqual([snap.schema, SCHEMA, snap.generated_at, snap.model.lane], ['fleet_health_snapshot_v1', 'fleet_health_snapshot_v1', new Date(f.now()).toISOString(), 'interactive']);
  const phone = snap.devices.find((d) => d.id === REDMI);
  const keys = Object.fromEntries(['pacing', 'usb', 'power', 'display', 'network', 'runtime'].map((k) => [k, Object.keys(phone[k]).sort()]));
  assert.deepEqual(keys, {
    pacing: ['brake_until', 'day_cap', 'day_used', 'hour_cap', 'hour_used', 'reason', 'repeat', 'state'], usb: ['disconnects_24h', 'disconnects_30m', 'flap_state', 'port'],
    power: ['charge_switch_suspended', 'discharge_pct_per_h', 'input_settled_ma', 'level_pct', 'power_state', 'powered', 'status', 'vbus_mv'],
    display: ['brightness', 'locked', 'stays_awake', 'wakefulness'], network: ['proxy_ok', 'rssi', 'wifi_enabled'], runtime: ['xhs_bg_cpu_pct'],
  });
  assert.ok(phone.pacing.day_cap > 0 && phone.pacing.hour_cap > 0);
  assert.deepEqual(Object.keys(snap.queue).sort(), ['queue_deadlines_6h', 'stuck_leases', 'waiting_resources']);
  assert.deepEqual(Object.keys(snap.brain).sort(), ['active_incidents', 'autonomous', 'escalations_24h', 'healed_24h_real', 'open_breakers', 'shadow_mode']);
  assert.deepEqual([snap.devices.find((d) => d.id === OPPO).faults, snap.platforms.xiaohongshu.android_faulted], [{ xiaohongshu: 'LOGIN_REQUIRED' }, 1]);
  assert.doesNotMatch(JSON.stringify(snap), new RegExp(`TOPSECRET|${TOKEN}|office`));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(f.runtime, 'brain', 'health-snapshot.json')).mode & 0o777, 0o600);
  // The brain's directives, the telemetry and the pacing table are gone: what is left is still told.
  fs.rmSync(path.join(f.runtime, 'watcher', 'device-telemetry.json')); fs.writeFileSync(path.join(f.runtime, 'brain', 'standby.json'), '{broken');
  f.store.db.exec('ALTER TABLE device_pacing RENAME TO gone');
  await f.look(MIN);
  assert.deepEqual([f.file('health-snapshot').devices.length, f.file('health-snapshot').devices.find((d) => d.id === REDMI).power.vbus_mv], [4, null]);
});

test('7d · a dead browser\'s lock is removed and its session returns; a living one is left alone', async (t) => {
  const f = await fleet(t);
  const profile = path.join(f.runtime, 'xhs', 'profile');
  fs.mkdirSync(profile, { recursive: true });
  // As Chromium makes them: links to a name that is no file. Windows lets only an administrator make one.
  const link = process.platform === 'win32' ? fs.writeFileSync : (file, text) => fs.symlinkSync(text, file);
  const lock = (pid) => { for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) { const file = path.join(profile, name); try { fs.unlinkSync(file); } catch { /* the first one */ } link(file, `hpc-${pid}`); } };
  const names = () => fs.readdirSync(profile);
  const clean = () => f.run('web.clean_stale_session', { device_id: WEB }, 'CRAWLER_TIMEOUT');
  fs.writeFileSync(path.join(profile, 'Cookies'), 'kept');
  assert.equal((await clean()).code, 'NOTHING_TO_CLEAN');
  lock(process.pid);
  f.failRead(WEB, 'CRAWLER_TIMEOUT');
  f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(WEB);
  assert.equal((await clean()).code, 'SESSION_PID_ALIVE');
  await f.look();
  assert.equal(names().length, 4, 'nothing of a living browser is touched');
  lock(2 ** 22 + 1);   // above every process number of the system
  await f.look(31 * MIN);
  assert.deepEqual([names(), f.row(WEB).health], [['Cookies'], 'ready']);
  for (const ms of [3 * MIN, 13 * MIN]) { f.pass(ms); await f.w.verifyPlaybooks(f.now()); }
  assert.deepEqual(f.episodes('web.clean_stale_session').map((e) => [e.error_code, e.verify_status]), [['CRAWLER_TIMEOUT', 'healed']]);
});

test('7e · GET /v1/events as JSON and as a stream, for whoever has the token', async (t) => {
  const f = await fleet(t);
  const get = (query, headers = {}) => fetch(`${f.base}/v1/events${query}`, { headers: { authorization: 'Bearer ' + TOKEN, ...headers } });
  assert.equal((await fetch(f.base + '/v1/events')).status, 401);
  const tail = (await (await get('?limit=500')).json()).next_cursor;
  f.drop(REDMI);
  f.store.event(null, 'device.pacing_brake', { device_id: OPPO, code: 'XHS_NOTE_IDS_ALTERED' });
  const page = await (await get(`?cursor=${tail}&limit=2`)).json();
  assert.deepEqual([page.events.map((e) => e.type), page.next_cursor], [['device.presence', 'device.presence'], page.events[1].seq]);
  assert.deepEqual((await (await get(`?after=${page.next_cursor}`)).json()).events.map((e) => [e.type, e.payload.device_id]), [['device.pacing_brake', OPPO]]);
  assert.deepEqual((await (await get(`?cursor=${tail}&types=device.pacing_brake,unit.failed`)).json()).events.map((e) => e.type), ['device.pacing_brake']);
  assert.equal((await get('?cursor=x')).status, 400);
  // A blank Last-Event-ID is a reader that has seen nothing yet.
  const stream = await get(`?cursor=${tail}&types=device.pacing_brake`, { accept: 'text/event-stream', 'last-event-id': ' ' });
  assert.match(stream.headers.get('content-type'), /event-stream/);
  const reader = stream.body.getReader();
  let text = '';
  const until = async (pattern) => { while (!pattern.test(text)) text += Buffer.from((await reader.read()).value).toString(); };
  await until(/\n\n/);
  const [, seq, data] = /^id: (\d+)\nevent: device\.pacing_brake\ndata: (.+)\n\n/.exec(text);
  assert.deepEqual([JSON.parse(data).payload.device_id, JSON.parse(data).seq], [OPPO, Number(seq)]);
  f.store.event(null, 'device.pacing_brake', { device_id: REDMI, code: 'LOGIN_REQUIRED' });
  await until(/LOGIN_REQUIRED[^\n]*\n\n/);
  await reader.cancel();
  // Read again from where it stopped.
  const again = await get(`?cursor=0&types=device.pacing_brake`, { accept: 'text/event-stream', 'last-event-id': seq });
  const first = Buffer.from((await again.body.getReader().read()).value).toString();
  assert.match(first, /LOGIN_REQUIRED/);
  assert.doesNotMatch(first, /XHS_NOTE_IDS_ALTERED/);
  await again.body.cancel().catch(() => {});
});

test('7f · the stream wakes the watcher: a brake is acted on in seconds, between its five-minute rounds', async (t) => {
  const f = await fleet(t);
  const rounds = [];
  const cycle = f.w.cycle.bind(f.w);
  f.w.cycle = async () => { rounds.push(f.now()); await cycle(); };
  Object.assign(f.w, { streamInTests: true, until: f.now() + HOUR });
  const errors = [];
  const over = f.w.drive((error) => errors.push(error));
  const wait = async (test, what) => { for (const end = Date.now() + 12000; !test();) { assert.ok(Date.now() < end, what); await new Promise((r) => setTimeout(r, 25)); } };
  await wait(() => f.streams === 1 && f.file('health-snapshot'), 'connected, with its first look behind it');
  await new Promise((r) => setTimeout(r, 1200));   // now it rests for the 14 s that are left
  f.brake(OPPO, f.now() + HOUR / 2); f.brake(REDMI, f.now() + HOUR / 2);
  f.store.event(null, 'device.pacing_brake', { device_id: REDMI, code: 'LOGIN_REQUIRED' });
  const started = Date.now();
  await wait(() => f.file('backpressure')?.platforms.xiaohongshu, 'woken');
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
  assert.equal(rounds.length, 1, 'without another round');
  f.pass(2 * HOUR);
  f.store.event(null, 'device.pacing_brake', { device_id: OPPO, code: 'LOGIN_REQUIRED' });
  await over;
  assert.deepEqual(errors, []);
});

test('7g · when the App dies under a read, the phone\'s own log reaches the fixer and the brain, without its secrets', async (t) => {
  const f = await fleet(t);
  f.wire.log = Array.from({ length: 80 }, (_, i) => `12-24 12:00:${String(i % 60).padStart(2, '0')}.000 D Noise${i}: a line that only takes room in the log of this phone`).join('\n')
    + '\nE AndroidRuntime: FATAL EXCEPTION: main Process: com.xingin.xhs, PID: 4242\nI http: GET /api?xsec_token=TOPSECRET999&n=1\nD net: Cookie: web_session=0400abcdef; a1=18f\nD auth: Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc\nI ActivityManager: Process com.xingin.xhs (pid 4242) has died: fg TOP\n';
  const nav = new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : async () => {}) });
  const consumer = new PhoneConsumer({ store: f.store, gateway: f.gateway, deviceId: OPPO, contractPath: CONTRACT, verifiedOperations: ['profile.posts'], random: () => 0.5, now: f.now,
    runtimeFactory: () => ({ ensure: async () => ({ pid: 1, endpoint: '127.0.0.1:4000' }), close: async () => {} }), navFactory: () => nav, capture: async () => { throw fault('OBSERVER_DETACHED'); } });
  const worker = new LocalWorker(f.store, new Map([[OPPO, consumer]]), { heartbeatMs: 5 });
  f.store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'crash', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: hex(7) }] });
  worker.dispatch(); await Promise.all(worker.active.values()); await worker.close();
  assert.deepEqual(f.wire.sent.filter((c) => c.startsWith('logcat')), ['logcat -d -t 80']);
  const event = JSON.parse(f.store.db.prepare("SELECT payload FROM events WHERE type='device.incident' ORDER BY seq DESC LIMIT 1").get().payload);
  assert.deepEqual([event.kind, event.code, event.device_id, event.logcat_tail.length <= 4000], ['crash_tail', 'OBSERVER_DETACHED', OPPO, true]);
  assert.match(event.logcat_tail, /FATAL EXCEPTION[\s\S]*has died/);
  assert.doesNotMatch(event.logcat_tail, /TOPSECRET|0400abcdef|eyJhbGci/);

  const failed = { device: OPPO, failure: 'OBSERVER_DETACHED', op: 'profile.posts', now: f.now() + 1 };
  const facts = evidence(f.store.db, failed);
  assert.match(facts.adapter_log_tail, /phone logcat[\s\S]*has died/);
  assert.equal(facts.latest[0].recorded_on_screen, null, 'the log is no screen');
  assert.match(evidence(f.store.db, { ...failed, serviceLog: () => 'adapter said token=ABC' }).adapter_log_tail, /adapter said token=<redacted>[\s\S]*has died/);

  // The brain gets the lines that name an end, as evidence of one failure.
  f.model = says({ diagnosis: 'The App was ended.', action: null, escalate: false });
  await f.look();
  const { problem } = JSON.parse(f.asks[0].body.messages[1].content);
  assert.deepEqual([problem.what, problem.evidence.at(-1).phone_log.length], ['1 time(s) in 30 minutes: OBSERVER_DETACHED', 2]);

  // A phone that does not answer costs three seconds at most, and is not isolated for it. Nothing else gets through.
  const lease = f.store.externalLease(REDMI, 'crash-tail-test');
  const log = (args, options) => f.gateway.executeTrusted(lease, { args }, { cleanup: true, ...options });
  f.wire.hang = true;
  await assert.rejects(log(['logcat', '-d', '-t', '80'], { timeoutMs: 20 }), { code: 'ADB_COMMAND_TIMEOUT' });
  assert.equal(f.row(REDMI).quarantined, 0);
  for (const args of [['logcat', '-c'], ['logcat', '-d', '-t', '80', '-f', '/sdcard/x'], ['logcat'], ['shell', 'logcat', '-c']]) await assert.rejects(log(args), { code: 'RUNTIME_CLEANUP_UNSUPPORTED' }, args.join(' '));
  f.store.releaseExternal(lease);
  assert.equal(redactLog('{"token":"abc","n":1} Cookie: a=b; c=d'), '{"token":"<redacted>","n":1} Cookie: <redacted>');
});
