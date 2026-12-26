'use strict';
// The post-control probe through the real DeviceGateway: which commands may reach a phone, and what a
// blocked, hanging or failed probe leaves behind. Its decisions on a screen: info-gap-post-control.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { createServer } = require('../service/server');
const { Pacer, loadProfile } = require('../service/pacer');
const { PROBE_OWNER } = require('../service/post_control_probe');

const TOKEN = 'info-gap-test-service-token-0123456789abcdef';
const REDMI = 'android:7e9c701e';

test('T9: real DeviceGateway + defaultAndroidProbe reads uiautomator XML read-only with 0 taps/intents', async (t) => {
  const { EventEmitter } = require('node:events');
  const { DeviceGateway } = require('../service/device_gateway');
  const executedArgs = [];
  let xmlToServe = '<hierarchy><node package="com.xingin.xhs" text="Security Restrictions" class="android.widget.TextView" clickable="false" enabled="true" bounds="[100,800][980,900]"/><node package="com.xingin.xhs" text="Account abnormal. Switch account and retry." class="android.widget.TextView" clickable="false" enabled="true" bounds="[100,920][980,1040]"/><node package="com.xingin.xhs" text="Got it" class="android.widget.Button" clickable="true" enabled="true" bounds="[300,1100][780,1200]"/></hierarchy>';

  const spawnProcess = (_bin, args) => {
    executedArgs.push(args);
    const child = new EventEmitter();
    child.pid = 42424;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      const cmd = args.join(' ');
      if (cmd.includes('uiautomator')) {
        child.stdout.emit('data', Buffer.from('UI hierchary dumped to: /sdcard/handygadgets-ui.xml\n'));
      } else if (cmd.includes('cat')) {
        child.stdout.emit('data', Buffer.from(xmlToServe));
      }
      child.emit('close', 0, null);
    });
    return child;
  };

  let now = Date.parse('2026-12-19T06:00:00Z');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  const gateway = new DeviceGateway(store, { adbPath: 'adb', spawnProcess });
  const pacer = new Pacer(store, loadProfile('human_v1'), { random: () => 0.5, now: () => now });
  const server = createServer({ store, token: TOKEN, gateway, pacer, idleSweepMs: 0 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await server.drainDesktop?.();
    await new Promise((r) => server.close(r));
    await gateway.close();
    store.close();
  });

  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  pacer.finished(REDMI, 'LOGIN_OR_VERIFICATION_REQUIRED');
  const brakeUntil = pacer.view(REDMI).brake_until;

  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (pathname, body) => {
    const res = await fetch(base + pathname, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1) Blocked screen -> 409 SCREEN_STILL_BLOCKED with real parsed ui_labels, zero taps/am start
  const r1 = await call(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true });
  assert.equal(r1.status, 409);
  assert.equal(r1.body.error.code, 'SCREEN_STILL_BLOCKED');
  assert.deepEqual(r1.body.probe.ui_labels, ['Security Restrictions', 'Account abnormal. Switch account and retry.', 'Got it']);
  assert.ok(executedArgs.every((a) => !a.join(' ').includes('input') && !a.join(' ').includes('am ')), 'probe must be strictly read-only');

  // 2) Screen cleared -> 200 recovered:true, brake_until preserved
  xmlToServe = '<hierarchy><node package="com.xingin.xhs" text="Explore" class="android.widget.TextView" clickable="true" enabled="true" bounds="[100,100][300,180]"/><node package="com.xingin.xhs" text="Following" class="android.widget.TextView" clickable="true" enabled="true" bounds="[320,100][520,180]"/><node package="com.xingin.xhs" text="Notes" class="android.widget.TextView" clickable="true" enabled="true" bounds="[540,100][740,180]"/></hierarchy>';
  const r2 = await call(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.recovered, true);
  assert.equal(r2.body.probe.screen_clear, true);
  assert.equal(r2.body.pacing.brake_until, brakeUntil);
  assert.deepEqual(store.devices()[0].faults, {});
  assert.equal(store.accounts({ deviceId: REDMI })[0].auth_state, 'valid');
});

test('T10: real DeviceGateway read-only probe abort/timeout kills child cleanly WITHOUT quarantining phone', async (t) => {
  const { EventEmitter } = require('node:events');
  const { DeviceGateway } = require('../service/device_gateway');
  const { PostControlProbe } = require('../service/post_control_probe');
  let childStarted;
  const startedP = new Promise((r) => { childStarted = r; });
  let killedSignal = null;

  const spawnProcess = () => {
    const child = new EventEmitter();
    child.pid = 51515;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (sig) => {
      killedSignal = sig;
      setImmediate(() => child.emit('close', null, sig));
    };
    setImmediate(() => childStarted());
    return child;
  };

  let now = Date.parse('2026-12-19T06:30:00Z');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  const gateway = new DeviceGateway(store, { adbPath: 'adb', spawnProcess, pollMs: 50, killGraceMs: 200 });
  const pacer = new Pacer(store, loadProfile('human_v1'), { random: () => 0.5, now: () => now });
  const probe = new PostControlProbe({ store, gateway, pacer, androidTimeoutMs: 5000 });
  const server = createServer({ store, token: TOKEN, gateway, pacer, postControlProbe: probe, idleSweepMs: 0 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await server.drainDesktop?.();
    await new Promise((r) => server.close(r));
    await gateway.close();
    store.close();
  });

  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);

  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (pathname, body) => {
    const res = await fetch(base + pathname, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  // Start async post-control probe via real lease release with user input
  const l1 = (await post('/v1/device-leases', { device_id: REDMI, owner: 'console:u1' })).body.lease;
  await post('/v1/device-leases/release', { lease: l1, had_user_input: true });
  await startedP;

  // Human clicks Take control while real DeviceGateway uiautomator dump is still running
  const l2 = await post('/v1/device-leases', { device_id: REDMI, owner: 'console:u2' });
  assert.equal(l2.status, 201, 'Take control must succeed cleanly after cancelling read-only probe');
  assert.equal(killedSignal, 'SIGTERM', 'hanging read-only probe child should be killed cleanly');
  assert.equal(store.devices()[0].quarantined, 0, 'cancelling a read-only probe must NEVER quarantine the phone');
  assert.equal(store.devices()[0].faults.xiaohongshu, 'LOGIN_OR_VERIFICATION_REQUIRED');
  await post('/v1/device-leases/release', { lease: l2.body.lease, had_user_input: false });

  // Also test read-only probe timeout (200ms) -> zero quarantine
  let timeoutStarted;
  const tStartP = new Promise((r) => { timeoutStarted = r; });
  childStarted = () => timeoutStarted();
  const shortProbe = new PostControlProbe({ store, gateway, pacer, androidTimeoutMs: 120 });
  const out = await shortProbe.manualProbeRecover(REDMI, { confirmed: true });
  await tStartP;
  assert.equal(out.status, 409);
  assert.equal(out.body.error.code, 'PROBE_FAILED');
  assert.equal(store.devices()[0].quarantined, 0, 'timed-out read-only probe must NEVER quarantine the phone');
  assert.equal(store.devices()[0].faults.xiaohongshu, 'LOGIN_OR_VERIFICATION_REQUIRED');
  await shortProbe.close();
});

test('T11: real DeviceGateway probes quarantined Android phone cleanly (read-only only) and blocks mutating commands', async (t) => {
  const { EventEmitter } = require('node:events');
  const { DeviceGateway } = require('../service/device_gateway');
  const xmlOk = '<hierarchy><node package="com.xingin.xhs" text="Explore" class="android.widget.TextView" clickable="true" enabled="true" bounds="[100,100][300,180]"/><node package="com.xingin.xhs" text="Following" class="android.widget.TextView" clickable="true" enabled="true" bounds="[320,100][520,180]"/><node package="com.xingin.xhs" text="Notes" class="android.widget.TextView" clickable="true" enabled="true" bounds="[540,100][740,180]"/></hierarchy>';

  const spawnProcess = (_bin, args) => {
    const child = new EventEmitter();
    child.pid = 52525;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      const cmd = args.join(' ');
      if (cmd.includes('uiautomator')) child.stdout.emit('data', Buffer.from('UI hierchary dumped to: /sdcard/handygadgets-ui.xml\n'));
      else if (cmd.includes('cat')) child.stdout.emit('data', Buffer.from(xmlOk));
      child.emit('close', 0, null);
    });
    return child;
  };

  let now = Date.parse('2026-12-19T06:40:00Z');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  const gateway = new DeviceGateway(store, { adbPath: 'adb', spawnProcess });
  const pacer = new Pacer(store, loadProfile('human_v1'), { random: () => 0.5, now: () => now });
  const server = createServer({ store, token: TOKEN, gateway, pacer, idleSweepMs: 0 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await server.drainDesktop?.();
    await new Promise((r) => server.close(r));
    await gateway.close();
    store.close();
  });

  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  store.db.prepare('UPDATE devices SET faults=?,quarantined=1 WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(REDMI);
  pacer.finished(REDMI, 'LOGIN_OR_VERIFICATION_REQUIRED');
  const brakeUntil = pacer.view(REDMI).brake_until;

  // Verify executeReadOnlyProbe rejects mutating input commands even if called directly
  const pLease = store.externalLease(REDMI, PROBE_OWNER, { probe: true });
  await assert.rejects(
    gateway.executeReadOnlyProbe(pLease, { serial: '7e9c701e', args: ['shell', "'input'", "'tap'", "'10'", "'10'"] }),
    { code: 'READ_ONLY_PROBE_UNSUPPORTED', status: 400 },
  );
  // And normal gateway.execute still refuses quarantined devices
  await assert.rejects(
    gateway.execute(pLease, { serial: '7e9c701e', args: ['shell', "'uiautomator'", "'dump'", "'/sdcard/handygadgets-ui.xml'"] }),
    { code: 'DEVICE_QUARANTINED', status: 409 },
  );
  store.releaseExternal(pLease);

  // Real POST /v1/devices/:id/probe-recover probes quarantined phone cleanly via executeReadOnlyProbe & recovers
  const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.recovered, true);
  assert.equal(body.probe.screen_clear, true);
  assert.equal(body.pacing.brake_until, brakeUntil);
  assert.equal(store.devices()[0].quarantined, 0);
  assert.deepEqual(store.devices()[0].faults, {});
  assert.equal(store.accounts({ deviceId: REDMI })[0].auth_state, 'valid');
});

test('T12: manualProbeRecover fails closed (409 PROBE_FAILED) on UI_DUMP_UNAVAILABLE/missing dumped-to/offline phone & preserves faults/quarantine/health', async (t) => {
  const { EventEmitter } = require('node:events');
  const { DeviceGateway } = require('../service/device_gateway');
  let dumpStdout = '';
  let dumpStderr = 'ERROR: could not get idle state.';
  let catCalled = false;

  const spawnProcess = (_bin, args) => {
    const child = new EventEmitter();
    child.pid = 53535;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      const cmd = args.join(' ');
      if (cmd.includes('uiautomator')) {
        if (dumpStdout) child.stdout.emit('data', Buffer.from(dumpStdout));
        if (dumpStderr) child.stderr.emit('data', Buffer.from(dumpStderr));
      } else if (cmd.includes('cat')) {
        catCalled = true;
        child.stdout.emit('data', Buffer.from('<hierarchy><node package="com.xingin.xhs" text="Stale"/></hierarchy>'));
      }
      child.emit('close', 0, null);
    });
    return child;
  };

  let now = Date.parse('2026-12-19T06:50:00Z');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  const gateway = new DeviceGateway(store, { adbPath: 'adb', spawnProcess });
  const pacer = new Pacer(store, loadProfile('human_v1'), { random: () => 0.5, now: () => now });
  const server = createServer({ store, token: TOKEN, gateway, pacer, idleSweepMs: 0 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await server.drainDesktop?.();
    await new Promise((r) => server.close(r));
    await gateway.close();
    store.close();
  });

  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  store.db.prepare("UPDATE devices SET health='disconnected',quarantined=1,faults=? WHERE id=?").run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(REDMI);

  const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  const body = await res.json();
  assert.equal(res.status, 409);
  assert.equal(body.error.code, 'PROBE_FAILED');
  assert.equal(body.probe.action_taken, 'probe_failed');
  assert.equal(body.probe.note, 'UI_DUMP_UNAVAILABLE');
  assert.equal(catCalled, false, 'must NEVER read stale XML when uiautomator dump fails or lacks "dumped to:"');

  // Device state MUST remain completely unmodified (no fail-open recovery, no false health='ready')
  const dev = store.devices()[0];
  assert.equal(dev.health, 'disconnected');
  assert.equal(dev.quarantined, 1);
  assert.equal(dev.faults.xiaohongshu, 'LOGIN_OR_VERIFICATION_REQUIRED');
  assert.equal(store.accounts({ deviceId: REDMI })[0].auth_state, 'verification_required');

  // Also test empty stdout/stderr (no "dumped to:") never reads stale XML
  dumpStdout = '';
  dumpStderr = '';
  const res2 = await fetch(`http://127.0.0.1:${server.address().port}/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
  });
  assert.equal(res2.status, 409);
  assert.equal((await res2.json()).error.code, 'PROBE_FAILED');
  assert.equal(catCalled, false);
});
