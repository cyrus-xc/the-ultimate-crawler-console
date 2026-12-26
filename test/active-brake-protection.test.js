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
const { incidentFacts, prompt, meaningOf, reviewOf } = require('../tools/watcher/facts');
const { Watcher } = require('../tools/watcher/watcher');

const HOUR = 3600000, MIN = 60000;
const REDMI = 'android:7e9c701e', OPPO = 'android:c7dee0b3', DOUYIN = 'web:douyin:default';
const NOW = Date.parse('2026-12-22T00:01:00+08:00');
const LAX = { daily_cap: 82, peak_hours: [12, 13, 20], quiet_hours: [15, 16], burst_style: 'medium_casual', gap_multiplier: 1.05, friction_prebrake: false, reason: 'XHS ON_TARGET (69.5%). No friction.' };
const REC = { daily_min: 68, daily_max: 92 };
function fixture(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-abp-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => NOW });
  t.after(() => store.close());
  for (const [id, serial] of [[REDMI, '7e9c701e'], [OPPO, 'c7dee0b3']]) store.register({ id, kind: 'android', serial, capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => NOW });
  const brake = (id, at, until) => { pacer.row(id, NOW); store.db.prepare("UPDATE device_pacing SET last_brake_at=?,last_hard_brake_at=?,brake_until=?,brake_class='C',reason='XHS_NOTE_IDS_ALTERED' WHERE device_id=?").run(at, at, until, id); };
  return { runtime, store, brake };
}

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
