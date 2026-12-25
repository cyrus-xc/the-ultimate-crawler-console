'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { Store } = require('../service/store');
const { Watcher, explainAlert } = require('../tools/watcher/watcher');
const { Guard } = require('../tools/watcher/guard');
const { openEpisodes, uiSig, estimateTokens, BREAKER_MS } = require('../tools/brain/episodes');
const { assess } = require('../tools/watcher/memory');

const MIN = 60000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 10, 27, 4);
const tmp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
function open(t) {
  let now = START;
  const brain = openEpisodes({ runtime: tmp(t), now: () => now });
  t.after(() => brain.close());
  const add = (extra = {}) => brain.recordEpisode({ device_id: 'android:p', error_code: 'OBSERVER_DETACHED', tool_name: 'reconnect', ...extra });
  return { brain, add, now: () => now, later: (ms) => { now += ms; } };
}

// The fixer runs this suite in a copy that is itself below /tmp, where the repository would count as temporary.
function narrowTmp(t) {
  const old = process.env.TMPDIR;
  process.env.TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'narrow-'));
  t.after(() => { fs.rmSync(process.env.TMPDIR, { recursive: true, force: true }); if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; });
}
test('episodes.db is WAL with the agreed columns, and a test cannot open one outside the temp directory', (t) => {
  const { brain } = open(t);
  assert.equal(brain.db.pragma('journal_mode', { simple: true }), 'wal');
  assert.deepEqual(brain.db.prepare('SELECT name FROM pragma_table_info(?)').all('episodes').map((c) => c.name),
    ['id', 'ts_ms', 'surface', 'device_id', 'platform', 'op_kind', 'error_code', 'ui_sig', 'vision_class', 'vision_subject', 'evidence_json', 'hypothesis',
      'tool_name', 'tool_args_json', 'decided_by', 'verify_due_ms', 'verify_status', 'verify_detail_json', 'human_note']);
  narrowTmp(t);
  assert.throws(() => openEpisodes({ runtime: path.join(__dirname, '..', 'runtime') }), { code: 'TEST_WRITE_OUTSIDE_TMP' });
});

test('an hourly checkpoint brings the memory into episodes.db itself, and the file beside it stays small', async (t) => {
  const { brain, add } = open(t);
  // What a copy of episodes.db alone would hold.
  const alone = () => { const copy = brain.file + '.copy'; fs.copyFileSync(brain.file, copy); const db = new Database(copy, { readonly: true }); try { return db.prepare('SELECT count(*) n FROM episodes').get().n; } catch { return 0; } finally { db.close(); } };
  for (let i = 0; i < 40; i++) add({ hypothesis: 'x'.repeat(390) });
  assert.equal(alone(), 0, 'only in the -wal file so far');
  const { busy, log, checkpointed } = brain.checkpoint();
  assert.deepEqual([busy, log === checkpointed, alone()], [0, true, 40]);
  brain.db.transaction(() => { for (let i = 0; i < 9000; i++) add({ hypothesis: 'x'.repeat(390) }); })();
  assert.ok(fs.statSync(brain.file + '-wal').size > 3e6, 'a burst may be large');
  brain.checkpoint(); add();
  assert.ok(fs.statSync(brain.file + '-wal').size <= 1024 * 1024, 'and is given back with the next write');

  const calls = [];
  const w = Object.assign(Object.create(Watcher.prototype), { _brain: { checkpoint: () => calls.push(1) } });
  for (const minutes of [0, 5, 55, 60, 65, 125]) w.checkpointMemory(minutes * MIN);
  assert.equal(calls.length, 3, 'once an hour');
});

test('retrieval gives the same case first, then similar ones by text, Chinese labels and human notes included', (t) => {
  const { brain, add, later } = open(t);
  const sig = uiSig(['升级提示弹窗', 'Install now', '3 min']);
  assert.equal(sig, '升级提示弹窗|install now|# min');
  const plain = add(); later(MIN);
  const sameScreen = add({ ui_sig: sig, vision_class: 'popup' }); later(MIN);
  const newest = add(); later(MIN);
  const fourth = add({ ui_sig: 'x' }); later(MIN);
  const otherPhone = add({ device_id: 'android:q', error_code: 'APP_NOT_READY', ui_sig: '系统升级提示弹窗出现' });
  const noted = add({ device_id: 'android:q', error_code: 'UNRELATED', human_note: 'the observer was detached by an update' });
  const unrelated = add({ device_id: 'android:q', error_code: 'ZZZZ' });
  const r = brain.retrieveRelevantEpisodes({ device_id: 'android:p', error_code: 'OBSERVER_DETACHED', ui_sig: sig, vision_class: 'popup' });
  assert.deepEqual(r.exact.map((e) => e.id), [sameScreen, fourth, newest], 'same screen first, then newest');
  assert.ok(!r.exact.some((e) => e.id === plain));
  assert.deepEqual(r.similar.map((e) => e.id).sort((a, b) => a - b), [otherPhone, noted]);
  assert.ok(!r.text.includes('#' + unrelated + ' '));
  assert.equal(brain.retrieveRelevantEpisodes({ device_id: 'android:none', error_code: 'QQQQ"OR"' }).text, '', 'quotes in a code cannot break the query');
});

test('the text for the model stays within 600 tokens and names blocked tools first', (t) => {
  const { brain, add, now } = open(t);
  for (let i = 0; i < 6; i++) add({ device_id: i % 2 ? 'android:q' : 'android:p', hypothesis: '观察'.repeat(200), human_note: '备注'.repeat(200), ui_sig: '标签'.repeat(80) });
  for (let i = 0; i < 2; i++) brain.finalizeVerification(add(), 'still_failing');
  const { text } = brain.retrieveRelevantEpisodes({ device_id: 'android:p', error_code: 'OBSERVER_DETACHED', now: now() });
  assert.match(text.split('\n')[0], /^BLOCKED reconnect for OBSERVER_DETACHED: failed 2x/);
  assert.ok(estimateTokens(text) <= 600, String(estimateTokens(text)));
});

test('two failures in 24 h block that tool for that device and code only, for 24 h', (t) => {
  const { brain, add, now, later } = open(t);
  const isOpen = (tool = 'reconnect', code = 'OBSERVER_DETACHED', device = 'android:p') => brain.isOpen(device, code, tool, now());
  assert.equal(brain.finalizeVerification(add(), 'still_failing').tripped, false);
  later(25 * HOUR);
  assert.equal(brain.finalizeVerification(add(), 'regressed').tripped, false, 'the first strike is older than 24 h');
  assert.equal(isOpen(), false);
  later(HOUR);
  const second = add();
  const r = brain.finalizeVerification(second, 'still_failing');
  assert.deepEqual([r.tripped, r.fail_count, r.open_until_ms], [true, 2, now() + BREAKER_MS]);
  assert.equal(brain.finalizeVerification(second, 'still_failing').changed, false, 'one episode is one strike');
  assert.equal(isOpen(), true);
  assert.deepEqual([isOpen('rest'), isOpen('reconnect', 'APP_NOT_READY'), isOpen('reconnect', 'OBSERVER_DETACHED', 'android:q')], [false, false, false]);
  later(24 * HOUR - 1);
  assert.equal(isOpen(), true);
  later(1);
  assert.equal(isOpen(), false);
  const { healed_count, breaker_trips } = brain.scorecard(now() - 25 * HOUR, now());
  assert.deepEqual([healed_count, breaker_trips], [0, 1]);
});

test('an outcome is judged from what the device did afterwards', () => {
  const episode = { error_code: 'X', verify_detail_json: '{}' };
  const ready = { health: 'ready', quarantined: 0 };
  const down = { health: 'unavailable', quarantined: 0 };
  const ok = { ok: true, code: null };
  const run = (extra) => assess({ episode, device: ready, reads: [], anchor: 0, now: 20 * MIN, ...extra });
  assert.equal(run({}).status, 'healed');
  assert.equal(run({ now: 5 * MIN }).defer, 15 * MIN, 'two good minutes are not yet healed');
  assert.equal(run({ device: down }).status, 'still_failing');
  assert.equal(run({ device: down, reads: [{ ok: false, code: 'X' }] }).status, 'still_failing');
  assert.equal(run({ device: down, reads: [ok, { ok: false, code: 'X' }] }).status, 'regressed');
  assert.equal(run({ device: down, episode: { ...episode, verify_detail_json: '{"first_check":"ok"}' }, reads: [{ ok: false, code: 'X' }] }).status, 'regressed');
  assert.equal(run({ device: down, reads: [ok, { ok: false, code: 'Y' }] }).status, 'healed', 'a later, different stop');
  assert.equal(run({ device: down, reads: [{ ok: false, code: 'UI_BLOCKED_BY_OVERLAY' }] }).status, 'still_failing');
  assert.equal(run({ reads: [{ ok: false, code: 'XHS_ACCESS_RESTRICTED' }] }).status, 'escalated', 'a platform signal is no strike against the tool');
  assert.equal(run({ device: { health: 'disconnected' } }).status, 'escalated');
});

// ---- in the watcher ----
let key = 0;
function fleet(t, { answer = 'x', guard = false } = {}) {
  const runtime = path.join(tmp(t), 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  let now = START;
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  store.register({ id: 'android:p', kind: 'android', serial: 'p', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const repairs = [];
  const modes = [];
  const asked = [];
  const sent = [];
  const w = new Watcher({
    runtime, now: () => now, service: { url: 'http://127.0.0.1:1', token: 'k' },
    env: { FEISHU_APP_ID: 'a', FEISHU_APP_SECRET: 's', FEISHU_CHAT_ID: 'c', FEISHU_QUIET_HOURS: 'off' },
    fetchImpl: async (url, options = {}) => {
      const body = JSON.parse(options.body || '{}');
      if (url.includes('repair-connection')) {
        repairs.push(now);
        store.db.prepare("UPDATE devices SET health='ready'").run();
        return { ok: true, json: async () => ({ health: 'ready' }) };
      }
      if (url.includes('/v1/devices/mode')) modes.push(body.mode);
      if (url.includes('chat/completions') && body.messages[0].content.startsWith('You operate the phones')) asked.push({ lane: options.headers['X-LLM-Lane'], system: body.messages[0].content, facts: JSON.parse(body.messages[1].content) });
      if (url.includes('/im/v1/messages')) sent.push(JSON.parse(body.content).text);
      return { ok: true, json: async () => (url.includes('tenant_access_token') ? { tenant_access_token: 't' } : { code: 0, choices: [{ message: { content: answer } }] }) };
    },
  });
  if (guard) w.guard = new Guard(w);
  t.after(() => w._brain?.close());
  const read = (error) => {
    key++;
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'b' + key, platform: 'xiaohongshu', operation: 'post.detail', effort: 'full', targets: [{ post_id: 'n' + key }] });
    const claim = store.claim();
    now += 5000;
    if (error) store.fail(claim, { code: error, scope: 'device' }); else store.finish(claim, 'succeeded');
  };
  const later = async (ms) => { now += ms; await w.cycle(); };
  const scorecard = () => { w.writeDailySummarySnapshot(now); return JSON.parse(fs.readFileSync(path.join(runtime, 'watcher', 'daily-summary-latest.json'), 'utf8')).auto_heal_scorecard; };
  return { w, read, later, repairs, modes, asked, sent, scorecard, now: () => now };
}

test('a fix that holds for 15 minutes is counted as healed in the daily scorecard', async (t) => {
  const f = fleet(t);
  f.read('OBSERVER_DETACHED');
  await f.later(6 * MIN);
  assert.equal(f.repairs.length, 1);
  assert.deepEqual([f.scorecard().healed_count, f.scorecard().pending], [0, 1], 'nothing is claimed at once');
  f.read();
  await f.later(5 * MIN);
  assert.equal(f.scorecard().healed_count, 0, 'the first check alone is not enough');
  await f.later(11 * MIN);
  const s = f.scorecard();
  assert.deepEqual([s.healed_count, s.healed_without_reads, s.breaker_trips, s.escalations, s.pending], [1, 0, 0, 0, 0]);
});

test('healed_real asks each episode once: a look, an idle one, a directive, and one that is both', (t) => {
  const { brain, add, now } = open(t);
  const healed = (e, detail) => brain.finalizeVerification(add(e), 'healed', detail);
  healed({ tool_name: 'phone.wifi_enable_single' }, {});
  healed({ tool_name: 'reconnect' }, { good_reads: 3 });
  healed({ tool_name: 'reconnect' }, { good_reads: 0 });
  healed({ tool_name: 'fleet.clear_backpressure' }, {});
  healed({ tool_name: 'fleet.reroute_or_park_activities' }, { good_reads: 0 });
  healed({ tool_name: 'vision.inspect_screen', evidence: { observe: 1 } }, { good_reads: 0 });   // as they were stamped until 12-25
  brain.settleLook(add({ tool_name: 'vision.inspect_screen', evidence: { observe: 1 } }), { result: {} });
  const s = brain.scorecard(0, now());
  assert.deepEqual([s.healed_count, s.healed_without_reads, s.healed_real, s.pending], [5, 2, 2, 0], 'subtracted one after the other it was 1 or less');
  assert.deepEqual(brain.listDueVerifications(now() + 30 * 24 * HOUR), [], 'no check is ever due for a look');
});

test('a fix that fails twice is blocked: no third repair, one alert for a person, and it returns after 24 h', async (t) => {
  const f = fleet(t);
  f.read('PHONE_PAGE_RESPONSE_UNOBSERVED'); await f.later(6 * MIN);
  f.read('PHONE_PAGE_RESPONSE_UNOBSERVED'); await f.later(6 * MIN);
  assert.equal(f.repairs.length, 2);
  f.read(); f.read('PHONE_PAGE_RESPONSE_UNOBSERVED'); await f.later(6 * MIN);
  await f.later(5 * MIN);
  assert.equal(f.repairs.length, 2, 'the third repair is suppressed');
  assert.equal(f.sent.filter((m) => m.includes('CIRCUIT_OPEN:PHONE_PAGE_RESPONSE_UNOBSERVED')).length, 1);
  assert.match(explainAlert('CIRCUIT_OPEN:X'), /failed twice within 24 hours/);
  const s = f.scorecard();
  assert.deepEqual([s.breaker_trips, s.escalations, s.healed_count], [1, 1, 0]);
  assert.deepEqual(s.open_breakers, ['android:p:PHONE_PAGE_RESPONSE_UNOBSERVED:reconnect']);
  await f.later(24 * HOUR);
  assert.equal(f.repairs.length, 3);
});

test('Qwen sees the earlier cases on the interactive lane, and cannot choose a blocked tool', async (t) => {
  const f = fleet(t, { guard: true, answer: '{"action":"reconnect","why":"It worked before.","code_change":null}' });
  f.read('OBSERVER_START_TIMEOUT'); await f.later(6 * MIN);
  f.read('OBSERVER_START_TIMEOUT'); await f.later(6 * MIN);
  assert.equal(f.asked[0].lane, 'interactive');
  assert.equal(f.asked[0].facts.episodic_memory, undefined, 'nothing to remember yet');
  assert.match(f.asked[1].facts.episodic_memory, /same case #1 .*OBSERVER_START_TIMEOUT.*reconnect -> still_failing/);
  assert.deepEqual([f.repairs.length, f.modes], [2, []]);
  f.read(); f.read('OBSERVER_START_TIMEOUT'); await f.later(6 * MIN);
  assert.match(f.asked[2].facts.episodic_memory, /^BLOCKED reconnect for OBSERVER_START_TIMEOUT/);
  assert.ok(!/"reconnect" \(/.test(f.asked[2].system), 'the blocked action is not offered');
  assert.deepEqual(f.modes, ['off'], 'the answer "reconnect" is refused; the open action, rest, is used');
});

test('without a usable memory the watcher keeps its older limits', async (t) => {
  const f = fleet(t);
  fs.writeFileSync(path.join(f.w.runtime, 'brain'), 'not a directory');
  f.read('OBSERVER_DETACHED');
  await f.later(6 * MIN);
  assert.equal(f.repairs.length, 1);
  assert.equal(f.scorecard().unavailable, true);
});
