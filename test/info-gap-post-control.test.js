'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Store } = require('../service/store');
const { createServer } = require('../service/server');
const { LocalWorker } = require('../service/worker');
const { Pacer, loadProfile } = require('../service/pacer');
const { PhoneRecoveryLog } = require('../service/phone_recovery_log');
const { DeviceModes } = require('../service/device_modes');
const { PROBE_OWNER } = require('../service/post_control_probe');
const { XhsNavigation, overlayIn } = require('../adapters/xhs-phone/navigation');
const { hasAuthOrRiskNode, dismissPhonePopupWithVision } = require('../tools/watcher/vision_triage');

const TOKEN = 'info-gap-test-service-token-0123456789abcdef';
const REDMI = 'android:7e9c701e';
const WEB_XHS = 'web:xhs:default';
const HOUR = 3600000;

function makeNode(text, extra = {}) {
  return {
    text,
    'content-desc': '',
    package: 'com.xingin.xhs',
    class: 'android.widget.TextView',
    clickable: 'true',
    enabled: 'true',
    center: [540, 1200],
    width: 240,
    height: 90,
    bounds: '[420,1155][660,1245]',
    ...extra,
  };
}

function makeServer(t, opts = {}) {
  let now = opts.startNow ?? Date.parse('2026-12-19T03:57:53Z');
  const store = new Store(':memory:', {
    now: () => now,
    leaseMs: 30000,
    externalIdleTimeoutMs: opts.idleTimeoutMs ?? 60000,
  });
  store.modes = new DeviceModes(store);
  const pacer = opts.withPacer === false ? null : new Pacer(store, loadProfile('human_v1'), { random: () => 0.5, now: () => now });
  const server = createServer({
    store,
    token: TOKEN,
    pacer,
    scheduler: opts.scheduler || null,
    gateway: opts.gateway || null,
    androidProbe: opts.androidProbe || null,
    webProbe: opts.webProbe || null,
    idleSweepMs: opts.idleSweepMs ?? 0,
  });
  let baseUrl = null;
  const ready = new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  t.after(async () => {
    await server.drainDesktop?.();
    await new Promise((r) => server.close(r));
    store.close();
  });
  const call = async (method, pathname, body) => {
    await ready;
    const res = await fetch(baseUrl + pathname, {
      method,
      headers: {
        authorization: 'Bearer ' + TOKEN,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    store,
    pacer,
    server,
    ready,
    get url() { return baseUrl; },
    get now() { return now; },
    setNow(v) { now = v; },
    advance(ms) { now += ms; },
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b),
  };
}

async function waitForProbe(store, deviceId, { minSeq = 0, timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = store.db.prepare(
      "SELECT seq,created,payload FROM events WHERE type='device.post_control_probe' AND json_extract(payload,'$.device_id')=? AND seq>? ORDER BY seq DESC LIMIT 1",
    ).get(deviceId, minSeq);
    if (row) return { seq: row.seq, at: row.created, ...JSON.parse(row.payload) };
    await new Promise((r) => setTimeout(r, 15));
  }
  return null;
}

test('T1: worker preserves bounded redacted ui_labels/ui_packages/http_status/biz_code and PhoneRecoveryLog surfaces them', async (t) => {
  const f = makeServer(t);
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const req = f.store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'diag-redaction-1',
    platform: 'xiaohongshu',
    operation: 'post.detail',
    targets: [{ post_id: '6b0d4d00000000002a024d2e' }],
  }, 'pipeline');

  const rawLabels = [
    'Security Restrictions',
    'Account abnormal. Switch account and retry.',
    'Bearer super-secret-jwt-value',
    'xsec_token=secret123456',
    'Got it',
    ...Array.from({ length: 25 }, (_, i) => `extra-label-${i}-${'x'.repeat(100)}`),
  ];
  const adapter = {
    version: 'test-v1',
    execute: async () => {
      const err = Object.assign(new Error('LOGIN_OR_VERIFICATION_REQUIRED'), {
        code: 'LOGIN_OR_VERIFICATION_REQUIRED',
        scope: 'platform',
        diagnostics: {
          stage: 'capture',
          exception_type: 'CaptureError',
          http_status: 461,
          biz_code: 300011,
          ui_labels: rawLabels,
          ui_packages: ['com.xingin.xhs', 'com.android.systemui', 'p3', 'p4', 'p5', 'p6-dropped'],
        },
      });
      throw err;
    },
  };
  // Advance to an active pacing window so real LocalWorker + Pacer dispatches REDMI
  while (!f.pacer.ready(REDMI)) f.advance(60000);
  const worker = new LocalWorker(f.store, new Map([[REDMI, adapter]]), { pacer: f.pacer });
  assert.equal(worker.dispatch(), 1);
  await Promise.all(worker.active.values());

  const attempt = f.store.db.prepare('SELECT error FROM attempts ORDER BY rowid DESC LIMIT 1').get();
  const parsed = JSON.parse(attempt.error);
  assert.equal(parsed.code, 'LOGIN_OR_VERIFICATION_REQUIRED');
  assert.equal(parsed.diagnostics.http_status, 461);
  assert.equal(parsed.diagnostics.biz_code, 300011);
  assert.equal(parsed.diagnostics.ui_labels.length, 20);
  assert.equal(parsed.diagnostics.ui_labels[0], 'Security Restrictions');
  assert.equal(parsed.diagnostics.ui_labels[1], 'Account abnormal. Switch account and retry.');
  assert.equal(parsed.diagnostics.ui_labels[2], 'Bearer <redacted>');
  assert.equal(parsed.diagnostics.ui_labels[3], 'xsec_token=<redacted>');
  assert.ok(parsed.diagnostics.ui_labels.every((s) => s.length <= 80));
  assert.equal(parsed.diagnostics.ui_packages.length, 5);

  const recovery = new PhoneRecoveryLog(f.store).view({
    ...f.store.devices()[0],
    last_error: 'LOGIN_OR_VERIFICATION_REQUIRED',
  }, false, null);
  assert.equal(recovery.history[0].http_status, 461);
  assert.equal(recovery.history[0].biz_code, 300011);
  assert.equal(recovery.history[0].ui_labels[0], 'Security Restrictions');

  // Verify GET /v1/devices exposes pacing, last_incident, and last_probe=null
  const listed = await f.get('/v1/devices');
  assert.equal(listed.status, 200);
  const dev = listed.body.devices.find((d) => d.id === REDMI);
  assert.equal(dev.pacing.state, 'brake');
  assert.equal(dev.pacing.reason, 'LOGIN_OR_VERIFICATION_REQUIRED');
  assert.ok(dev.pacing.brake_until > f.now);
  assert.equal(dev.pacing.last_brake_at, f.now);
  assert.equal(dev.last_incident.code, 'LOGIN_OR_VERIFICATION_REQUIRED');
  assert.equal(dev.last_incident.http_status, 461);
  assert.equal(dev.last_incident.biz_code, 300011);
  assert.equal(dev.last_incident.ui_labels[0], 'Security Restrictions');
  assert.equal(dev.last_probe, null);
  assert.ok(req.id);
});

test('T1b: a device shows its last error until it succeeds again, not until somebody recovers it', async (t) => {
  const f = makeServer(t, { withPacer: false });
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const read = (n) => { f.store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'last-error-' + n, platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'n' + n }] }, 'pipeline'); f.advance(1000); return f.store.claim(); };
  const shown = async () => { const d = (await f.get('/v1/devices')).body.devices[0]; return [d.last_error, d.last_incident?.code ?? null]; };
  f.store.commit(read(1), { done: true });
  f.advance(1000);
  f.store.fail(read(2), { code: 'POST_UNAVAILABLE', scope: 'item' });
  assert.deepEqual(await shown(), ['POST_UNAVAILABLE', 'POST_UNAVAILABLE']);
  f.store.commit(read(3), { done: true });
  assert.deepEqual(await shown(), [null, null]);
});

test('T2: device-resume and desktop/resume sync accounts.auth_state=valid while preserving brake_until', async (t) => {
  const webAdapter = { resume: async () => ({ authenticated: true }) };
  const f = makeServer(t, { scheduler: { worker: { adapters: new Map([[WEB_XHS, webAdapter]]) } } });
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.register({ id: WEB_XHS, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });

  // Fault both devices + trigger pacing brake on both
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  f.store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(REDMI);
  f.pacer.finished(REDMI, 'LOGIN_OR_VERIFICATION_REQUIRED');
  const redmiBrake = f.pacer.view(REDMI).brake_until;
  assert.ok(redmiBrake > f.now);

  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'CRAWLER_RELOGIN_REQUIRED' }), WEB_XHS);
  f.store.db.prepare("UPDATE accounts SET auth_state='expired' WHERE device_id=?").run(WEB_XHS);
  f.pacer.finished(WEB_XHS, 'CRAWLER_VERIFICATION_REQUIRED');
  const webBrake = f.pacer.view(WEB_XHS).brake_until;
  assert.ok(webBrake > f.now);

  // Android /v1/device-resume
  const aLease = f.store.externalLease(REDMI, 'external:pipeline:console:test');
  const aRes = await f.post('/v1/device-resume', { lease: aLease, platform: 'xiaohongshu', confirmed: true });
  assert.equal(aRes.status, 200);
  assert.equal(aRes.body.resumed, true);
  assert.equal(aRes.body.pacing.brake_until, redmiBrake, 'brake_until must NEVER be cleared by device-resume');
  assert.deepEqual(f.store.devices().find((d) => d.id === REDMI).faults, {});
  assert.equal(f.store.accounts({ deviceId: REDMI })[0].auth_state, 'valid');
  f.store.releaseExternal(aLease);

  // Web /v1/desktop/resume
  const wLease = f.store.externalLease(WEB_XHS, 'external:pipeline:console:test', { control: true });
  const wRes = await f.post('/v1/desktop/resume', { lease: wLease, confirmed: true });
  assert.equal(wRes.status, 200);
  assert.equal(wRes.body.resumed, true);
  assert.equal(wRes.body.pacing.brake_until, webBrake, 'brake_until must NEVER be cleared by desktop/resume');
  assert.deepEqual(f.store.devices().find((d) => d.id === WEB_XHS).faults, {});
  assert.equal(f.store.accounts({ deviceId: WEB_XHS })[0].auth_state, 'valid');
  f.store.releaseExternal(wLease);
});

test('T3: Android post-control probe NEVER auto-clears LOGIN_OR_VERIFICATION_REQUIRED even when screen is clear', async (t) => {
  let screenNodes = [makeNode('Discover'), makeNode('Notes'), makeNode('Me')];
  const f = makeServer(t, {
    androidProbe: async () => ({ ok: true, nodes: screenNodes }),
  });
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  f.store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(REDMI);
  f.pacer.finished(REDMI, 'LOGIN_OR_VERIFICATION_REQUIRED');
  const brakeUntil = f.pacer.view(REDMI).brake_until;

  // User takes control, taps "Got it" (had_user_input=true), releases without clicking Resume
  const taken = await f.post('/v1/device-leases', { device_id: REDMI, owner: 'console:u1' });
  assert.equal(taken.status, 201);
  const rel = await f.post('/v1/device-leases/release', { lease: taken.body.lease, had_user_input: true });
  assert.equal(rel.status, 200);

  const probe = await waitForProbe(f.store, REDMI);
  assert.ok(probe, 'passive probe should run asynchronously after human input');
  assert.equal(probe.trigger, 'lease_release');
  assert.equal(probe.had_user_input, true);
  assert.equal(probe.screen_clear, true);
  assert.equal(probe.auth_ok, null);
  assert.equal(probe.action_taken, 'screen_clear_needs_confirm');

  // Fault, auth_state, and brake_until MUST remain intact (Red-Line #1 & #2)
  const dev = (await f.get('/v1/devices')).body.devices.find((d) => d.id === REDMI);
  assert.equal(dev.faults.xiaohongshu, 'LOGIN_OR_VERIFICATION_REQUIRED');
  assert.equal(f.store.accounts({ deviceId: REDMI })[0].auth_state, 'verification_required');
  assert.equal(dev.pacing.brake_until, brakeUntil);
  assert.equal(dev.last_probe.action_taken, 'screen_clear_needs_confirm');

  // Now simulate Security Restrictions still on screen during IDLE_TIMEOUT after real activity
  screenNodes = [makeNode('Security Restrictions'), makeNode('Account abnormal. Switch account and retry.'), makeNode('Got it')];
  const taken2 = await f.post('/v1/device-leases', { device_id: REDMI, owner: 'console:u2' });
  f.store.recordExternalActivity(taken2.body.lease, { userInput: true });
  // Passive heartbeats every 15s keep the 30s lease TTL alive until the 60s idle timeout fires
  for (let i = 0; i < 3; i++) {
    f.advance(15000);
    const keep = await f.post('/v1/device-leases/heartbeat', { lease: taken2.body.lease });
    assert.equal(keep.status, 200);
  }
  f.advance(20000);
  const hb = await f.post('/v1/device-leases/heartbeat', { lease: taken2.body.lease });
  assert.equal(hb.status, 409);
  assert.equal(hb.body.error.code, 'IDLE_TIMEOUT');

  const probe2 = await waitForProbe(f.store, REDMI, { minSeq: probe.seq });
  assert.ok(probe2);
  assert.equal(probe2.trigger, 'idle_timeout');
  assert.equal(probe2.screen_clear, false);
  assert.equal(probe2.action_taken, 'still_blocked');
  assert.ok(probe2.ui_labels.includes('Security Restrictions'));
});

test('T4: Android post-control probe auto-clears UI VERIFICATION_REQUIRED when XHS foreground is clear, never auto-clears HTTP 401 LOGIN_REQUIRED, preserving brake_until', async (t) => {
  let screenNodes = [makeNode('Home', { package: 'com.android.launcher3' })];
  const f = makeServer(t, {
    androidProbe: async () => ({ ok: true, nodes: screenNodes }),
  });
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED' }), REDMI);
  f.store.db.prepare("UPDATE accounts SET auth_state='expired' WHERE device_id=?").run(REDMI);
  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED');
  const brakeUntil = f.pacer.view(REDMI).brake_until;

  // HTTP 401 LOGIN_REQUIRED must NOT passively auto-clear even when XHS foreground looks clear
  screenNodes = [makeNode('Explore'), makeNode('Notes'), makeNode('Me')];
  const l0 = await f.post('/v1/device-leases', { device_id: REDMI, owner: 'console:u0' });
  await f.post('/v1/device-leases/release', { lease: l0.body.lease, had_user_input: true });
  const p0 = await waitForProbe(f.store, REDMI);
  assert.equal(p0.action_taken, 'screen_clear_needs_confirm');
  assert.equal(f.store.devices()[0].faults.xiaohongshu, 'LOGIN_REQUIRED');

  // Pure UI-detected VERIFICATION_REQUIRED: non-XHS foreground must NOT auto-clear
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'VERIFICATION_REQUIRED' }), REDMI);
  f.store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(REDMI);
  screenNodes = [makeNode('Home', { package: 'com.android.launcher3' })];
  const l1 = await f.post('/v1/device-leases', { device_id: REDMI, owner: 'console:u1' });
  await f.post('/v1/device-leases/release', { lease: l1.body.lease, had_user_input: true });
  const p1 = await waitForProbe(f.store, REDMI, { minSeq: p0.seq });
  assert.equal(p1.action_taken, 'screen_clear_needs_confirm');
  assert.equal(f.store.devices()[0].faults.xiaohongshu, 'VERIFICATION_REQUIRED');

  // XHS foreground + >=3 meaningful labels + zero auth/risk nodes -> auto-clears VERIFICATION_REQUIRED & preserves brake_until
  screenNodes = [makeNode('Explore'), makeNode('Notes'), makeNode('Me')];
  const l2 = await f.post('/v1/device-leases', { device_id: REDMI, owner: 'console:u2' });
  await f.post('/v1/device-leases/release', { lease: l2.body.lease, had_user_input: true });
  const p2 = await waitForProbe(f.store, REDMI, { minSeq: p1.seq });
  assert.equal(p2.action_taken, 'auto_cleared');
  assert.deepEqual(f.store.devices()[0].faults, {});
  assert.equal(f.store.accounts({ deviceId: REDMI })[0].auth_state, 'valid');
  assert.equal(f.pacer.view(REDMI).brake_until, brakeUntil, 'brake_until must remain intact');

  // GET /v1/devices still shows the fresh auto_cleared last_probe
  const dev = (await f.get('/v1/devices')).body.devices.find((d) => d.id === REDMI);
  assert.equal(dev.last_probe.action_taken, 'auto_cleared');
  assert.equal(dev.last_incident, null);
});

test('T5: Web post-control probe auto-clears verifiable fault after RFB input + IDLE_TIMEOUT, skips no-input, never auto-clears risk fault', async (t) => {
  const { WebSocket } = require('ws');
  const { DesktopControl } = require('../service/desktop_control');
  let probeCalls = 0;
  let webAuthOk = true;
  const webAdapter = {
    resume: async () => {
      probeCalls++;
      if (!webAuthOk) throw Object.assign(new Error('LOGIN_REQUIRED'), { code: 'LOGIN_REQUIRED' });
      return { authenticated: true };
    },
  };
  const f = makeServer(t, {
    idleTimeoutMs: 250,
    scheduler: { worker: { adapters: new Map([[WEB_XHS, webAdapter]]) } },
  });
  f.store.register({ id: WEB_XHS, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'CRAWLER_RELOGIN_REQUIRED' }), WEB_XHS);
  f.store.db.prepare("UPDATE accounts SET auth_state='expired' WHERE device_id=?").run(WEB_XHS);
  f.pacer.finished(WEB_XHS, 'CRAWLER_VERIFICATION_REQUIRED');
  const brakeUntil = f.pacer.view(WEB_XHS).brake_until;

  // 1) Release with NO user input -> skips probe completely
  const noInputLease = await f.post('/v1/device-leases', { device_id: WEB_XHS, owner: 'console:noop' });
  await f.post('/v1/device-leases/release', { lease: noInputLease.body.lease, had_user_input: false });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(probeCalls, 0, 'must skip probe when no user input happened');

  // 2) Real RFB PointerEvent via DesktopControl -> IDLE_TIMEOUT (WS 4008) -> auto-clears verifiable fault
  const vncServer = net.createServer((sock) => { sock.on('error', () => {}); });
  await new Promise((r) => vncServer.listen(0, '127.0.0.1', r));
  t.after(() => vncServer.close());
  const desktop = new DesktopControl(f.store, { token: TOKEN, port: vncServer.address().port, idleTimeoutMs: 250 });
  await f.ready;
  desktop.attach(f.server);
  t.after(() => desktop.close());

  const lease2 = (await f.post('/v1/device-leases', { device_id: WEB_XHS, owner: 'console:rfb' })).body.lease;
  const ws = new WebSocket(`ws://127.0.0.1:${f.server.address().port}/v1/desktop/socket`, 'binary', {
    headers: { authorization: 'Bearer ' + TOKEN, 'x-crawler-leases': JSON.stringify([lease2]) },
  });
  await new Promise((r) => ws.once('open', r));
  const closed = new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  // Send real RFB PointerEvent (type=5, 6 bytes) -> marks had_user_input=1 in lease_activity
  ws.send(Buffer.from([5, 1, 0, 100, 0, 200]), { binary: true });
  await new Promise((r) => setTimeout(r, 40));
  f.advance(300);
  const closeInfo = await closed;
  assert.equal(closeInfo.code, 4008);

  const p = await waitForProbe(f.store, WEB_XHS);
  assert.ok(p);
  assert.equal(p.trigger, 'idle_timeout');
  assert.equal(p.had_user_input, true);
  assert.equal(p.auth_ok, true);
  assert.equal(p.action_taken, 'auto_cleared');
  assert.deepEqual(f.store.devices()[0].faults, {});
  assert.equal(f.store.accounts({ deviceId: WEB_XHS })[0].auth_state, 'valid');
  assert.equal(f.pacer.view(WEB_XHS).brake_until, brakeUntil);

  // 3) Web server-side risk fault CRAWLER_ACCESS_RESTRICTED must NEVER auto-clear
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'CRAWLER_ACCESS_RESTRICTED' }), WEB_XHS);
  const lease3 = (await f.post('/v1/device-leases', { device_id: WEB_XHS, owner: 'console:risk' })).body.lease;
  await f.post('/v1/device-leases/release', { lease: lease3, had_user_input: true });
  const pRisk = await waitForProbe(f.store, WEB_XHS, { minSeq: p.seq });
  assert.ok(pRisk);
  assert.equal(pRisk.action_taken, 'screen_clear_needs_confirm');
  assert.equal(f.store.devices()[0].faults.xiaohongshu, 'CRAWLER_ACCESS_RESTRICTED');
});

test('T6: POST /v1/devices/:id/probe-recover supports lease-free & active-lease paths, enforces 409 gates, preserves brake_until', async (t) => {
  let androidNodes = [makeNode('Security Restrictions'), makeNode('Account abnormal. Switch account and retry.'), makeNode('Got it')];
  let webOk = false;
  const webAdapter = {
    resume: async () => {
      if (!webOk) throw Object.assign(new Error('VERIFICATION_REQUIRED'), { code: 'VERIFICATION_REQUIRED' });
      return { authenticated: true };
    },
  };
  const keys = [];
  let homeError = null;
  const gateway = { execute: async (lease, command) => { assert.ok(lease); keys.push(command); if (homeError) throw homeError; return ''; } };
  const f = makeServer(t, {
    gateway,
    scheduler: { worker: { adapters: new Map([[WEB_XHS, webAdapter]]) } },
    androidProbe: async () => ({ ok: true, nodes: androidNodes }),
  });
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.register({ id: WEB_XHS, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.db.prepare('UPDATE devices SET faults=?,quarantined=1 WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  f.store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(REDMI);
  f.pacer.finished(REDMI, 'LOGIN_OR_VERIFICATION_REQUIRED');
  const redmiBrake = f.pacer.view(REDMI).brake_until;

  // 1) probe-only (confirmed:false) works without lease even when quarantined
  const probeOnly = await f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: false });
  assert.equal(probeOnly.status, 200);
  assert.equal(probeOnly.body.recovered, false);
  assert.equal(probeOnly.body.probe.screen_clear, false);
  assert.equal(probeOnly.body.probe.action_taken, 'still_blocked');
  assert.equal(probeOnly.body.pacing.brake_until, redmiBrake);

  // 2) confirmed:true while Security Restrictions still visible -> 409 SCREEN_STILL_BLOCKED
  const blocked = await f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'SCREEN_STILL_BLOCKED');
  assert.ok(blocked.body.probe.ui_labels.includes('Security Restrictions'));
  assert.equal(blocked.body.pacing.brake_until, redmiBrake);
  assert.equal(f.store.devices().find((d) => d.id === REDMI).faults.xiaohongshu, 'LOGIN_OR_VERIFICATION_REQUIRED');

  // 3) Lease-free while another owner holds lease -> 409 DEVICE_BUSY
  f.store.db.prepare('UPDATE devices SET quarantined=0 WHERE id=?').run(REDMI);
  const activeLease = f.store.externalLease(REDMI, 'external:pipeline:console:holder');
  const busy = await f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error.code, 'DEVICE_BUSY');

  // 4) Passing active lease while still blocked -> 409 SCREEN_STILL_BLOCKED AND lease remains held
  const blockedHeld = await f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { lease: activeLease, confirmed: true });
  assert.equal(blockedHeld.status, 409);
  assert.equal(blockedHeld.body.error.code, 'SCREEN_STILL_BLOCKED');
  assert.equal(f.store.devices().find((d) => d.id === REDMI).owner, 'external:pipeline:console:holder');
  assert.deepEqual(keys, [], 'no key on a phone that is blocked, busy or only probed');

  // 5) Screen cleared -> passing active lease recovers cleanly while keeping brake_until
  androidNodes = [makeNode('Explore'), makeNode('Notes'), makeNode('Following')];
  const okHeld = await f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { lease: activeLease, confirmed: true });
  assert.equal(okHeld.status, 200);
  assert.equal(okHeld.body.ok, true);
  assert.equal(okHeld.body.recovered, true);
  assert.deepEqual(okHeld.body.home, { ok: true });
  assert.deepEqual(keys, [{ serial: '7e9c701e', args: ['shell', 'input', 'keyevent', '3'] }], 'back to the home screen, one key only');
  assert.equal(okHeld.body.probe.action_taken, 'manual_recovered');
  assert.equal(okHeld.body.pacing.brake_until, redmiBrake, 'brake_until preserved');
  assert.deepEqual(f.store.devices().find((d) => d.id === REDMI).faults, {});
  assert.equal(f.store.accounts({ deviceId: REDMI })[0].auth_state, 'valid');
  f.store.releaseExternal(activeLease);

  // 6) Lease-free recovery on quarantined Android device
  f.store.db.prepare('UPDATE devices SET faults=?,quarantined=1 WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  homeError = Object.assign(new Error('ADB_FAILED'), { code: 'ADB_FAILED' });
  const okFree = await f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true });
  assert.equal(okFree.status, 200);
  assert.equal(okFree.body.recovered, true);
  assert.deepEqual(okFree.body.home, { ok: false, code: 'ADB_FAILED' }, 'reported; the recovery stands');
  assert.equal(f.store.devices().find((d) => d.id === REDMI).quarantined, 0);
  assert.deepEqual(f.store.devices().find((d) => d.id === REDMI).faults, {});

  // 7) Web probe-recover: blocked -> 409 VERIFICATION_STILL_ACTIVE, then clear -> 200 recovered:true
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'CRAWLER_VERIFICATION_REQUIRED' }), WEB_XHS);
  f.store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(WEB_XHS);
  f.pacer.finished(WEB_XHS, 'CRAWLER_VERIFICATION_REQUIRED');
  const webBrake = f.pacer.view(WEB_XHS).brake_until;

  const wBlocked = await f.post(`/v1/devices/${encodeURIComponent(WEB_XHS)}/probe-recover`, { confirmed: true });
  assert.equal(wBlocked.status, 409);
  assert.equal(wBlocked.body.error.code, 'VERIFICATION_STILL_ACTIVE');
  assert.equal(wBlocked.body.probe.auth_ok, false);
  assert.equal(f.store.devices().find((d) => d.id === WEB_XHS).faults.xiaohongshu, 'CRAWLER_VERIFICATION_REQUIRED');

  webOk = true;
  const wOk = await f.post(`/v1/devices/${encodeURIComponent(WEB_XHS)}/probe-recover`, { confirmed: true });
  assert.equal(wOk.status, 200);
  assert.equal(wOk.body.recovered, true);
  assert.equal(wOk.body.probe.auth_ok, true);
  assert.equal(wOk.body.pacing.brake_until, webBrake);
  assert.deepEqual(f.store.devices().find((d) => d.id === WEB_XHS).faults, {});
  assert.equal(f.store.accounts({ deviceId: WEB_XHS })[0].auth_state, 'valid');
});

test('T7: async post-control probe aborts cleanly if a human immediately re-acquires the lease', async (t) => {
  let probeStarted;
  const startedP = new Promise((r) => { probeStarted = r; });
  let aborted = false;
  const f = makeServer(t, {
    androidProbe: async ({ signal }) => {
      probeStarted();
      await new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
        setTimeout(resolve, 2000);
      });
      return { ok: true, nodes: [makeNode('Explore')] };
    },
  });
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED' }), REDMI);

  const l1 = (await f.post('/v1/device-leases', { device_id: REDMI, owner: 'console:first' })).body.lease;
  await f.post('/v1/device-leases/release', { lease: l1, had_user_input: true });
  await startedP;
  assert.equal(f.store.devices()[0].owner, PROBE_OWNER);

  // Human immediately retakes control -> cancels background probe without DEVICE_BUSY
  const l2 = await f.post('/v1/device-leases', { device_id: REDMI, owner: 'console:second', preempt: true });
  assert.equal(l2.status, 201);
  assert.equal(aborted, true, 'background probe should abort cleanly when human takes control');
  assert.equal(f.store.devices()[0].faults.xiaohongshu, 'LOGIN_REQUIRED', 'aborted probe must not mutate faults');
  await f.post('/v1/device-leases/release', { lease: l2.body.lease, had_user_input: false });
});

test('T8: Red-Line #1 English hardening (Security Restrictions / Account abnormal / throw-before-tap / overlayIn)', async () => {
  const secNodes = [
    makeNode('返回'),
    makeNode('Security Restrictions'),
    makeNode('Account abnormal. Switch account and retry.'),
    makeNode('Feedback'),
    makeNode('Got it'),
  ];

  // 1) vision_triage hasAuthOrRiskNode hard-blocks Redmi English security restriction modal
  assert.equal(hasAuthOrRiskNode(secNodes), true);
  assert.equal(hasAuthOrRiskNode([makeNode('Switch account')]), true);
  assert.equal(hasAuthOrRiskNode([makeNode('Log in')]), true);
  assert.equal(hasAuthOrRiskNode([makeNode('Explore'), makeNode('Got it')]), false);

  // Vision dismisser returns guard_blocked before calling Vision LLM
  let visionCalled = false;
  const vRes = await dismissPhonePopupWithVision({
    adb: { ui: async () => secNodes, tap: async () => { throw new Error('must never tap'); } },
    serial: '7e9c701e',
    code: 'UI_BLOCKED_BY_OVERLAY',
    nodes: secNodes,
    askVision: async () => { visionCalled = true; return null; },
  });
  assert.equal(vRes.guard_blocked, 'auth_or_risk_node');
  assert.equal(vRes.dismissed, false);
  assert.equal(visionCalled, false);

  // 2) navigation.js ui() throws XHS_ACCESS_RESTRICTED BEFORE tapping on single-"Got it" Security Restrictions
  const commands = [];
  const incidents = [];
  const fakeAdb = {
    serial: '7e9c701e',
    ui: async () => secNodes,
    tap: async (n) => commands.push(['tap', n.text]),
    shell: async (...a) => commands.push(a),
    wait: async () => {},
    logIncident: (ev) => incidents.push(ev),
  };
  await assert.rejects(
    new XhsNavigation(fakeAdb, { guard: () => {}, visionDismiss: null }).ui(),
    { code: 'XHS_ACCESS_RESTRICTED' },
  );
  assert.deepEqual(commands, [], 'must NEVER tap Got it on a risk/restriction modal');
  assert.equal(incidents[0].kind, 'platform_signal');
  assert.ok(incidents[0].labels.includes('Security Restrictions'));

  // 3) overlayIn recognizes harmless English dismiss buttons ONLY when no risk/auth text is present
  assert.equal(overlayIn([makeNode('New feature'), makeNode('Got it')]), 'prompt:Got it');
  assert.equal(overlayIn([makeNode('Notifications'), makeNode("Don't show again")]), "prompt:Don't show again");
  assert.equal(overlayIn([makeNode('Promo'), makeNode('Not now')]), 'prompt:Not now');
  assert.equal(overlayIn([makeNode('Update'), makeNode('Maybe later')]), 'prompt:Maybe later');
  assert.equal(overlayIn([makeNode('Guide'), makeNode('Skip')]), 'prompt:Skip');
  assert.equal(overlayIn(secNodes), null, 'overlayIn must return null when Security Restrictions / Account abnormal is present');
  assert.equal(overlayIn([makeNode('安全验证'), makeNode('Got it')]), null);

  // 4) social.js DENIED catches English Security Restrictions / Account abnormal

});

// The Redmi stood on its home screen when Recover was pressed: a clock has no login wording, so the
// screen counted as clear and an XHS login fault went away unseen.
test('T13: probe-recover never clears an XHS fault from a screen that is not XHS', async (t) => {
  const home = [
    makeNode('10:24', { package: 'com.miui.home' }),
    makeNode('Clock', { package: 'com.miui.home' }),
    makeNode('Wi-Fi', { package: 'com.android.systemui' }),
  ];
  let nodes = home;
  const keys = [];
  const f = makeServer(t, {
    gateway: { execute: async (_lease, command) => { keys.push(command); return ''; } },
    androidProbe: async () => ({ ok: true, nodes }),
  });
  const recover = (body) => f.post(`/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true, ...body });
  const device = () => f.store.devices().find((d) => d.id === REDMI);
  f.store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  f.store.db.prepare('UPDATE devices SET faults=?,quarantined=1 WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);
  f.store.db.prepare("UPDATE accounts SET auth_state='verification_required' WHERE device_id=?").run(REDMI);
  f.pacer.finished(REDMI, 'LOGIN_OR_VERIFICATION_REQUIRED');
  const brakeUntil = f.pacer.view(REDMI).brake_until;

  for (const body of [{}, { platform: 'xiaohongshu' }]) {
    const res = await recover(body);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'XHS_NOT_FOREGROUND');
    assert.equal(res.body.error.scope, 'device');
    assert.equal(res.body.probe.action_taken, 'xhs_not_foreground');
    assert.equal(res.body.probe.screen_clear, false, 'non-XHS foreground is never screen_clear: true in V2');
    assert.equal(res.body.probe.note, 'non_xhs_foreground');
    assert.ok(res.body.probe.ui_labels.includes('Clock'));
    assert.equal(res.body.pacing.brake_until, brakeUntil);
    assert.deepEqual(device().faults, { xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' });
    assert.equal(device().quarantined, 1);
    assert.equal(f.store.accounts({ deviceId: REDMI })[0].auth_state, 'verification_required');
  }
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM events WHERE type='device.recovered'").get().n, 0);
  assert.deepEqual(keys, [], 'nothing was pressed on the phone');
  assert.equal(device().owner, null, 'the probe gave its lease back');

  // A probe that cannot say what is in front clears nothing either.
  nodes = [makeNode('Wi-Fi', { package: 'com.android.systemui' })];
  assert.equal((await recover({})).body.error.code, 'XHS_NOT_FOREGROUND');

  // XHS in front and clear: the fault goes, the brake stays.
  nodes = [makeNode('Explore'), makeNode('Notes'), makeNode('Following')];
  const ok = await recover({});
  assert.equal(ok.status, 200);
  assert.equal(ok.body.recovered, true);
  assert.deepEqual(device().faults, {});
  assert.equal(ok.body.pacing.brake_until, brakeUntil);

  // Without an XHS fault nothing depends on XHS being open: a quarantine is lifted from the home screen as before.
  nodes = home;
  f.store.db.prepare("UPDATE devices SET faults='{}',quarantined=1 WHERE id=?").run(REDMI);
  assert.equal((await recover({})).status, 200);
  assert.equal(device().quarantined, 0);
});
