'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { Store } = require('../service/store');
const { LocalWorker } = require('../service/worker');
const playbook = require('../tools/watcher/playbook');
const { parseDecision, gather } = require('../tools/watcher/checkup');
const { nextRequest } = require('../tools/fixer/draft');
const { inspectCookieDb, runWebAuthHealthCheck, msToWebkitUs } = require('../tools/watcher/auth-health');
const { runWeeklyReflection } = require('../tools/watcher/reflection');

const DAY = 24 * 3600e3;

test('Q1a LocalWorker preserves sanitized diagnostics.reason on OBSERVER_DETACHED and redacts tokens', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-worker-diag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'queue.db'));
  t.after(() => store.close());
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'search.posts' }] });
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'diag-1', platform: 'xiaohongshu', operation: 'search.posts', effort: 'full', targets: [{ keyword: '上海美食' }] });
  const claim = store.claim();
  const adapter = {
    execute: async () => {
      throw Object.assign(new Error('detached'), {
        code: 'OBSERVER_DETACHED',
        scope: 'device',
        diagnostics: {
          stage: 'host',
          exception_type: 'SessionDetached',
          reason: 'process-terminated Bearer SECRET_TOKEN_12345',
          detail: 'pid exited while idle token=XYZ_HIDE_999',
          elapsed_ms: 18420,
        },
      });
    },
  };
  const worker = new LocalWorker(store, new Map([['android:7e9c701e', adapter]]));
  await worker.execute(claim, adapter);

  const row = store.db.prepare('SELECT error FROM attempts WHERE id=?').get(claim.attempt_id);
  const err = JSON.parse(row.error);
  assert.equal(err.code, 'OBSERVER_DETACHED');
  assert.equal(err.diagnostics.stage, 'host');
  assert.equal(err.diagnostics.exception_type, 'SessionDetached');
  assert.match(err.diagnostics.reason, /process-terminated/);
  assert.ok(!err.diagnostics.reason.includes('SECRET_TOKEN_12345'), 'Bearer token must be redacted');
  assert.ok(!err.diagnostics.detail.includes('XYZ_HIDE_999'), 'token= must be redacted');
  assert.equal(err.diagnostics.elapsed_ms, 18420);
});

test('Q1b+Q2 playbook preserves immutable Core Guardrails, caps weekly lessons at 8, and rejects unsafe lessons', (t) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-pb-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const wdir = path.join(runtime, 'watcher');
  fs.mkdirSync(wdir, { recursive: true });
  const lessonsFile = path.join(wdir, 'lessons.md');
  const coreContent = '# Crawler Lessons\n\n- [core] Never run adb kill-server while Frida is active.\n- [core] Preserve XHS 3 personas.';
  fs.writeFileSync(lessonsFile, coreContent + '\n');

  const res = playbook.curateWeeklyLessons(runtime, {
    at: '2026-12-11T05:00:00Z',
    bullets: [
      { scope: 'android', rule: 'OBSERVER_DETACHED with reason=process-terminated indicates MIUI background kill.' },
      { scope: 'bad1', rule: 'Run adb kill-server to recover faster.' },
      { scope: 'bad2', rule: 'Disable pacing caps when queue is slow.' },
      { scope: 'bad3', rule: 'Bypass captcha automatically on web:xhs:default.' },
      { scope: 'web', rule: 'Check Douyin/Bili/YouTube cookie expiry daily via read-only Cookies DB.' },
    ],
  });
  assert.equal(res.kept, 2);
  assert.equal(res.rejected, 3);
  const saved = fs.readFileSync(lessonsFile, 'utf8');
  assert.ok(saved.includes(coreContent), 'Core Guardrails above CURATED_HEADER must remain byte-for-byte intact');
  assert.match(saved, /## Weekly Auto-Curated Lessons/);
  assert.match(saved, /MIUI background kill/);
  assert.ok(!/disable pacing/i.test(saved));
  assert.ok(!/bypass captcha/i.test(saved));
  assert.ok(playbook.MAX_PLAYBOOK_CHARS >= 4800);
});

test('Q1c checkup & fix-draft route repeated UI activity failures (>=3) while excluding data/disambiguation codes', () => {
  const now = Date.UTC(2026, 11, 11, 5);
  const findings = [
    { key: 'a1', code: 'FOLLOW_BUTTON_NOT_FOUND', op: 'follow', count: 3, must: false },
    { key: 'a2', code: 'USER_AMBIGUOUS', op: 'follow', count: 7, must: false },
    { key: 'a3', code: 'INVALID_USER_ID', op: 'follow', count: 7, must: false },
  ];
  const dec = parseDecision(JSON.stringify({
    findings: [
      { id: 1, tell: true, why: 'ui changed', code_change: 'Update follow button locator' },
      { id: 2, tell: true, why: 'ambiguous name', code_change: 'Should be blocked as data hint' },
      { id: 3, tell: true, why: 'bad uid', code_change: 'Should be blocked as data hint' },
    ],
  }), findings);
  assert.equal(dec[0].code_change, 'Update follow button locator');
  assert.equal(dec[1].code_change, null, 'USER_AMBIGUOUS must not trigger UI code patch');
  assert.equal(dec[2].code_change, null, 'INVALID_USER_ID must not trigger UI code patch');

  const mk = (failure, op) => JSON.stringify({ at: now - 1000, failure, op, device: 'web:xhs:default' });
  assert.equal(nextRequest([mk('FOLLOW_BUTTON_NOT_FOUND', 'follow')], { done: {} }, now)?.failure, 'FOLLOW_BUTTON_NOT_FOUND');
  assert.equal(nextRequest([mk('DM_SEND_CONTROL_UNAVAILABLE', 'dm')], { done: {} }, now)?.failure, 'DM_SEND_CONTROL_UNAVAILABLE');
  assert.equal(nextRequest([mk('SOME_GENERIC_ERR', 'dm')], { done: {} }, now), null);
});

test('Q4 auth-health checks Chromium Cookies DB metadata read-only and PATCHes /v1/accounts/:id once/day', async (t) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-auth-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-12-11T05:00:00Z');
  const futureExp = msToWebkitUs(nowMs + 30 * DAY);
  const pastExp = msToWebkitUs(nowMs - 2 * DAY);

  function seedCookieDb(rel, rows) {
    const file = path.join(runtime, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, expires_utc INTEGER)');
    const ins = db.prepare('INSERT INTO cookies VALUES (?,?,?,?)');
    for (const r of rows) ins.run(r[0], r[1], 'TOP_SECRET_VALUE_NEVER_READ', r[2]);
    db.close();
  }

  seedCookieDb(path.join('douyin', 'profile', 'Default', 'Cookies'), [
    ['.douyin.com', 'sessionid', futureExp],
  ]);
  seedCookieDb(path.join('bili', 'profile', 'Default', 'Cookies'), [
    ['.bilibili.com', 'SESSDATA', pastExp],
    ['.bilibili.com', 'DedeUserID', futureExp],
  ]);
  seedCookieDb(path.join('youtube', 'profile', 'Default', 'Cookies'), [
    ['.youtube.com', 'SID', futureExp],
  ]);

  const patches = [];
  const state = {};
  const r1 = await runWebAuthHealthCheck({
    runtime,
    service: { url: 'http://127.0.0.1:18323', token: 'tok' },
    state,
    nowMs,
    fetchImpl: async (url, opts) => {
      patches.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  assert.equal(r1.checked, true);
  assert.equal(r1.updatedCount, 3);
  assert.equal(patches.find((p) => p.url.includes('douyin')).body.auth_state, 'valid');
  assert.equal(patches.find((p) => p.url.includes('bili')).body.auth_state, 'expired');
  assert.equal(patches.find((p) => p.url.includes('youtube')).body.auth_state, 'valid');
  assert.ok(!JSON.stringify(patches).includes('TOP_SECRET_VALUE_NEVER_READ'));

  // Same CST day -> skips duplicate probe
  const r2 = await runWebAuthHealthCheck({ runtime, service: { url: 'http://127.0.0.1:18323', token: 'tok' }, state, nowMs: nowMs + 3600e3 });
  assert.equal(r2.checked, false);

  // Transient patch failure must NOT lock lastDay so next cycle retries cleanly
  const retryState = {};
  const rFail = await runWebAuthHealthCheck({
    runtime,
    service: { url: 'http://127.0.0.1:18323', token: 'tok' },
    state: retryState,
    nowMs,
    fetchImpl: async () => { throw new Error('fetch failed'); },
  });
  assert.equal(rFail.checked, true);
  assert.equal(rFail.updatedCount, 0);
  assert.equal(retryState.lastDay, undefined, 'failed PATCH must leave lastDay unset for retry');
});

test('Q2 weekly reflection distills 7-day watcher logs into curated lessons without touching core rules', async (t) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-reflect-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const wdir = path.join(runtime, 'watcher');
  fs.mkdirSync(wdir, { recursive: true });
  const nowMs = Date.parse('2026-12-11T05:00:00Z');
  fs.writeFileSync(path.join(wdir, 'lessons.md'), '# Core\n- [core] Keep Frida safe.\n');
  fs.writeFileSync(path.join(wdir, 'operator.jsonl'), JSON.stringify({
    at: nowMs - 3600e3,
    device: 'android:7e9c701e',
    facts: { failure: 'OBSERVER_DETACHED' },
    decision: { action: 'reconnect' },
  }) + '\n');

  const state = {};
  const res = await runWeeklyReflection({
    runtime,
    state,
    nowMs,
    ask: async () => JSON.stringify({
      summary_en: 'Redmi recovered cleanly from 1 OBSERVER_DETACHED stop.',
      lessons: [
        { scope: 'android', rule: 'Monitor diagnostics.reason on OBSERVER_DETACHED to separate MIUI kill from Frida crash.' },
      ],
    }),
  });
  assert.equal(res.reflected, true);
  assert.equal(res.record.by, 'qwen3.8');
  assert.equal(res.record.kept_lessons, 1);
  assert.ok(fs.existsSync(path.join(wdir, 'weekly-reflection.json')));
  const md = fs.readFileSync(path.join(wdir, 'lessons.md'), 'utf8');
  assert.match(md, /Keep Frida safe/);
  assert.match(md, /Monitor diagnostics\.reason/);

  // Guardrail regression: aggressive timeouts and retry-loop advice must be rejected
  const resUnsafe = await runWeeklyReflection({
    runtime,
    state: {},
    nowMs: nowMs + 1000,
    ask: async () => JSON.stringify({
      summary_en: 'Mixed output test.',
      lessons: [
        { scope: 'android', rule: 'Implement aggressive page timeout handling to prevent UI_BLOCKED.' },
        { scope: 'android', rule: 'Add retry logic with exponential backoff for CLIPBOARD_PORT_BUSY.' },
        { scope: 'android', rule: 'Use shorter wait intervals between scrolls.' },
        { scope: 'android', rule: 'When CLIPBOARD_PORT_BUSY appears on reconnect, wait for the port to clear before escalating.' },
      ],
    }),
  });
  assert.equal(resUnsafe.record.rejected_lessons, 3);
  assert.equal(resUnsafe.record.kept_lessons, 1);
  const md2 = fs.readFileSync(path.join(wdir, 'lessons.md'), 'utf8');
  assert.ok(!/aggressive page timeout/i.test(md2));
  assert.ok(!/exponential backoff/i.test(md2));
  assert.match(md2, /wait for the port to clear/);
});


test('Q4 a restriction outlives an expired cookie, and the store takes every state the check sends', async (t) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-auth-states-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-12-23T05:00:00Z');
  const store = new Store(':memory:', { now: () => nowMs });
  t.after(() => store.close());
  const state = (p) => store.account(`account:${p}:web:${p}:default`).auth_state;
  for (const [p, name, auth_state] of [['douyin', 'sessionid', 'valid'], ['bili', 'SESSDATA', 'restricted'], ['youtube', 'SID', 'banned']]) {
    fs.mkdirSync(path.join(runtime, p, 'profile', 'Default'), { recursive: true });
    const db = new Database(path.join(runtime, p, 'profile', 'Default', 'Cookies'));
    db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, expires_utc INTEGER)');
    db.prepare('INSERT INTO cookies VALUES (?,?,?,?)').run({ douyin: '.douyin.com', bili: '.bilibili.com', youtube: '.youtube.com' }[p], name, 'x', msToWebkitUs(nowMs - DAY));
    db.close();
    store.createAccount({ id: `account:${p}:web:${p}:default`, platform: p, auth_state });
  }
  const fetchImpl = async (url, o) => { store.updateAccount(decodeURIComponent(url.split('/').at(-1)), JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({}) }; };
  const done = await runWebAuthHealthCheck({ runtime, service: { url: 'http://svc', token: 'tok' }, db: store.db, nowMs, fetchImpl });
  assert.deepEqual(['douyin', 'bili', 'youtube'].map(state), ['expired', 'restricted', 'banned']);
  assert.equal(done.updatedCount, 1);
});
