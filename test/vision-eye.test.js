'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Store } = require('../service/store');
const { Watcher } = require('../tools/watcher/watcher');
const { createInputLog } = require('../service/input_log');
const { inspectPhoneFaultVision, parseFaultVision } = require('../tools/watcher/vision_triage');
const { incidentFacts, enrichIncident } = require('../tools/watcher/facts');
const policy = require('../tools/watcher/feishu_policy');

const MIN = 60000;
const LLM = { base_url: 'http://127.0.0.1:18199', model: 'local', reasoning_effort: 'high' };
const ANSWER = { screen_class: 'profile_page', subject: 'target_profile', visible_error: '该账号因违反相关社区规则，已被禁言', confidence: 0.93 };
const PNG = Buffer.alloc(2000, 1);
const tmp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-eye-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const jsonl = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
const reply = (content, seen = []) => async (url, options) => {
  seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
  return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
};

test('inspectPhoneFaultVision runs one screencap and no tap, parses the JSON, and appends one record', async (t) => {
  const dir = tmp(t);
  const argvLog = path.join(dir, 'adb-argv.txt');
  // A stand-in adb records every command the real capture path sends to the phone.
  fs.writeFileSync(path.join(dir, 'adb'), `#!/bin/sh\necho "$@" >> "${argvLog}"\nhead -c 2000 /dev/zero\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = dir + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
  const logFile = path.join(dir, 'watcher', 'vision-triage.jsonl');
  const seen = [];
  const res = await inspectPhoneFaultVision({ serial: 'S1', code: 'XHS_ACCESS_RESTRICTED', op: 'activity.follow', lag_s: 40, llm: LLM, logFile, fetchImpl: reply('```json\n' + JSON.stringify(ANSWER) + '\n```', seen) });
  assert.deepEqual(fs.readFileSync(argvLog, 'utf8').trim().split('\n'), ['-s S1 exec-out screencap -p']);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://127.0.0.1:18199/v1/chat/completions');
  assert.equal(seen[0].headers['X-LLM-Lane'], 'interactive');
  assert.equal(seen[0].body.reasoning_effort, 'none');
  assert.equal(seen[0].body.max_tokens, 256);
  assert.equal(seen[0].body.messages[1].content[1].image_url.url, 'data:image/png;base64,' + Buffer.alloc(2000).toString('base64'));
  const [rec, ...rest] = jsonl(logFile);
  assert.equal(rest.length, 0);
  for (const r of [res, rec]) {
    assert.deepEqual({ screen_class: r.screen_class, subject: r.subject, visible_error: r.visible_error, confidence: r.confidence }, ANSWER);
    assert.equal(r.status, 'ok');
    assert.equal(r.mode, 'diagnose_only');
  }
});

test('every unsuccessful look is recorded too, and a screenshot never goes to a remote model', async (t) => {
  const logFile = path.join(tmp(t), 'v.jsonl');
  let captures = 0;
  const base = { serial: 'S1', code: 'CAPTURE_FAILED', logFile, llm: LLM, capture: async () => { captures++; return PNG; } };
  await inspectPhoneFaultVision({ ...base, llm: null });
  assert.equal(captures, 0, 'no local model: the screen is not even captured');
  await inspectPhoneFaultVision({ ...base, capture: async () => null });
  await inspectPhoneFaultVision({ ...base, fetchImpl: reply('I see a phone.') });
  await inspectPhoneFaultVision({ ...base, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await inspectPhoneFaultVision({ ...base, fetchImpl: async () => ({ ok: false }) });
  assert.deepEqual(jsonl(logFile).map((r) => r.status), ['no_local_model', 'capture_failed', 'unparsable', 'vision_unavailable', 'vision_unavailable']);
  const { localModel } = require('../tools/settings');
  assert.equal(localModel({ LOCAL_LLM_URL: 'https://api.example.com' }), null);
});

test('a screenshot of any size reaches the model byte for byte', async () => {
  for (const size of [49151, 49152, 49153, 200001]) {
    const png = require('node:crypto').randomBytes(size);
    const seen = [];
    await inspectPhoneFaultVision({ serial: 'S1', code: 'X @@IMAGE@@ 该账号', llm: LLM, pngBuffer: png, fetchImpl: reply('{}', seen) });
    const [text, image] = seen[0].body.messages[1].content;
    assert.match(text.text, /X @@IMAGE@@ 该账号/);
    assert.ok(Buffer.from(image.image_url.url.split(',')[1], 'base64').equals(png), String(size));
  }
});

test('values outside the allowed sets become unknown, never a new category', () => {
  assert.deepEqual(parseFaultVision('{"screen_class":"tap_here","subject":"clear_brake","visible_error":7,"confidence":9}'),
    { screen_class: 'unknown', subject: 'unknown', visible_error: '', confidence: 1 });
  assert.equal(parseFaultVision('no json'), null);
});

function fleet(t, vision = ANSWER) {
  const runtime = path.join(tmp(t), 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  let now = Date.UTC(2026, 10, 27, 4);
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  for (const s of ['p', 'q']) store.register({ id: 'android:' + s, kind: 'android', serial: s, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  store.db.exec('CREATE TABLE IF NOT EXISTS activities(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,device_id TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL,note TEXT,created INTEGER NOT NULL,auto_at INTEGER,decided INTEGER,decided_by TEXT,done_at INTEGER,result TEXT)');
  const looks = [];
  const prompts = [];
  const sent = [];
  const w = new Watcher({
    runtime, now: () => now, env: { FEISHU_APP_ID: 'a', FEISHU_APP_SECRET: 's', FEISHU_CHAT_ID: 'c', FEISHU_QUIET_HOURS: 'off' },
    fetchImpl: async (url, options = {}) => {
      const body = JSON.parse(options.body || '{}');
      if (url.includes('chat/completions')) prompts.push({ lane: options.headers['X-LLM-Lane'], body });
      if (url.includes('/im/v1/messages')) sent.push(JSON.parse(body.content).text);
      return { ok: true, json: async () => (url.includes('tenant_access_token') ? { tenant_access_token: 't' } : { code: 0, choices: [{ message: { content: 'x' } }] }) };
    },
  });
  w.newEvents(); // start watching from now
  // The real function with a canned screen and model: its log lines are what production would write.
  w.visionInspect = (args) => { looks.push(args); return inspectPhoneFaultVision({ ...args, llm: LLM, pngBuffer: PNG, fetchImpl: reply(JSON.stringify(vision)) }); };
  const failActivity = (device, kind, code, { payload = {}, detail } = {}) => {
    const id = store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,done_at,result) VALUES(?,?,?,'failed',?,?,?)")
      .run(kind, device, JSON.stringify(payload), now, now, JSON.stringify({ code, detail })).lastInsertRowid;
    store.event(null, 'activity.failed', { device_id: device, kind, code });
    return Number(id);
  };
  return { runtime, store, w, looks, prompts, sent, failActivity, now: () => now, later: (ms) => { now += ms; }, log: path.join(runtime, 'watcher', 'vision-triage.jsonl') };
}

test('an activity brake reaches the model with its operation, target, screen text and the look at the screen (OPPO #185)', async (t) => {
  const f = fleet(t);
  const detail = '该账号因违反相关社区规则，已被禁言';
  createInputLog(path.join(f.runtime, 'input-log'), { now: f.now })('android:p', { kind: 'platform_signal', code: 'XHS_ACCESS_RESTRICTED', labels: [detail] });
  const id = f.failActivity('android:p', 'follow', 'XHS_ACCESS_RESTRICTED', { payload: { nickname: 'Terry' }, detail });
  f.store.event(null, 'device.login_required', { device_id: 'android:p', platform: 'xiaohongshu', code: 'XHS_ACCESS_RESTRICTED' });
  f.later(3 * MIN);
  await f.w.cycle();
  const incidents = jsonl(path.join(f.runtime, 'watcher', 'incidents.jsonl'));
  assert.equal(incidents.length, 1, 'login_required after the activity is the same incident');
  const [i] = incidents;
  assert.equal(i.op, 'activity.follow');
  assert.deepEqual(i.facts.activity, { id, kind: 'follow', target: 'Terry', detail });
  assert.deepEqual(i.labels, [detail]);
  assert.equal(i.facts.input_tail.at(-1).kind, 'platform_signal');
  assert.equal(i.facts.vision.subject, 'target_profile');
  assert.equal(i.facts.vision.lag_s, 180);
  assert.equal(i.analysis.cause, 'target_profile_restricted', 'no longer "unknown"');
  assert.equal(i.facts.platform_signal, true, 'still a platform signal: the brake stands');
  assert.equal(f.looks.length, 1);
  assert.equal(jsonl(f.log)[0].op, 'activity.follow');
  assert.match(f.sent.join('\n'), /during activity\.follow/);
  assert.ok(f.prompts.some((p) => p.lane === 'interactive' && p.body.messages[1].content.includes('Terry')));
});

test('the listed real stops all get a look; item failures, stops by a person and web devices do not', async (t) => {
  const f = fleet(t);
  const run = async (fn) => { fn(); f.later(MIN); await f.w.cycle(); f.later(25 * MIN); };
  const failRead = (error) => {
    f.store.db.prepare("UPDATE devices SET health='ready'").run();
    f.store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'k' + f.now(), platform: 'xiaohongshu', operation: 'post.detail', effort: 'full', targets: [{ post_id: 'n' + f.now() }] });
    f.store.fail(f.store.claim(), error);
  };
  await run(() => failRead({ code: 'CAPTURE_FAILED', scope: 'device' }));
  await run(() => failRead({ code: 'NOT_FOUND', scope: 'item' }));
  await run(() => f.failActivity('android:p', 'follow', 'USER_RESULTS_UNOBSERVED'));
  await run(() => f.failActivity('android:p', 'post', 'PUBLISH_UNCONFIRMED'));
  await run(() => f.failActivity('android:p', 'follow', 'STOP_REQUESTED'));
  await run(() => f.failActivity('web:xhs:default', 'post', 'ACTIVITY_FAILED'));
  await run(() => f.store.event(null, 'device.login_required', { device_id: 'android:q', code: 'LOGIN_OR_VERIFICATION_REQUIRED' }));
  assert.deepEqual(f.looks.map((l) => l.code), ['CAPTURE_FAILED', 'USER_RESULTS_UNOBSERVED', 'PUBLISH_UNCONFIRMED', 'LOGIN_OR_VERIFICATION_REQUIRED']);
});

test('a screen that went dark after the failure is not looked at; a telemetry from before it says nothing', async (t) => {
  const f = fleet(t);
  const asleep = () => fs.writeFileSync(path.join(f.runtime, 'watcher', 'device-telemetry.json'), JSON.stringify({ devices: { p: { collected_at: new Date(f.now()).toISOString(), connection: 'device', display: { wakefulness: 'Asleep' } } } }));
  asleep(); f.later(MIN);
  f.failActivity('android:p', 'follow', 'A_ONE');   // it was woken for this follow
  await f.w.cycle();
  f.later(MIN); f.failActivity('android:p', 'follow', 'B_TWO'); f.later(MIN); asleep();
  await f.w.cycle();
  assert.deepEqual([f.looks.map((l) => l.code), jsonl(f.log).map((r) => r.status)], [['A_ONE'], ['ok', 'skipped_asleep']]);
});

test('looks are capped per cycle, per hour and per repeated fault, and each skipped one is still recorded', async (t) => {
  const f = fleet(t);
  for (const code of ['A_ONE', 'B_TWO', 'C_THREE', 'D_FOUR']) f.failActivity('android:p', 'follow', code);
  f.later(MIN);
  await f.w.cycle();
  f.later(5 * MIN);
  f.failActivity('android:p', 'follow', 'A_ONE');
  await f.w.cycle();
  assert.equal(f.looks.length, 3);
  assert.deepEqual(jsonl(f.log).map((r) => r.status), ['ok', 'ok', 'ok', 'skipped_rate_capped', 'skipped_repeat_capped']);
  for (let i = 0; i < 9; i++) { f.later(MIN); f.failActivity('android:p', 'follow', 'E_' + i); await f.w.cycle(); }
  assert.equal(f.looks.length, 8, 'eight looks an hour');
  assert.equal(jsonl(f.log).length, 14, 'no fault without a line');
});

test('only wording about the viewed profile, or a sure and prompt look, points at the target', () => {
  const at = Date.UTC(2026, 10, 27, 4);
  const causes = (extra) => incidentFacts({ device: 'android:p', code: 'XHS_ACCESS_RESTRICTED', at, ...extra }, {}, []).candidates.map((c) => c.id);
  const eye = { screen_class: 'profile_page', subject: 'target_profile', visible_error: '', confidence: 0.9, lag_s: 60 };
  assert.ok(causes({ labels: ['该账号已被封禁'] }).includes('target_profile_restricted'));
  assert.ok(causes({ vision: eye }).includes('target_profile_restricted'));
  for (const extra of [{ labels: ['你的账号存在异常'] }, { vision: { ...eye, confidence: 0.4 } }, { vision: { ...eye, lag_s: 1200 } }, { vision: { ...eye, subject: 'own_account' } }]) {
    assert.ok(!causes(extra).includes('target_profile_restricted'), JSON.stringify(extra));
  }
  // An activity that failed for another reason lends neither its name nor its target.
  const other = enrichIncident({ device: 'android:p', code: 'PHONE_CAPTCHA', at }, { activities: [{ id: 1, kind: 'dm', state: 'failed', done_at: at, payload: '{"nickname":"X"}', result: '{"code":"DM_SEND_REFUSED"}' }] });
  assert.equal(other.activity, null);
  assert.equal(other.op, undefined);
});

// ---- overnight-held.json ----
const fixedClock = Date.parse('2026-12-11T01:35:00.000Z');

test('a test process cannot write overnight-held.json outside the temp directory', (t) => {
  // The fixer runs this suite in a copy that is itself below /tmp.
  const old = process.env.TMPDIR;
  process.env.TMPDIR = tmp(t);
  t.after(() => { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; });
  const live = path.join(__dirname, '..', 'runtime', 'watcher', 'overnight-held.json');
  const before = fs.existsSync(live) ? fs.readFileSync(live, 'utf8') : null;
  assert.throws(() => policy.recordOvernightHeld(live, { key: 'k', text: 'from a test' }, fixedClock), { code: 'TEST_WRITE_OUTSIDE_TMP' });
  assert.equal(fs.existsSync(live) ? fs.readFileSync(live, 'utf8') : null, before);
});

test('outside tests a caller with a fixed 2026-12-11 clock still stores the real time', (t) => {
  const file = path.join(tmp(t), 'overnight-held.json');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const started = Date.now();
  execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.resolve(__dirname, '../tools/watcher/feishu_policy'))}).recordOvernightHeld(process.argv[1],{key:'k',text:'x'},${fixedClock})`, file], { env });
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const iso of [doc.updated_at, doc.items[0].first_at, doc.items[0].last_at]) assert.ok(Math.abs(Date.parse(iso) - started) < MIN, iso);
});

test('an alert marked reported before it existed counts as unreported again; a true mark stays', async (t) => {
  const f = fleet(t);
  const file = f.w.overnightHeldFile;
  const iso = (ms) => new Date(ms).toISOString();
  const item = (key, reported_at) => ({ key, source: 's', tier: 'action', text: key, first_at: iso(f.now()), last_at: iso(f.now()), count: 1, reported_at });
  fs.writeFileSync(file, JSON.stringify({ schema: 'overnight_held_v1', items: [item('polluted', iso(f.now() - 11 * 24 * 60 * MIN)), item('true', iso(f.now() + 5 * MIN))] }));
  f.later(10 * MIN);
  await f.w.cycle();
  assert.deepEqual(policy.readOvernightHeld(file).unreported.map((i) => i.key), ['polluted']);
  assert.match(fs.readFileSync(path.join(f.runtime, 'watcher', 'journal.md'), 'utf8'), /Overnight alerts restored/);
});
