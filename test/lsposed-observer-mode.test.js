'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');

const { resolvePhoneObserverMode, LSPOSED_DEFAULT_PORT } = require('../adapters/xhs-phone/observer_mode');
const { PhoneRuntime } = require('../adapters/xhs-phone/runtime');
const { ObserverHost } = require('../adapters/xhs-phone/capture');
const { PhoneConsumer } = require('../adapters/xhs-phone/consumer');
const { phoneConfig, registerMultiPlatformPhones } = require('../service/phone_adapters');

const CONTRACT_PATH = path.resolve(__dirname, '../contracts/xhs-app-9.51.0.json');

test('resolvePhoneObserverMode resolves defaults, global, per-serial overrides, and rejects invalid values', () => {
  assert.equal(LSPOSED_DEFAULT_PORT, 27044);
  assert.equal(resolvePhoneObserverMode('7e9c701e', {}), 'frida');
  assert.equal(resolvePhoneObserverMode('7e9c701e', { CRAWLER_PHONE_OBSERVER: 'lsposed' }), 'lsposed');
  assert.equal(resolvePhoneObserverMode('7e9c701e', { CRAWLER_PHONE_OBSERVER: 'FRIDA' }), 'frida');

  const dualEnv = {
    CRAWLER_PHONE_OBSERVER: 'frida',
    CRAWLER_PHONE_OBSERVER_DEVICES: '7e9c701e:lsposed, c7dee0b3:frida, 192.168.1.5:5555:lsposed',
  };
  assert.equal(resolvePhoneObserverMode('7e9c701e', dualEnv), 'lsposed');
  assert.equal(resolvePhoneObserverMode('c7dee0b3', dualEnv), 'frida');
  assert.equal(resolvePhoneObserverMode('192.168.1.5:5555', dualEnv), 'lsposed');
  assert.equal(resolvePhoneObserverMode('other-serial', dualEnv), 'frida');

  assert.throws(() => resolvePhoneObserverMode('7e9c701e', { CRAWLER_PHONE_OBSERVER: 'invalid' }), { code: 'INVALID_OBSERVER_MODE' });
  assert.throws(() => resolvePhoneObserverMode('7e9c701e', { CRAWLER_PHONE_OBSERVER_DEVICES: '7e9c701e:bogus' }), { code: 'INVALID_OBSERVER_MODE' });
  assert.throws(() => resolvePhoneObserverMode('7e9c701e', { CRAWLER_PHONE_OBSERVER_DEVICES: '7e9c701e' }), { code: 'INVALID_OBSERVER_MODE' });
  assert.throws(() => resolvePhoneObserverMode('7e9c701e', { CRAWLER_PHONE_OBSERVER_DEVICES: ':lsposed' }), { code: 'INVALID_OBSERVER_MODE' });
});

function lsposedRuntimeFixture({ version = '9.51.0', appPid = '777', state = { forward: null, ownedServer: null } } = {}) {
  const calls = [];
  const runtimeState = { version, appPid, forward: false };
  const sha = 'a'.repeat(64);
  const adb = {
    serial: '7e9c701e',
    devices: async () => [{ serial: '7e9c701e', state: 'device' }],
    wait: async () => {},
    shell: async (...args) => {
      calls.push(args);
      if (args[0] === 'pidof') return args[1] === 'com.xingin.xhs' ? runtimeState.appPid : '';
      if (args[0] === 'dumpsys' && args[1] === 'package') return 'versionName=' + runtimeState.version;
      if (args[0] === 'dumpsys') {
        return `mResumedActivity: ActivityRecord{abc u0 com.xingin.xhs/.Main}\n * Hist #0: ActivityRecord{abc u0 com.xingin.xhs/.Main}\n app=ProcessRecord{xyz ${runtimeState.appPid}:com.xingin.xhs/u0}`;
      }
      if (args[0] === 'pm') return 'package:/data/app/~~pkg==/base.apk';
      if (args[0] === 'cat') return 'com.xingin.xhs\0';
      return '';
    },
    command: async (args) => {
      calls.push(args);
      if (args[0] === 'forward') {
        if (args[1] === 'tcp:0') {
          runtimeState.forward = true;
          return '42044';
        }
        if (args[1] === '--list') return runtimeState.forward ? '7e9c701e tcp:42044 tcp:27044' : '';
        if (args[1] === '--remove') {
          runtimeState.forward = false;
          return '';
        }
      }
      if ((args[3] || '').includes('sha256sum')) return sha + ' /data/app/~~pkg==/base.apk';
      return '';
    },
  };
  let clock = 0;
  const runtime = new PhoneRuntime(adb, {
    observerMode: 'lsposed',
    now: () => (clock += 1000),
    contract: { package: 'com.xingin.xhs', version: '9.51.0', apk_sha256: sha },
    state,
  });
  return { runtime, calls, runtimeState };
}

test('PhoneRuntime in lsposed mode skips frida-server, defaults port 27044, requires no binary/sha256, and owns forward', async () => {
  const sharedState = { forward: null, ownedServer: { pid: '900', start: '12345' } };
  const { runtime, calls } = lsposedRuntimeFixture({ state: sharedState });
  assert.equal(runtime.observerMode, 'lsposed');
  assert.equal(runtime.devicePort, 27044);
  assert.equal(await runtime.ensureServer(), null);

  const session = await runtime.prepare();
  assert.equal(session.pid, 777);
  assert.equal(session.endpoint, '127.0.0.1:42044');
  assert.equal(sharedState.forward, 42044);

  // Never pushes, chmods, checks frida pidof, or launches frida-server.
  assert.ok(!calls.some((a) => a[0] === 'push'));
  assert.ok(!calls.some((a) => String(a[3] || '').includes('chmod') || String(a[3] || '').includes('frida')));
  assert.ok(calls.some((a) => a[0] === 'forward' && a[1] === 'tcp:0' && a[2] === 'tcp:27044'));

  // close() removes forward but NEVER kills any server even if stale ownedServer existed.
  await runtime.close();
  assert.equal(sharedState.forward, null);
  assert.ok(calls.some((a) => a[0] === 'forward' && a[1] === '--remove' && a[2] === 'tcp:42044'));
  assert.ok(!calls.some((a) => String(a[3] || '').includes('kill')));
});

test('PhoneRuntime in lsposed mode still enforces XHS app version contract and rejects invalid observerMode', async () => {
  const { runtime, calls } = lsposedRuntimeFixture({ version: '0.0.0' });
  await assert.rejects(runtime.ensure(), { code: 'APP_VERSION_MISMATCH' });
  assert.ok(!calls.some((a) => a[0] === 'forward'));

  assert.throws(
    () => new PhoneRuntime({ serial: 's' }, { observerMode: 'nope', contract: { package: 'com.xingin.xhs', version: '9.51.0' } }),
    { code: 'INVALID_OBSERVER_MODE' },
  );
  // Frida mode still enforces sha256 and port 27043.
  assert.throws(
    () => new PhoneRuntime({ serial: 's' }, { observerMode: 'frida', contract: { package: 'com.xingin.xhs', version: '9.51.0' } }),
    { code: 'INVALID_RUNTIME_CONFIG' },
  );
});

test('ObserverHost spawns lsposed_host.py in lsposed mode and observer_host.py in frida mode', async () => {
  const makeHost = (observerMode) => {
    const spawned = [];
    const spawnProcess = (_python, args) => {
      const child = new EventEmitter();
      child.args = args;
      child.stdout = new PassThrough();
      child.killed = false;
      const out = (v) => setImmediate(() => child.stdout.write(JSON.stringify(v) + '\n'));
      child.kill = () => {
        if (!child.killed) {
          child.killed = true;
          setImmediate(() => child.emit('close', null));
        }
        return true;
      };
      child.stdin = new Writable({
        write(data, _e, cb) {
          for (const line of String(data).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.operation) out({ event: 'perform_action' });
            else if (msg.action) out({ event: 'result', result: { operation: 'search', status: 200, response: { ok: 1 }, request: { path: '/s' } } });
          }
          cb();
        },
      });
      spawned.push(child);
      out({ event: 'host_ready', pid: 123 });
      return child;
    };
    return { spawned, host: new ObserverHost({ python: 'py', contractPath: 'c.json', observerMode, spawnProcess, startTimeoutMs: 500 }) };
  };

  const frida = makeHost('frida');
  await frida.host.capture({ endpoint: '127.0.0.1:41000', pid: 123, operation: 'search', values: {}, guard: () => {}, trigger: async () => {} });
  assert.ok(frida.spawned[0].args.some((a) => a.endsWith('observer_host.py')));
  await frida.host.close();

  const lsposed = makeHost('lsposed');
  const res = await lsposed.host.capture({ endpoint: '127.0.0.1:42044', pid: 123, operation: 'search', values: {}, guard: () => {}, trigger: async () => {} });
  assert.equal(res.response.ok, 1);
  assert.ok(lsposed.spawned[0].args.some((a) => a.endsWith('lsposed_host.py')));
  await lsposed.host.close();

  assert.throws(() => new ObserverHost({ python: 'py', contractPath: 'c.json', observerMode: 'bad' }), { code: 'INVALID_OBSERVER_MODE' });
});

test('PhoneConsumer and registerMultiPlatformPhones wire dual observer mode per serial and allow lsposed-only config without frida binary', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsposed-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgFile = path.join(dir, 'phone-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    python: 'python3',
    contractPath: CONTRACT_PATH,
    devices: [{ serial: '7e9c701e', operations: ['post.detail'] }],
  }));

  // Without lsposed mode, missing binary/sha256 still fails.
  assert.throws(
    () => phoneConfig({ CRAWLER_PHONE_ENABLED: '1', CRAWLER_PHONE_CONFIG_FILE: cfgFile }),
    { code: 'INVALID_PHONE_RUNTIME_CONFIG' },
  );
  // Pure lsposed XHS-only config succeeds without binary/sha256!
  const lspCfg = phoneConfig({
    CRAWLER_PHONE_ENABLED: '1',
    CRAWLER_PHONE_CONFIG_FILE: cfgFile,
    CRAWLER_PHONE_OBSERVER_DEVICES: '7e9c701e:lsposed',
  });
  assert.equal(lspCfg.devices.length, 1);

  // Dual-device registration wires 7e9c701e -> lsposed and c7dee0b3 -> frida.
  const devices = [
    { id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e' },
    { id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3' },
  ];
  const store = { devices: () => devices, register: () => {} };
  const adapters = new Map();
  registerMultiPlatformPhones({
    store,
    gateway: {},
    adapters,
    config: {
      python: 'python3',
      binary: __filename,
      sha256: '0'.repeat(64),
      contractPath: CONTRACT_PATH,
      devices: [
        { serial: '7e9c701e', operations: ['post.detail'] },
        { serial: 'c7dee0b3', operations: ['post.detail'] },
      ],
    },
    env: { CRAWLER_PHONE_OBSERVER_DEVICES: '7e9c701e:lsposed,c7dee0b3:frida' },
  });

  const redmi = adapters.get('android:7e9c701e');
  const oppo = adapters.get('android:c7dee0b3');
  assert.ok(redmi instanceof PhoneConsumer);
  assert.ok(oppo instanceof PhoneConsumer);
  assert.equal(redmi.observerMode, 'lsposed');
  assert.equal(redmi.observer.observerMode, 'lsposed');
  assert.ok(redmi.observer.scriptPath.endsWith('lsposed_host.py'));
  assert.equal(redmi.runtimeFactory({ serial: '7e9c701e' }, { serial: '7e9c701e' }).devicePort, 27044);

  assert.equal(oppo.observerMode, 'frida');
  assert.equal(oppo.observer.observerMode, 'frida');
  assert.ok(oppo.observer.scriptPath.endsWith('observer_host.py'));
  assert.equal(oppo.runtimeFactory({ serial: 'c7dee0b3' }, { serial: 'c7dee0b3' }).devicePort, 27043);
});

test('Android LSPosed observer module layout, loopback-only bind, and LOC guardrails hold', () => {
  const modRoot = path.resolve(__dirname, '../android/lsposed-observer');
  const manifest = fs.readFileSync(path.join(modRoot, 'AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /package="top\.pcdtech\.ucc\.observer"/);
  assert.match(manifest, /xposedmodule/);
  assert.match(manifest, /xposedminversion.*93/);

  const arrays = fs.readFileSync(path.join(modRoot, 'res/values/arrays.xml'), 'utf8');
  assert.match(arrays, /<item>com\.xingin\.xhs<\/item>/);
  assert.equal(fs.readFileSync(path.join(modRoot, 'assets/xposed_init'), 'utf8').trim(), 'top.pcdtech.ucc.observer.XhsPassiveObserver');

  const srcDir = path.join(modRoot, 'src/top/pcdtech/ucc/observer');
  const javaFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith('.java')).sort();
  assert.deepEqual(javaFiles, ['LoopbackRpcServer.java', 'Redactor.java', 'XhsPassiveObserver.java']);
  let totalLoc = 0;
  for (const file of javaFiles) {
    const content = fs.readFileSync(path.join(srcDir, file), 'utf8');
    totalLoc += content.trimEnd().split('\n').length;
    assert.ok(!content.includes('0.0.0.0'), `${file} must never bind 0.0.0.0`);
  }
  assert.ok(totalLoc < 600, `Expected total Java LOC < 600, got ${totalLoc}`);
  const redSrc = fs.readFileSync(path.join(srcDir, 'Redactor.java'), 'utf8');
  assert.match(redSrc, /isStrictJson\(/);
  assert.match(redSrc, /unescapeSlashes\(/);
  assert.match(redSrc, /setAccessible\(true\)/);
  const rpcSrc = fs.readFileSync(path.join(srcDir, 'LoopbackRpcServer.java'), 'utf8');
  assert.match(rpcSrc, /InetAddress\.getByName\("127\.0\.0\.1"\)/);
  assert.match(rpcSrc, /PORT = 27044/);
  assert.match(rpcSrc, /adoptClient\(/);
  assert.match(rpcSrc, /readBoundedLine\(/);
  assert.match(rpcSrc, /MAX_RPC_LINE_BYTES/);
  assert.match(rpcSrc, /MAX_OUT_EVENT_BYTES/);
});
