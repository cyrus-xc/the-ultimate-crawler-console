'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { Store } = require('../service/store');
const { Watcher } = require('../tools/watcher/watcher');
const { gather, unitFindings } = require('../tools/watcher/checkup');
const playbook = require('../tools/watcher/playbook');
const { MAY_CHANGE } = require('../tools/fixer/draft');
const deploy = require('../tools/fixer/deploy');

function tempDir(t, prefix = 'qwen-brain-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('v7 accounts: android devices are seeded and live auth_state updates on success, platform fault, and recovery', (t) => {
  const dir = tempDir(t);
  let now = Date.UTC(2026, 11, 10, 6);
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());

  store.register({
    id: 'android:7e9c701e',
    kind: 'android',
    serial: '7e9c701e',
    capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }],
  });
  let acc = store.accounts({ deviceId: 'android:7e9c701e' });
  assert.equal(acc.length, 1);
  assert.equal(acc[0].auth_state, 'unknown');

  // Successful attempt marks account valid + sets last_verified_at
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'k1', platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'n1' }] });
  const c1 = store.claim('android:7e9c701e');
  now += 5000;
  store.finish(c1, 'succeeded');
  acc = store.accounts({ deviceId: 'android:7e9c701e' });
  assert.equal(acc[0].auth_state, 'valid');
  assert.equal(acc[0].last_verified_at, now);

  // Platform verification failure marks account verification_required
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'k2', platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'n2' }] });
  const c2 = store.claim('android:7e9c701e');
  now += 5000;
  store.fail(c2, { code: 'VERIFICATION_REQUIRED', scope: 'platform' });
  acc = store.accounts({ deviceId: 'android:7e9c701e' });
  assert.equal(acc[0].auth_state, 'verification_required');

  // Confirmed operator recovery restores auth_state to valid (no stale checkup false alarms)
  store.guardedRecover('android:7e9c701e', { confirmed: true, by: 'operator', reason: 'verified' });
  acc = store.accounts({ deviceId: 'android:7e9c701e' });
  assert.equal(acc[0].auth_state, 'valid');
  assert.ok(acc[0].last_verified_at >= now);
});

test('watcher and checkup cover 8-device multi-platform fleet (headless down + accounts auth_state + local-llm-proxy)', async (t) => {
  const dir = tempDir(t);
  let now = Date.UTC(2026, 11, 10, 6);
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());

  store.register({ id: 'headless:bili', kind: 'headless', serial: null, capabilities: [{ platform: 'bili', operation: 'post.detail' }] });
  store.register({ id: 'web:youtube:default', kind: 'web', serial: null, capabilities: [{ platform: 'youtube', operation: 'post.detail' }] });
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='headless:bili'").run();
  store.db.prepare("UPDATE accounts SET auth_state='expired' WHERE device_id='web:youtube:default'").run();

  const facts = gather(store.db, {
    now,
    from: now - 3 * 3600e3,
    units: [
      { id: 'ultimate-crawler.service', enabled: true, active: 'active', result: 'success', ended: null },
      { id: 'local-llm-proxy.service', enabled: true, active: 'inactive', result: 'exit-code', ended: now - 1000 },
    ],
  });
  assert.ok(facts.findings.some((f) => f.kind === 'headless_down' && f.key === 'headless:headless:bili'));
  assert.ok(facts.findings.some((f) => f.kind === 'account_auth' && f.device === 'web:youtube:default'));
  assert.ok(facts.findings.some((f) => f.kind === 'service_down' && f.key === 'service:local-llm-proxy.service'));

  const sent = [];
  const fetchImpl = async (url, opts = {}) => {
    if (url.includes('tenant_access_token')) return { ok: true, json: async () => ({ tenant_access_token: 'tok' }) };
    if (url.includes('/im/v1/messages')) {
      sent.push(JSON.parse(JSON.parse(opts.body).content).text);
      return { ok: true, json: async () => ({ code: 0 }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  const w = new Watcher({ runtime: dir, env: { FEISHU_APP_ID: 'a', FEISHU_APP_SECRET: 's', FEISHU_CHAT_ID: 'c' }, now: () => now, fetchImpl });
  await w.alerts(now);
  assert.ok(sent.some((m) => /YouTube web.*ACCOUNT_AUTH:expired/s.test(m)), 'account auth alert fires immediately');
  assert.ok(!sent.some((m) => /Bilibili headless.*DEVICE_DOWN/s.test(m)), 'headless down waits 15 min grace');
  now += 16 * 60e3;
  await w.alerts(now);
  assert.ok(sent.some((m) => /Bilibili headless.*DEVICE_DOWN:unavailable/s.test(m)), 'headless down alerts after 15 min');
});

test('playbook loader reads rules + supervisor lessons and stays bounded', (t) => {
  const dir = tempDir(t);
  playbook.appendLesson(dir, { at: '2026-12-10T22:00Z', scope: 'operator', rule: 'Never retry LOGIN_REQUIRED', evidence: 'verified' });
  const ctx = playbook.loadContext({ runtime: dir });
  assert.match(ctx, /\[Operating Playbook\]/);
  assert.match(ctx, /\[Supervisor Lessons\]/);
  assert.match(ctx, /Never retry LOGIN_REQUIRED/);
});

test('fixer Wave 1 MAY_CHANGE allows bili/youtube/douyin read adapters and classifyTier enforces strict Tier 1 boundaries', () => {
  assert.ok(MAY_CHANGE.test('adapters/bili/adapter.js'));
  assert.ok(MAY_CHANGE.test('adapters/youtube/adapter.js'));
  assert.ok(MAY_CHANGE.test('adapters/media-web/adapter.js'));
  assert.ok(MAY_CHANGE.test('adapters/douyin-web/adapter.js'));
  assert.ok(!MAY_CHANGE.test('service/pacer.js'));
  assert.ok(!MAY_CHANGE.test('adapters/xhs-phone/social.js'));

  const smallSafe = deploy.classifyTier({
    status: 'draft',
    reviewed: true,
    files: ['adapters/bili/adapter.js', 'test/media-web.test.js'],
    diffText: 'diff --git a/adapters/bili/adapter.js b/adapters/bili/adapter.js\n+const x = data?.stat?.view ?? null;\n-const x = data.stat.view;\n',
  });
  assert.equal(smallSafe.tier, 1);

  const coreFile = deploy.classifyTier({
    status: 'draft',
    reviewed: true,
    files: ['service/store.js', 'test/queue.test.js'],
    diffText: 'diff --git a/service/store.js b/service/store.js\n+const a = 1;\n',
  });
  assert.equal(coreFile.tier, 2);
  assert.ok(coreFile.reasons.some((r) => r.startsWith('file_requires_tier2')));

  const forbidden = deploy.classifyTier({
    status: 'draft',
    reviewed: true,
    files: ['adapters/bili/adapter.js', 'test/media-web.test.js'],
    diffText: 'diff --git a/adapters/bili/adapter.js b/adapters/bili/adapter.js\n+const bypass = true;\n',
  });
  assert.equal(forbidden.tier, 2);
  assert.ok(forbidden.reasons.some((r) => r.startsWith('forbidden_token')));
});

test('canary evaluator promotes on 3 clean reads and triggers revert on 3 recurring failures', (t) => {
  const dir = tempDir(t);
  let now = Date.UTC(2026, 11, 10, 8);
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'headless:bili', kind: 'headless', serial: null, capabilities: [{ platform: 'bili', operation: 'post.detail' }] });

  const deployedAt = now;
  const canary = { status: 'watching', draft_id: 'd1', commit: 'abc', device: 'headless:bili', op: 'post.detail', failure: 'PARSE_ERROR', deployed_at: deployedAt };

  for (let i = 0; i < 3; i++) {
    now += 1000;
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'ok-' + i, platform: 'bili', operation: 'post.detail', targets: [{ post_id: 'BV' + i }] });
    const c = store.claim('headless:bili');
    now += 1000;
    store.finish(c, 'succeeded');
  }
  assert.equal(deploy.evaluateCanary(store.db, canary, now).action, 'promote');

  const deployedAt2 = now;
  const canary2 = { ...canary, deployed_at: deployedAt2 };
  for (let i = 0; i < 3; i++) {
    now += 1000;
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'bad-' + i, platform: 'bili', operation: 'post.detail', targets: [{ post_id: 'BVbad' + i }] });
    const c = store.claim('headless:bili');
    now += 1000;
    store.fail(c, { code: 'PARSE_ERROR', scope: 'item' });
  }
  assert.equal(deploy.evaluateCanary(store.db, canary2, now).action, 'revert');
});

test('maybeAutoDeploy applies clean Tier 1 diff, commits, and canary checkCanary reverts on regression', (t) => {
  const root = tempDir(t, 'auto-deploy-');
  const repo = path.join(root, 'repo');
  const drafts = path.join(root, 'fix-drafts');
  fs.mkdirSync(path.join(repo, 'adapters', 'bili'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'adapters', 'bili', 'adapter.js'), 'exports.val = () => 1;\n');
  fs.writeFileSync(path.join(repo, 'test', 'media-web.test.js'), 'const assert=require("node:assert/strict");\n');
  const g = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
  g('init', '-q');
  g('config', 'user.name', 'test');
  g('config', 'user.email', 'test@local');
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  const base = g('rev-parse', 'HEAD').stdout.trim();

  const draftId = '20261210-2200-PARSE_ERROR';
  const ddir = path.join(drafts, draftId);
  fs.mkdirSync(ddir, { recursive: true });
  const diff = [
    'diff --git a/adapters/bili/adapter.js b/adapters/bili/adapter.js',
    '--- a/adapters/bili/adapter.js',
    '+++ b/adapters/bili/adapter.js',
    '@@ -1 +1 @@',
    '-exports.val = () => 1;',
    '+exports.val = () => 2;',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ddir, 'change.diff'), diff);
  const report = {
    schema: 'fix_draft_v1',
    status: 'draft',
    tier: 1,
    base,
    files: ['adapters/bili/adapter.js'],
    request: { device: 'headless:bili', op: 'post.detail', failure: 'PARSE_ERROR' },
    cause: 'wrong value',
    change: 'return 2',
  };
  fs.writeFileSync(path.join(ddir, 'report.json'), JSON.stringify(report));

  let now = Date.UTC(2026, 11, 10, 9);
  const res = deploy.maybeAutoDeploy({
    repo,
    dir: drafts,
    draftId,
    report,
    state: { auto_deploys: {} },
    now,
    env: { FIX_AUTO_DEPLOY_TIER1: '1' },
    runTests: () => ({ ok: true, out: 'ok' }),
    restart: false,
  });
  assert.equal(res.deployed, true);
  assert.match(fs.readFileSync(path.join(repo, 'adapters', 'bili', 'adapter.js'), 'utf8'), /=> 2/);

  // Simulate 3 recurring failures -> canary auto-reverts commit
  const store = new Store(path.join(root, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'headless:bili', kind: 'headless', serial: null, capabilities: [{ platform: 'bili', operation: 'post.detail' }] });
  for (let i = 0; i < 3; i++) {
    now += 1000;
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'reg-' + i, platform: 'bili', operation: 'post.detail', targets: [{ post_id: 'BVr' + i }] });
    const c = store.claim('headless:bili');
    now += 1000;
    store.fail(c, { code: 'PARSE_ERROR', scope: 'item' });
  }
  const rev = deploy.checkCanary({ repo, db: store.db, dir: drafts, now, restart: false });
  assert.equal(rev.status, 'canary_reverted');
  assert.match(fs.readFileSync(path.join(repo, 'adapters', 'bili', 'adapter.js'), 'utf8'), /=> 1/);
});


test('parsePhoneActivity / phoneActivityEnabled supports both 1 and comma-separated device ids (OPPO phoneMultiplex fix)', () => {
  const { parsePhoneActivity, phoneActivityEnabled } = require('../service/main');
  assert.equal(phoneActivityEnabled(parsePhoneActivity('1'), 'android:c7dee0b3'), true);
  const list = parsePhoneActivity('android:7e9c701e, android:c7dee0b3');
  assert.equal(phoneActivityEnabled(list, 'android:7e9c701e'), true);
  assert.equal(phoneActivityEnabled(list, 'android:c7dee0b3'), true);
  assert.equal(phoneActivityEnabled(list, 'android:other'), false);
  assert.equal(phoneActivityEnabled(parsePhoneActivity(''), 'android:c7dee0b3'), false);
});

test('markAccountValid and recoverDevice without platform clear stale verification_required auth_state', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-auth-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1796900000000;
  const store = new Store(path.join(dir, 'q.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  store.updateAccount('account:xiaohongshu:android:7e9c701e', { auth_state: 'verification_required' });
  // Whole-device recoverDevice (platform=null) when no faults remain clears stale auth_state
  store.recoverDevice('android:7e9c701e', { stopped: true });
  assert.equal(store.accounts({ deviceId: 'android:7e9c701e' })[0].auth_state, 'valid');
  // markAccountValid restores valid after authenticated activity (DM/inbox/follow)
  store.updateAccount('account:xiaohongshu:android:7e9c701e', { auth_state: 'verification_required' });
  now += 3000;
  store.markAccountValid('android:7e9c701e', 'xiaohongshu', now);
  const acc = store.accounts({ deviceId: 'android:7e9c701e' })[0];
  assert.equal(acc.auth_state, 'valid');
  assert.equal(acc.last_verified_at, now);
});

test('Q4 No-LTE shared-IP guard: phone_cross_stagger_s=30 staggers Redmi and OPPO XHS crawls while web and Douyin stay unaffected', (t) => {
  const { Pacer } = require('../service/pacer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-phone-stagger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 13, 6, 0, 0); // 14:00 CST
  const store = new Store(path.join(dir, 'q.db'), { now: () => now });
  t.after(() => store.close());
  const xhsCaps = [{ platform: 'xiaohongshu', operation: 'profile.posts' }];
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: xhsCaps });
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [...xhsCaps, { platform: 'douyin', operation: 'place.posts' }] });
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: xhsCaps });

  const pacer = new Pacer(store, {
    android: { phone_cross_stagger_s: 30, daily_cap: 100, gap_s: { median: 8, sigma: 0.2, min: 5, max: 15 }, burst: [10, 20], break_s: [60, 120], start_stagger_s: [0, 0] },
    web: { daily_cap: 160, gap_s: { median: 5, sigma: 0.2, min: 3, max: 10 }, burst: [10, 20], break_s: [60, 120], start_stagger_s: [0, 0] },
    brake: { codes: [] },
  }, { now: () => now });

  // Redmi claims an XHS profile.posts unit -> in-flight attempt blocks OPPO XHS, NOT web or OPPO Douyin
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'k-cross-1', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: 'u1' }] });
  const c = store.claim('android:7e9c701e');
  assert.ok(c);
  assert.equal(pacer.excludes('android:c7dee0b3', 'profile.posts', now), true, 'in-flight Redmi XHS blocks OPPO XHS');
  assert.equal(pacer.excludes('android:c7dee0b3', 'place.posts', now), false, 'OPPO Douyin POI is unaffected');
  assert.equal(pacer.excludes('web:xhs:default', 'profile.posts', now), false, 'web:xhs:default runs at full speed');

  // Redmi finishes -> OPPO still staggered for 30s, then unblocks at +31s
  now += 5000;
  store.finish(c, 'succeeded');
  assert.equal(pacer.excludes('android:c7dee0b3', 'profile.posts', now + 15000), true, 'OPPO staggered at +15s');
  assert.equal(pacer.excludes('android:c7dee0b3', 'profile.posts', now + 31000), false, 'OPPO unblocked after 30s');
});
