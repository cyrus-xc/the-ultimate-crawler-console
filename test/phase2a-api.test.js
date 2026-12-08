'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {Store} = require('../service/store');
const {createServer} = require('../service/server');
const {RawEvidenceStore} = require('../service/raw_evidence');
const {PLATFORMS, normalize} = require('../service/contract');

const token = 'test-only-phase2a-token-not-real-123456';
const headers = {authorization: 'Bearer ' + token, 'content-type': 'application/json'};

async function setup(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawler-phase2a-'));
  const rawEvidence = new RawEvidenceStore(path.join(dir, 'raw'));
  const store = new Store(path.join(dir, 'queue.db'), {rawEvidence});
  const server = createServer({store, token, ...extra});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise(r => server.close(r));
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return {store, rawEvidence, dir, url: `http://127.0.0.1:${server.address().port}`};
}

test('v6 database migrates to v7 and backfills web:xhs:default & web:douyin:default into accounts', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawler-v6-v7-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'queue.db');
  const old = new Database(file);
  old.exec(`
    CREATE TABLE devices(id TEXT PRIMARY KEY,kind TEXT NOT NULL,serial TEXT,clipboard_port INTEGER,capabilities TEXT NOT NULL,
      health TEXT NOT NULL,faults TEXT NOT NULL DEFAULT '{}',generation INTEGER NOT NULL DEFAULT 0,quarantined INTEGER NOT NULL DEFAULT 0,
      role TEXT NOT NULL DEFAULT 'crawler');
    INSERT INTO devices(id,kind,serial,capabilities,health) VALUES
      ('web:xhs:default','web',NULL,'[{"platform":"xiaohongshu","operation":"post.detail"}]','ready'),
      ('web:douyin:default','web',NULL,'[{"platform":"douyin","operation":"post.detail"}]','ready');
    PRAGMA user_version=6;
  `);
  old.close();
  const s = new Store(file, {rawEvidence: new RawEvidenceStore(path.join(dir, 'raw'))});
  t.after(() => s.close());
  assert.equal(s.db.pragma('user_version', {simple: true}), 7);
  const accounts = s.accounts();
  assert.equal(accounts.length, 2);
  assert.deepEqual(accounts.map(a => [a.id, a.platform, a.device_id]), [
    ['account:douyin:web:douyin:default', 'douyin', 'web:douyin:default'],
    ['account:xiaohongshu:web:xhs:default', 'xiaohongshu', 'web:xhs:default'],
  ]);
});

test('multi-platform contract accepts all canonical Rock House platforms and preserves XHS/Douyin defaults', () => {
  for (const platform of PLATFORMS) {
    const req = normalize({
      schema_version: 'crawler.request.v1',
      idempotency_key: `plat-${platform}`,
      platform,
      operation: 'post.metrics',
      targets: [{post_id: 'abc123'}],
    });
    assert.equal(req.platform, platform);
    assert.equal(req.operation, 'post.metrics');
    if (platform === 'xiaohongshu' || platform === 'douyin') {
      assert.deepEqual(req.routing.kinds, ['web', 'android']);
    } else {
      assert.deepEqual(req.routing.kinds, ['headless', 'web', 'android']);
    }
  }
  assert.throws(() => normalize({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'bad-plat',
    platform: 'unknown_net',
    operation: 'post.detail',
    targets: [{post_id: '1'}],
  }), {code: 'UNSUPPORTED_OPERATION'});
});

test('GET/POST/PATCH /v1/accounts manages multi-platform account records cleanly', async t => {
  const {url, store} = await setup(t);
  store.register({id: 'headless:bili', kind: 'headless', capabilities: [{platform: 'bili', operation: 'post.metrics'}]});

  const createdRes = await fetch(url + '/v1/accounts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'acc:bili:main',
      platform: 'bili',
      handle: 'bili_ops_1',
      device_id: 'headless:bili',
      auth_state: 'valid',
      proxy_url: 'http://127.0.0.1:7890',
      metadata: {tier: 'primary'},
    }),
  });
  assert.equal(createdRes.status, 201);
  const {account} = await createdRes.json();
  assert.equal(account.id, 'acc:bili:main');
  assert.equal(account.platform, 'bili');
  assert.equal(account.auth_state, 'valid');
  assert.deepEqual(account.metadata, {tier: 'primary'});

  // Duplicate ID -> 409
  const dup = await fetch(url + '/v1/accounts', {
    method: 'POST',
    headers,
    body: JSON.stringify({id: 'acc:bili:main', platform: 'bili'}),
  });
  assert.equal(dup.status, 409);

  // Filter list by platform
  const listRes = await fetch(url + '/v1/accounts?platform=bili', {headers});
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.accounts.length, 1);
  assert.equal(list.accounts[0].handle, 'bili_ops_1');

  // Patch account
  const patchRes = await fetch(url + '/v1/accounts/' + encodeURIComponent('acc:bili:main'), {
    method: 'PATCH',
    headers,
    body: JSON.stringify({auth_state: 'expiring', last_verified_at: 1796700000000, metadata: {tier: 'primary', note: 'refresh soon'}}),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.account.auth_state, 'expiring');
  assert.equal(patched.account.last_verified_at, 1796700000000);
  assert.equal(patched.account.metadata.note, 'refresh soon');

  // Invalid auth_state -> 400
  const badPatch = await fetch(url + '/v1/accounts/' + encodeURIComponent('acc:bili:main'), {
    method: 'PATCH',
    headers,
    body: JSON.stringify({auth_state: 'hacked'}),
  });
  assert.equal(badPatch.status, 400);
});

test('GET /v1/capacity reports queue depth, leases, and device breakdown by platform and kind', async t => {
  const {url, store} = await setup(t);
  store.register({id: 'web:xhs:default', kind: 'web', capabilities: [{platform: 'xiaohongshu', operation: 'post.detail'}]});
  store.register({id: 'headless:bili', kind: 'headless', capabilities: [{platform: 'bili', operation: 'post.metrics'}]});
  store.register({id: 'android:p1', kind: 'android', serial: 'p1', capabilities: [{platform: 'xiaohongshu', operation: 'post.detail'}]});
  store.quarantine('android:p1', 'TEST_QUARANTINE');

  store.submit({schema_version: 'crawler.request.v1', idempotency_key: 'cap-1', platform: 'bili', operation: 'post.metrics', priority: 'campaign', targets: [{post_id: 'BV1xx411c7mD'}]}, 'pipeline');
  store.submit({schema_version: 'crawler.request.v1', idempotency_key: 'cap-2', platform: 'xiaohongshu', operation: 'post.detail', priority: 'background', targets: [{post_id: 'n1'}]}, 'pipeline');
  const claim = store.claim();
  assert.ok(claim);

  const res = await fetch(url + '/v1/capacity', {headers});
  assert.equal(res.status, 200);
  const cap = await res.json();
  assert.equal(cap.scope, 'pipeline');
  assert.equal(cap.leases.active, 1);
  assert.equal(cap.queue.total_running, 1);
  assert.equal(cap.queue.total_pending, 1);
  assert.equal(cap.devices.total, 3);
  assert.equal(cap.devices.quarantined, 1);
  assert.equal(cap.devices.ready, 2);
  assert.equal(cap.devices.by_platform.bili.ready, 1);
  assert.equal(cap.devices.by_platform.xiaohongshu.quarantined, 1);
});

test('POST /v1/devices/:id/recover enforces lease guard, clears faults/quarantine, and writes audit event', async t => {
  const {url, store} = await setup(t);
  store.register({id: 'web:xhs:default', kind: 'web', capabilities: [{platform: 'xiaohongshu', operation: 'post.detail'}]});
  const req = store.submit({schema_version: 'crawler.request.v1', idempotency_key: 'rec-1', platform: 'xiaohongshu', operation: 'post.detail', targets: [{post_id: 'n1'}]}, 'pipeline');
  const claim = store.claim();

  // While leased -> 409 DEVICE_BUSY
  const busyRes = await fetch(url + '/v1/devices/' + encodeURIComponent('web:xhs:default') + '/recover', {
    method: 'POST',
    headers: {authorization: 'Bearer ' + token},
  });
  assert.equal(busyRes.status, 409);
  assert.equal((await busyRes.json()).error.code, 'DEVICE_BUSY');

  // Fail with platform fault and quarantine
  store.fail(claim, {code: 'CRAWLER_VERIFICATION_REQUIRED', scope: 'platform'});
  store.quarantine('web:xhs:default', 'MANUAL_TEST');
  assert.equal(store.devices()[0].quarantined, 1);
  assert.equal(store.devices()[0].faults.xiaohongshu, 'CRAWLER_VERIFICATION_REQUIRED');

  // The platform's own signal is never cleared without a person (no confirmation, or a fake one)
  for (const body of [{by: 'kol_sourcing', clear_faults: true}, {by: 'kol_sourcing', confirmed: 'yes'}]) {
    const refused = await fetch(url + '/v1/devices/' + encodeURIComponent('web:xhs:default') + '/recover', {method: 'POST', headers, body: JSON.stringify(body)});
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error.code, 'HUMAN_CONFIRMATION_REQUIRED');
    assert.equal(store.devices()[0].quarantined, 1, 'nothing changed');
    assert.equal(store.devices()[0].faults.xiaohongshu, 'CRAWLER_VERIFICATION_REQUIRED');
  }

  // Recover via HTTP API
  const okRes = await fetch(url + '/v1/devices/' + encodeURIComponent('web:xhs:default') + '/recover', {
    method: 'POST',
    headers,
    body: JSON.stringify({by: 'xhs-agent', reason: 'operator_verified_login', confirmed: true}),
  });
  assert.equal(okRes.status, 200);
  const recovered = await okRes.json();
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.device.health, 'ready');
  assert.equal(recovered.device.quarantined, 0);
  assert.deepEqual(recovered.device.faults, {});

  // Durable audit event exists
  const evs = store.events(null, 0, 100).filter(e => e.type === 'device.recovered');
  assert.equal(evs.length, 1);
  assert.equal(evs[0].payload.by, 'xhs-agent');
  assert.equal(evs[0].payload.reason, 'operator_verified_login');
  assert.deepEqual(evs[0].payload.cleared_faults, ['xiaohongshu']);
  assert.equal(evs[0].payload.confirmation, 'operator');

  // Without such a signal an isolated device comes back as before, no confirmation needed
  store.quarantine('web:xhs:default', 'MANUAL_TEST');
  const plain = await fetch(url + '/v1/devices/' + encodeURIComponent('web:xhs:default') + '/recover', {method: 'POST', headers, body: JSON.stringify({by: 'workbench', clear_faults: true, unquarantine: true})});
  assert.equal(plain.status, 200);
  assert.equal(store.devices()[0].quarantined, 0);
  assert.ok(req.id);
});

test('GET /v1/diagnostics/devices/:id and /v1/diagnostics/requests/:id expose structured failure context', async t => {
  const {url, store} = await setup(t);
  store.register({id: 'web:xhs:default', kind: 'web', capabilities: [{platform: 'xiaohongshu', operation: 'post.detail'}]});
  store.register({id: 'android:p1', kind: 'android', serial: 'p1', capabilities: [{platform: 'xiaohongshu', operation: 'post.detail'}]});
  const req = store.submit({schema_version: 'crawler.request.v1', idempotency_key: 'diag-1', platform: 'xiaohongshu', operation: 'post.detail', targets: [{post_id: 'n1'}]}, 'pipeline');
  const claim = store.claim();
  assert.equal(claim.device_id, 'android:p1');
  store.fail(claim, {code: 'OBSERVER_DETACHED', scope: 'device'});

  const devDiagRes = await fetch(url + '/v1/diagnostics/devices/' + encodeURIComponent('android:p1'), {headers});
  assert.equal(devDiagRes.status, 200);
  const devDiag = await devDiagRes.json();
  assert.equal(devDiag.device.id, 'android:p1');
  assert.equal(devDiag.device.health, 'unavailable');
  assert.equal(devDiag.summary.failed_attempts, 1);
  assert.equal(devDiag.summary.error_counts.OBSERVER_DETACHED, 1);
  assert.equal(devDiag.recent_attempts[0].error_code, 'OBSERVER_DETACHED');

  const reqDiagRes = await fetch(url + '/v1/diagnostics/requests/' + req.id, {headers});
  assert.equal(reqDiagRes.status, 200);
  const reqDiag = await reqDiagRes.json();
  assert.equal(reqDiag.request.id, req.id);
  assert.equal(reqDiag.error_summary.OBSERVER_DETACHED, 1);
  assert.deepEqual(reqDiag.recommended_transports, ['web']);
});

test('GET /v1/raw-evidence/:observation_id returns verified JSON, JSON pointer slices, raw bytes, and 304 ETag', async t => {
  const {url, rawEvidence} = await setup(t);
  const payload = Buffer.from(JSON.stringify({code: 0, data: {bvid: 'BV1xx411c7mD', stat: {view: 12345, coin: 88}}}), 'utf8');
  const ref = rawEvidence.capture(payload, {
    platform: 'bili',
    kind: 'post.detail',
    subject: {note_id: 'BV1xx411c7mD'},
    observed_at: '2026-12-08T10:00:00.000Z',
    source: {provider: 'crawler_queue', request_id: 'req-1'},
    outcome: 'success',
  });

  // Full JSON read
  const res = await fetch(url + '/v1/raw-evidence/' + ref.observation_id, {headers});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), `"${ref.sha256}"`);
  const body = await res.json();
  assert.equal(body.sha256, ref.sha256);
  assert.equal(body.observation.platform, 'bili');
  assert.equal(body.data.data.stat.coin, 88);

  // Pointer read
  const ptrRes = await fetch(url + '/v1/raw-evidence/' + ref.observation_id + '?pointer=' + encodeURIComponent('/data/stat'), {headers});
  assert.equal(ptrRes.status, 200);
  const ptrBody = await ptrRes.json();
  assert.deepEqual(ptrBody.data, {view: 12345, coin: 88});

  // Raw bytes read
  const rawRes = await fetch(url + '/v1/raw-evidence/' + ref.observation_id + '?format=raw', {headers});
  assert.equal(rawRes.status, 200);
  assert.equal(await rawRes.text(), payload.toString('utf8'));

  // ETag 304 Not Modified
  const cachedRes = await fetch(url + '/v1/raw-evidence/' + ref.observation_id, {headers: {...headers, 'if-none-match': `"${ref.sha256}"`}});
  assert.equal(cachedRes.status, 304);

  // Missing observation -> 404; bad hex -> 400
  assert.equal((await fetch(url + '/v1/raw-evidence/' + '0'.repeat(64), {headers})).status, 404);
  assert.equal((await fetch(url + '/v1/raw-evidence/not-hex', {headers})).status, 400);
});

test('requests are found by what they asked for, newest first and only in the caller scope', async t => {
  const {store, url} = await setup(t);
  const submit = (key, target, operation = 'profile.posts') => store.submit({schema_version: 'crawler.request.v1', idempotency_key: key, platform: 'xiaohongshu', operation, targets: [target]}, 'pipeline').id;
  let now = 1000; store.now = () => ++now;
  const first = submit('a', {user_id: 'u1'}), second = submit('b', {user_id: 'u1'}); submit('c', {user_id: 'u2'}); submit('d', {user_id: 'u1'}, 'profile.get');
  store.submit({schema_version: 'crawler.request.v1', idempotency_key: 'e', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{user_id: 'u1'}]}, 'other');
  const get = async q => { const r = await fetch(`${url}/v1/requests?${new URLSearchParams(q)}`, {headers}); return [r.status, await r.json()]; };
  const [status, body] = await get({platform: 'xiaohongshu', operation: 'profile.posts', target: 'u1'});
  assert.equal(status, 200); assert.deepEqual(body.requests.map(r => r.id), [second, first]);
  assert.equal((await get({platform: 'xiaohongshu', operation: 'profile.posts', target: 'u1', limit: '1'}))[1].requests.length, 1);
  assert.equal((await get({platform: 'xiaohongshu', operation: 'nope', target: 'u1'}))[0], 400);
  assert.equal((await get({platform: 'xiaohongshu', operation: 'profile.posts'}))[0], 400);
});
