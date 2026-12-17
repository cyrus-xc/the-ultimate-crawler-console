'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const { pacedAccepts } = require('../service/worker');

const REDMI = 'android:7e9c701e';
const OPPO = 'android:c7dee0b3';
const HOUR = 3600000;

const XHS_CAPS = [
  { platform: 'xiaohongshu', operation: 'profile.posts' },
  { platform: 'xiaohongshu', operation: 'profile.get' },
  { platform: 'xiaohongshu', operation: 'post.detail' },
  { platform: 'xiaohongshu', operation: 'search.posts' },
];

function setup(t, nowIso) {
  const now = Date.parse(nowIso);
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: XHS_CAPS });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: XHS_CAPS });
  const profile = loadProfile('human_v1');
  // Strip usage blocks so state() checks daily_cap deterministically at any daytime hour
  const testProfile = JSON.parse(JSON.stringify(profile));
  delete testProfile.android.usage;
  const pacer = new Pacer(store, testProfile, { now: () => now, random: () => 0.5 });
  return { now, store, profile, pacer };
}

test('Both Android phones configure reserve campaign=10, normal=20 (kept: 0/10/30) and preserve all safety controls', t => {
  const { profile, pacer } = setup(t, '2026-12-18T14:00:00+08:00');
  for (const id of [REDMI, OPPO]) {
    const r = profile.android.devices[id].reserve;
    assert.equal(r.campaign.daily, 10, `${id} campaign reserve = 10`);
    assert.equal(r.normal.daily, 20, `${id} normal reserve = 20`);
    assert.equal(pacer.kept(id, 'campaign'), 0);
    assert.equal(pacer.kept(id, 'normal'), 10);
    assert.equal(pacer.kept(id, 'background'), 30);
  }
  // Existing safety controls preserved intact
  assert.deepEqual(profile.android.devices[REDMI].exclude_ops, ['search.posts']);
  assert.deepEqual(profile.android.probation[REDMI].exclude_ops, ['search.posts']);
  assert.deepEqual(profile.android.probation[OPPO].exclude_ops, ['search.posts']);
  assert.equal(profile.android.probation[OPPO].until, '2026-12-23T05:00:00+08:00');
  assert.deepEqual(profile.android.sleep[OPPO], ['23:30', '04:30']);
  assert.deepEqual(profile.android.sleep[REDMI], ['05:00', '10:00']);
  assert.equal(profile.android.phone_cross_stagger_s, 30);
});

test('Android reserve enforces cap-30 (background), cap-10 (normal), and full cap (campaign) in STEADY tier for Redmi and OPPO', t => {
  const { now, store, pacer } = setup(t, '2026-12-18T14:00:00+08:00');
  for (const id of [REDMI, OPPO]) {
    pacer.row(id, now);
    const dc = pacer.effectiveDailyCap(id, now);
    assert.equal(dc.tier, 'steady', `${id} steady tier`);
    assert.ok(dc.cap >= 102 && dc.cap <= 138, `${id} steady cap in [102,138]: ${dc.cap}`);
    const setCount = n => store.db.prepare('UPDATE device_pacing SET count=? WHERE device_id=?').run(n, id);

    // At cap - 31: background, normal, campaign all allowed
    setCount(dc.cap - 31);
    assert.equal(pacer.reserved(id, now, 'background'), false);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'background' }), false);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'normal' }), false);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'campaign' }), false);

    // At cap - 30: background stops (even if pinned), normal & campaign still allowed
    setCount(dc.cap - 30);
    assert.equal(pacer.reserved(id, now, 'background'), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'background' }), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'background', pinned: true }), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'normal' }), false);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'campaign' }), false);

    // At cap - 11: normal still allowed
    setCount(dc.cap - 11);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'normal' }), false);

    // At cap - 10: background & normal stop, campaign still allowed up to cap - 1
    setCount(dc.cap - 10);
    assert.equal(pacer.reserved(id, now, 'normal'), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'background' }), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'normal' }), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'campaign' }), false);

    setCount(dc.cap - 1);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'campaign' }), false);

    // At cap: daily_cap stops everyone including campaign
    setCount(dc.cap);
    assert.equal(pacer.state(id, now).state, 'daily_cap');
  }
});

test('Android reserve enforces cap-30 / cap-10 / cap dynamically in RECOVERY tier (48h post-brake) for Redmi and OPPO', t => {
  const { now, store, pacer } = setup(t, '2026-12-18T14:00:00+08:00');
  for (const id of [REDMI, OPPO]) {
    pacer.row(id, now);
    // Simulate brake lifted 10h ago -> inside 48h recovery_tier ([68, 92])
    store.db.prepare('UPDATE device_pacing SET last_brake_at=?, brake_until=? WHERE device_id=?')
      .run(now - 24 * HOUR, now - 10 * HOUR, id);
    const dc = pacer.effectiveDailyCap(id, now);
    assert.equal(dc.tier, 'recovery', `${id} recovery tier`);
    assert.ok(dc.cap >= 68 && dc.cap <= 92, `${id} recovery cap in [68,92]: ${dc.cap}`);
    const setCount = n => store.db.prepare('UPDATE device_pacing SET count=? WHERE device_id=?').run(n, id);

    setCount(dc.cap - 31);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'background' }), false);

    setCount(dc.cap - 30);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'background' }), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'normal' }), false);

    setCount(dc.cap - 10);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'normal' }), true);
    assert.equal(pacer.excludes(id, 'profile.posts', now, { priority: 'campaign' }), false);

    setCount(dc.cap);
    assert.equal(pacer.state(id, now).state, 'daily_cap');
  }
});

test('Store + pacedAccepts blocks background past cap-30 and normal past cap-10 while letting campaign claim on Redmi and OPPO', t => {
  for (const id of [REDMI, OPPO]) {
    const { now, store, pacer } = setup(t, '2026-12-18T14:00:00+08:00');
    const accepts = pacedAccepts(pacer);
    pacer.row(id, now);
    const cap = pacer.effectiveDailyCap(id, now).cap;

    // Zone 1: count = cap - 25 (inside normal+campaign 30-reserve, outside campaign 10-reserve)
    store.db.prepare('UPDATE device_pacing SET count=? WHERE device_id=?').run(cap - 25, id);
    const bgReq = store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: `bg-${id}-1`,
      platform: 'xiaohongshu',
      operation: 'profile.posts',
      effort: 'full',
      priority: 'background',
      targets: [{ user_id: '5a1b2c3d4e5f60718293a4b5' }],
    });
    assert.equal(store.claim({ deviceIds: [id], accepts }), null, `${id} refuses background at cap-25`);

    const normReq = store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: `norm-${id}-1`,
      platform: 'xiaohongshu',
      operation: 'profile.posts',
      effort: 'full',
      priority: 'normal',
      targets: [{ user_id: '5a1b2c3d4e5f60718293a4b6' }],
    });
    const normClaim = store.claim({ deviceIds: [id], accepts });
    assert.ok(normClaim, `${id} claims normal at cap-25`);
    assert.equal(normClaim.request_id, normReq.id);
    store.commit(normClaim, { done: true });

    // Zone 2: count = cap - 5 (inside campaign 10-reserve)
    store.db.prepare('UPDATE device_pacing SET count=? WHERE device_id=?').run(cap - 5, id);
    store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: `norm-${id}-2`,
      platform: 'xiaohongshu',
      operation: 'profile.posts',
      effort: 'full',
      priority: 'normal',
      targets: [{ user_id: '5a1b2c3d4e5f60718293a4b7' }],
    });
    assert.equal(store.claim({ deviceIds: [id], accepts }), null, `${id} refuses background and normal at cap-5`);

    const campReq = store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: `camp-${id}-1`,
      platform: 'xiaohongshu',
      operation: 'profile.posts',
      effort: 'full',
      priority: 'campaign',
      targets: [{ user_id: '5a1b2c3d4e5f60718293a4b8' }],
    });
    const campClaim = store.claim({ deviceIds: [id], accepts });
    assert.ok(campClaim, `${id} claims campaign at cap-5`);
    assert.equal(campClaim.request_id, campReq.id);
    store.commit(campClaim, { done: true });

    assert.equal(store.request(bgReq.id).state, 'waiting_resources', `${id} background request stays queued/waiting`);
  }
});

test('pacer.kept() supports both canonical {daily} and numeric shorthand plus profile.reserve fallback', t => {
  const now = Date.parse('2026-12-18T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'android:newphone', kind: 'android', serial: 'newphone', capabilities: XHS_CAPS });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: XHS_CAPS });
  const prof = JSON.parse(JSON.stringify(loadProfile('human_v1')));
  prof.android.reserve = { campaign: 10, normal: 20 };
  prof.android.devices[REDMI].reserve = { campaign: 12, normal: 18 };
  const pacer = new Pacer(store, prof, { now: () => now });

  assert.equal(pacer.kept('android:newphone', 'campaign'), 0);
  assert.equal(pacer.kept('android:newphone', 'normal'), 10);
  assert.equal(pacer.kept('android:newphone', 'background'), 30);
  assert.equal(pacer.kept(REDMI, 'normal'), 12);
  assert.equal(pacer.kept(REDMI, 'background'), 30);
});
