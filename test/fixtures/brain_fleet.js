'use strict';
// A fleet for the tests of the brain: the real queue database, pacer, gateway, service and watcher. Only adb, Feishu, the
// model and the XHS App are made up. Nothing leaves this machine.
process.env.ENABLE_TIKHUB_NETWORK = '0';
process.env.ENABLE_LLM_NETWORK = '0';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Store } = require('../../service/store');
const { DeviceModes } = require('../../service/device_modes');
const { DeviceGateway } = require('../../service/device_gateway');
const { Pacer, loadProfile } = require('../../service/pacer');
const { createServer } = require('../../service/server');
const { Watcher } = require('../../tools/watcher/watcher');
const { Guard } = require('../../tools/watcher/guard');
const { createHealer } = require('../../tools/watcher/self_heal');
const { SHELL } = require('../../tools/brain/red_lines');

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
const CONTRACT = path.resolve(__dirname, '../../contracts/xhs-app-9.51.0.json');
const hex = (n) => n.toString(16).padStart(24, '0');
const fault = (code) => Object.assign(new Error(code), { code, scope: 'device' });
const xml = (...rows) => `<hierarchy>${rows.map(([pkg, text]) => `<node package="${pkg}" text="${text}" class="android.widget.TextView" clickable="true" enabled="true" bounds="[100,800][980,900]"/>`).join('')}</hierarchy>`;

// ---- the model's answers ----
const reply = (message) => async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message }] }) });
const says = (answer) => reply({ content: typeof answer === 'string' ? answer : JSON.stringify(answer) });
// As vLLM gives a native call: the text of the message is empty, and all that was said is among the arguments.
const calls = (tool, args, more = {}) => reply({
  content: '',
  tool_calls: [{ id: 'call-1', type: 'function', function: { name: tool.replaceAll('.', '__'), arguments: JSON.stringify({ diagnosis: 'Our observer stayed behind on the phone.', root_cause_class: 'app_or_observer', confidence: 0.8, escalate: false, ...more, ...args }) } }],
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

module.exports = { MIN, HOUR, NOON, MIDNIGHT, OPPO, REDMI, SPARE, WEB, DOUYIN, FLEET, TOKEN, CONTRACT, hex, fault, xml, says, calls, http, fleet, touched, asked };
