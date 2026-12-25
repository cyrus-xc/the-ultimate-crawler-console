'use strict';
// 2026-12-22: Redmi was inside a 48 h repeat brake at midnight; hours_since_brake
// read -11, the model wrote "No friction", and the code let that plan through.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const bp = require('../tools/watcher/behavior_planner');
const { incidentFacts, prompt, meaningOf, reviewOf } = require('../tools/watcher/facts');
const { Watcher } = require('../tools/watcher/watcher');

const HOUR = 3600000, MIN = 60000;
const REDMI = 'android:7e9c701e', OPPO = 'android:c7dee0b3', DOUYIN = 'web:douyin:default';
const NOW = Date.parse('2026-12-22T00:01:00+08:00');
const LAX = { daily_cap: 82, peak_hours: [12, 13, 20], quiet_hours: [15, 16], burst_style: 'medium_casual', gap_multiplier: 1.05, friction_prebrake: false, reason: 'XHS ON_TARGET (69.5%). No friction.' };
const REC = { daily_min: 68, daily_max: 92 };
const pacingCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'pacing.json'), 'utf8'));

function fixture(t, now = NOW) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'active-brake-'));
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => { store.close(); fs.rmSync(runtime, { recursive: true, force: true }); });
  for (const id of [REDMI, OPPO]) store.register({ id, kind: 'android', serial: id, capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now });
  const brake = (id, last, until) => {
    pacer.row(id, now);
    const r = store.db.prepare("UPDATE device_pacing SET last_brake_at=?,brake_until=?,reason='XHS_NOTE_IDS_ALTERED' WHERE device_id=?").run(last, until, id);
    assert.equal(r.changes, 1, 'pacing row exists');
  };
  return { runtime, store, brake, outFile: path.join(runtime, 'rhythm-plan.json') };
}
const assertProtected = (p) => {
  assert.equal(p.friction_prebrake, true);
  assert.ok(p.daily_cap >= 68 && p.daily_cap <= 76, `cap ${p.daily_cap} in the lower third of 68-92`);
  assert.equal(p.burst_style, 'cautious_slow');
  assert.ok(p.gap_multiplier >= 1.12 && p.gap_multiplier <= 1.30, `gap ${p.gap_multiplier}`);
  assert.doesNotMatch(p.reason, /no friction/i);
};

test('active brake: hours never negative, prompt says so, protection forced over the model', async (t) => {
  const f = fixture(t);
  f.brake(REDMI, NOW - 38 * HOUR, NOW + 10.5 * HOUR);
  const tel = bp.collectDeviceTelemetry(f.store.db, REDMI, NOW);
  assert.equal(tel.hours_since_brake, 0);
  assert.equal(tel.brake_active, true);
  assert.equal(tel.brake_remaining_hours, 10.5);
  let asked;
  await bp.planDailyRhythm({ db: f.store.db, pacingCfg, outFile: f.outFile, deviceIds: [REDMI], now: NOW,
    ask: async (system, user) => { asked = { system, user: JSON.parse(user) }; return JSON.stringify(LAX); } });
  assert.match(asked.system, /STILL INSIDE an active platform brake/);
  assert.match(bp.BATCH_SYSTEM, /STILL INSIDE an active platform brake/);
  assert.equal(asked.user.telemetry.brake_active, true);
  assert.equal(asked.user.telemetry.brake_remaining_hours, 10.5);
  const plan = JSON.parse(fs.readFileSync(f.outFile, 'utf8')).devices[REDMI];
  assert.equal(plan.tier, 'recovery');
  assertProtected(plan);
});

test('recently expired brake forces protection for exactly 48 h', (t) => {
  for (const hoursSinceBrake of [1, 24, 47]) assertProtected(bp.parseBehaviorAnswer(JSON.stringify(LAX), REC, { hoursSinceBrake, allowedCodes: new Set() }));
  const clean = bp.parseBehaviorAnswer(JSON.stringify(LAX), REC, { hoursSinceBrake: 48, allowedCodes: new Set() });
  assert.equal(clean.friction_prebrake, false);
  assert.equal(clean.daily_cap, 82);
  const f = fixture(t);
  f.brake(REDMI, NOW - 90 * HOUR, NOW - 47.8 * HOUR);
  const tel = bp.collectDeviceTelemetry(f.store.db, REDMI, NOW);
  assert.deepEqual([tel.hours_since_brake, tel.brake_active, tel.brake_remaining_hours], [47, false, 0], '47.8 h is still within 48 h');
});

test('anti-repeat nudge cannot lift a protected cap over its ceiling', () => {
  for (let y = 60; y <= 95; y++) assertProtected(bp.parseBehaviorAnswer(JSON.stringify(LAX), REC, { brakeActive: true, hoursSinceBrake: 0, yesterdayCount: y }));
});

test("today's unprotected plan is replaced once while braked, even with the model down; other devices stay", async (t) => {
  for (const answer of [JSON.stringify(LAX), null]) {
    const f = fixture(t);
    f.brake(REDMI, NOW - 38 * HOUR, NOW + 1.5 * HOUR);
    const day = Date.parse('2026-12-22T00:00:00+08:00');
    const oppo = { day, daily_cap: 76, peak_hours: [8, 9], quiet_hours: [15], friction_prebrake: true };
    fs.writeFileSync(f.outFile, JSON.stringify({ devices: { [REDMI]: { day, ...LAX }, [OPPO]: oppo } }));
    let calls = 0;
    const run = () => bp.planDailyRhythm({ db: f.store.db, pacingCfg, outFile: f.outFile, deviceIds: [REDMI, OPPO], now: NOW, model: 'served-model-9b', ask: async () => { calls++; return answer; } });
    assert.deepEqual((await run()).planned.map((p) => p.device_id), [REDMI]);
    const saved = JSON.parse(fs.readFileSync(f.outFile, 'utf8')).devices;
    assertProtected(saved[REDMI]);
    assert.equal(saved[REDMI].by, answer ? 'served-model-9b' : 'code', 'the model that was asked, or the rules');
    assert.deepEqual(saved[OPPO], oppo);
    assert.equal((await run()).planned.length, 0, 'a protected plan is not planned again');
    assert.equal(calls, 1);
  }
});

test('a batch answer that omits the braked device still protects it; without a brake no answer means no plan', async (t) => {
  const f = fixture(t);
  f.brake(REDMI, NOW - 38 * HOUR, NOW + 10 * HOUR);
  const res = await bp.planDailyRhythm({ db: f.store.db, pacingCfg, outFile: f.outFile, deviceIds: [REDMI, OPPO], now: NOW, ask: async () => '{}' });
  assert.deepEqual(res.planned.map((p) => p.device_id), [REDMI]);
  assertProtected(res.planned[0]);
  assert.equal(bp.parseBehaviorAnswer(null, REC, {}), null);
});

test('the plan of each device names the model that is served now, whatever it is called', async (t) => {
  const f = fixture(t);
  f.brake(REDMI, NOW - 38 * HOUR, NOW + 10 * HOUR);
  const asked = [];
  const answer = JSON.stringify({ devices: { [OPPO]: { ...LAX, daily_cap: 80 }, [DOUYIN]: { ...LAX, reason: 'Steady.' } } });
  const w = new Watcher({ runtime: f.runtime, env: { LOCAL_LLM_URL: 'http://127.0.0.1:18199', WATCHER_ENABLE_RHYTHM_PLAN: '1' }, now: () => NOW,
    fetchImpl: async (url, o) => { asked.push(o.headers['X-LLM-Lane']); return { ok: true, json: async () => ({ choices: [{ message: { content: answer } }] }) }; } });
  t.after(() => w.db.close());
  const by = async (state) => {
    w.state.model = state;
    fs.rmSync(path.join(w.dir, 'rhythm-plan.json'), { force: true });
    return Object.fromEntries((await w.refreshBehaviorPlan(NOW)).planned.map((p) => [p.device_id, p.by]));
  };
  // The Redmi is in a brake and the model said nothing of it: that plan is the rules' own.
  assert.deepEqual(await by({ up: true, served: 'served-model-9b' }), { [OPPO]: 'served-model-9b', [REDMI]: 'code', [DOUYIN]: 'served-model-9b' });
  assert.deepEqual(await by({ up: true, served: null }), { [OPPO]: 'local', [REDMI]: 'code', [DOUYIN]: 'local' });
  assert.deepEqual(asked, ['batch', 'batch'], 'one call for all of them');
});

test('facts name the platform and surface of the device', () => {
  const seq = { items: [], gaps_s: [] }, ctx = { socialActivities7d: 0, profilePostsShare3d: 0.97 };
  const of = (device) => {
    const incident = { code: 'VERIFICATION_REQUIRED', op: 'profile.posts', device };
    const r = incidentFacts(incident, seq, [], ctx);
    return { r, system: prompt(incident, r).system, review: r.candidates.find((c) => c.id === 'crawl_only_account').review };
  };
  const dy = of(DOUYIN);
  assert.match(dy.r.facts.meaning, /^Douyin showed a verification/);
  assert.deepEqual([dy.r.facts.platform, dy.r.facts.surface], ['Douyin', 'web']);
  assert.match(dy.system, /a Douyin crawler account \(web\)/);
  assert.match(dy.review, /web\.devices\.web:douyin:default/);
  assert.doesNotMatch(JSON.stringify(dy), /XHS|Xiaohongshu|PHONE_ACTIVITY/);
  const phone = of(REDMI);
  assert.match(phone.r.facts.meaning, /^XHS showed a verification/);
  assert.match(phone.system, /a Xiaohongshu crawler account \(phone\)/);
  assert.match(phone.review, /^PHONE_ACTIVITY/);
  assert.match(of('web:bili:default').r.facts.meaning, /^Bilibili showed/);
  const xhsWeb = of('web:xhs:default');
  assert.match(xhsWeb.r.facts.meaning, /^XHS showed/);
  assert.doesNotMatch(xhsWeb.review, /PHONE_ACTIVITY/);
  assert.doesNotMatch(reviewOf('search_burst', DOUYIN), /android/);
  assert.match(meaningOf('ACCESS_RESTRICTED', DOUYIN), /^Douyin/);
  assert.match(meaningOf('ACCESS_RESTRICTED'), /^XHS/);
});

test('daily summary lists braked devices and stalled approved activities; the model call uses the batch lane', async (t) => {
  const f = fixture(t), until = NOW + 10.5 * HOUR;
  f.brake(REDMI, NOW - 38 * HOUR, until);
  f.store.event(null, 'device.pacing_brake', { device_id: REDMI, code: 'XHS_NOTE_IDS_ALTERED', until, repeat: true });
  f.store.db.exec(`CREATE TABLE IF NOT EXISTS activities (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, device_id TEXT NOT NULL, payload TEXT NOT NULL,
    state TEXT NOT NULL, note TEXT, created INTEGER NOT NULL, auto_at INTEGER, decided INTEGER, decided_by TEXT, done_at INTEGER, result TEXT)`);
  const add = (device, kind, state, created) => f.store.db.prepare('INSERT INTO activities(kind,device_id,payload,state,created) VALUES (?,?,?,?,?)').run(kind, device, '{"nickname":"private-name"}', state, created);
  add(REDMI, 'dm', 'approved', NOW - 50 * HOUR); add(REDMI, 'dm', 'approved', NOW - MIN); add(REDMI, 'follow', 'approved', NOW - MIN); add(REDMI, 'post', 'done', NOW - MIN);
  f.store.db.prepare("UPDATE devices SET health='ready',quarantined=0").run();
  add(OPPO, 'follow', 'approved', NOW - HOUR);
  const calls = [];
  const w = new Watcher({ runtime: f.runtime, env: { LOCAL_LLM_URL: 'http://127.0.0.1:18199' }, now: () => NOW,
    fetchImpl: async (url, o) => { calls.push({ url, headers: o.headers }); return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }; } });
  t.after(() => w.db.close());
  const snap = w.buildDailySummarySnapshot(NOW);
  assert.deepEqual(snap.braked_devices, [{ device_id: REDMI, name: 'Redmi', reason: 'XHS_NOTE_IDS_ALTERED', brake_until: new Date(until).toISOString(), repeat: true, hours_remaining: 10.5 }]);
  assert.deepEqual(snap.stalled_approved_activities, { total: 3, by_device: { [REDMI]: { total: 3, blocked_by: 'brake', by_kind: { dm: 2, follow: 1 }, oldest_wait_hours: 50 } } }, 'a fresh approval on a working device is not stalled');
  assert.doesNotMatch(JSON.stringify(snap), /private-name/);
  const isolated = require('../tools/watcher/brake_report').brakeReport(f.store.db, NOW, { devices: [{ id: REDMI, health: 'ready', quarantined: 1 }] });
  assert.equal(isolated.stalled_approved_activities.by_device[REDMI].blocked_by, 'quarantined', 'the brake ends by itself, this does not');
  assert.equal(await w.ask('s', 'u'), 'ok');
  const evening = new Date(NOW + 8 * HOUR).setUTCHours(23, 40, 0, 0) - 8 * HOUR;   // 23:40 in China
  await w.summaries(evening);
  assert.deepEqual(calls.map((c) => c.headers['X-LLM-Lane']), ['interactive', 'batch'], 'only what can wait lets others go first');
});
