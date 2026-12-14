'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer, loadProfile, localDay } = require('../service/pacer');
const { incidentFacts } = require('../tools/watcher/facts');
const { Watcher } = require('../tools/watcher/watcher');

const MIN = 60000;
const HOUR = 60 * MIN;

test('lone PROFILE_STATE_UNAVAILABLE on web keeps web ready & excludes unit; two in a row marks unavailable', (t) => {
  let now = Date.UTC(2026, 11, 13, 5, 26, 0);
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });

  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'web-lone-1',
    platform: 'xiaohongshu',
    operation: 'profile.posts',
    targets: [{ user_id: '5a8aff2211be106497585dc1' }],
  }, 'default');
  const c1 = store.claim('web:xhs:default');
  assert.ok(c1);
  store.fail(c1, { code: 'PROFILE_STATE_UNAVAILABLE', scope: 'device' });

  const d1 = store.devices().find((d) => d.id === 'web:xhs:default');
  assert.equal(d1.health, 'ready', 'one lone PROFILE_STATE_UNAVAILABLE must not take web unavailable');
  const excl = store.db.prepare('SELECT 1 FROM unit_device_exclusions WHERE unit_id=? AND device_id=?').get(c1.unit_id, 'web:xhs:default');
  assert.ok(excl, 'the failing profile unit must be excluded from web to avoid immediate retry loop');

  now += 5000;
  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'web-lone-2',
    platform: 'xiaohongshu',
    operation: 'profile.posts',
    targets: [{ user_id: '5a8aff2211be106497585dc2' }],
  }, 'default');
  const c2 = store.claim('web:xhs:default');
  assert.ok(c2);
  store.fail(c2, { code: 'PROFILE_STATE_UNAVAILABLE', scope: 'device' });

  const d2 = store.devices().find((d) => d.id === 'web:xhs:default');
  assert.equal(d2.health, 'unavailable', 'two consecutive PROFILE_STATE_UNAVAILABLE must mark web unavailable');
});

test('restoreLoneWebFailure restores a web device left unavailable by one lone PROFILE_STATE_UNAVAILABLE', (t) => {
  let now = Date.UTC(2026, 11, 13, 5, 26, 0);
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });

  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'web-ok-1',
    platform: 'xiaohongshu',
    operation: 'profile.posts',
    targets: [{ user_id: '627e88350000000021028ebd' }],
  }, 'default');
  const okClaim = store.claim('web:xhs:default');
  store.commit(okClaim, { items: [{ key: 'u1', value: { ok: true } }], done: true });

  now += 5000;
  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'web-prefixed-fail',
    platform: 'xiaohongshu',
    operation: 'profile.posts',
    targets: [{ user_id: '5a8aff2211be106497585dc1' }],
  }, 'default');
  const failClaim = store.claim('web:xhs:default');
  store.fail(failClaim, { code: 'PROFILE_STATE_UNAVAILABLE', scope: 'device' });
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='web:xhs:default'").run();

  const restored = store.restoreLoneWebFailure();
  assert.deepEqual(restored, ['web:xhs:default']);
  assert.equal(store.devices().find((d) => d.id === 'web:xhs:default').health, 'ready');
});

test('probation caps limit OPPO & Redmi search.posts to 1/hour, 2/day, 25-40min gap', (t) => {
  const now = localDay(Date.UTC(2026, 11, 13, 7)) + 15 * HOUR;
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'search.posts' }] });
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'search.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0 });

  for (const dev of ['android:c7dee0b3', 'android:7e9c701e']) {
    const cap = pacer.opCap(dev, 'search.posts');
    assert.equal(cap.hourly, 1);
    assert.equal(cap.daily, 2);
    assert.deepEqual(cap.gap_min, [25, 40]);
  }
});

test('incidentFacts identifies deep_search_swipe_burst on OPPO 15:13 replay & watcher pacingContext honors probation daily_cap', (t) => {
  const at = Date.UTC(2026, 11, 13, 7, 13, 45);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-cp13-'));
  const store = new Store(path.join(tmp, 'queue.db'), { now: () => at });
  const w = new Watcher({ runtime: tmp, now: () => at });
  t.after(() => { w.db.close(); store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  store.db.exec(`CREATE TABLE IF NOT EXISTS device_pacing (device_id TEXT PRIMARY KEY, last_brake_at INTEGER, brake_until INTEGER)`);
  store.db.prepare('INSERT INTO device_pacing(device_id,last_brake_at,brake_until) VALUES (?,?,?)').run('android:c7dee0b3', at - 3600e3, at - 600e3);
  const ctx = w.pacingContext('android:c7dee0b3', { pacing: { count_today: 18 } }, at);
  assert.equal(ctx.dailyCap, 80, '48h recovery_tier daily_cap 80 must override steady-state 120');
  assert.equal(ctx.searchGapMin, 25, 'probation search gap_min 25 must override steady-state 15');

  const swipes = Array.from({ length: 96 }, (_, i) => ({ at: i * 10000, kind: 'swipe' }));
  const seq = {
    items: [
      { t: -905, op: 'search.posts', secs: 224, state: 'succeeded', code: null },
      { t: -218, op: 'search.posts', secs: 218, state: 'failed', code: 'XHS_NOTE_IDS_ALTERED' },
    ],
    gaps_s: [463],
    pacing: { count_today: 18 },
  };
  const r = incidentFacts({ code: 'XHS_NOTE_IDS_ALTERED', op: 'search.posts', labels: [] }, seq, swipes, ctx);
  assert.ok(r.candidates.some((c) => c.id === 'deep_search_swipe_burst'), 'must surface deep_search_swipe_burst');
  assert.ok(r.candidates.some((c) => c.id === 'search_burst'), '11.5 min < 25 min probation rule also surfaces search_burst');
  assert.equal(r.facts.daily_cap, 80);
});
