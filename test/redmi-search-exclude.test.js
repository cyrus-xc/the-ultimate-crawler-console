'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const { pacedAccepts } = require('../service/worker');

const REDMI = 'android:7e9c701e';
const OPPO = 'android:c7dee0b3';
const XHS_WEB = 'web:xhs:default';

const XHS_CAPS = [
  { platform: 'xiaohongshu', operation: 'search.posts' },
  { platform: 'xiaohongshu', operation: 'profile.posts' },
  { platform: 'xiaohongshu', operation: 'profile.get' },
  { platform: 'xiaohongshu', operation: 'post.detail' },
];

test('Redmi (android:7e9c701e) permanently excludes search.posts during and past 2026-12-17 probation while allowing profile/post ops', t => {
  const profile = loadProfile('human_v1');
  assert.deepEqual(profile.android.devices[REDMI].exclude_ops, ['search.posts']);
  assert.deepEqual(profile.android.probation[REDMI].exclude_ops, ['search.posts']);

  let now = Date.parse('2026-12-17T15:00:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: XHS_CAPS });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: XHS_CAPS });
  store.register({ id: XHS_WEB, kind: 'web', capabilities: XHS_CAPS });

  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  // During probation (before 2026-12-17 23:59:59 CST): excludes both unpinned and pinned search.posts
  assert.ok(pacer.probation(REDMI, now), 'Redmi probation active before 2026-12-17 23:59:59 CST');
  assert.equal(pacer.deviceExcludes(REDMI, 'search.posts'), true);
  assert.equal(pacer.excludes(REDMI, 'search.posts', now), true);
  assert.equal(pacer.excludes(REDMI, 'search.posts', now, { pinned: true }), true, 'probation blocks pinned search.posts too');
  assert.equal(pacer.excludes(REDMI, 'profile.posts', now), false);
  assert.equal(pacer.excludes(REDMI, 'profile.get', now), false);
  assert.equal(pacer.excludes(REDMI, 'post.detail', now), false);

  // Immediately after probation expires (2026-12-18 12:00 CST) and far future (2027-02-01 14:00 CST)
  for (const ts of ['2026-12-18T12:00:00+08:00', '2027-02-01T14:00:00+08:00']) {
    now = Date.parse(ts);
    assert.equal(pacer.probation(REDMI, now), null, `probation expired at ${ts}`);
    assert.equal(pacer.excludes(REDMI, 'search.posts', now), true, `Redmi permanently excludes search.posts at ${ts}`);
    assert.equal(pacer.excludes(REDMI, 'profile.posts', now), false, `Redmi allows profile.posts at ${ts}`);
    assert.equal(pacer.excludes(REDMI, 'profile.get', now), false, `Redmi allows profile.get at ${ts}`);
    assert.equal(pacer.excludes(REDMI, 'post.detail', now), false, `Redmi allows post.detail at ${ts}`);
    assert.equal(pacer.excludes(REDMI, 'search.posts', now, { pinned: true }), false, 'operator-pinned test remains allowed after probation');
  }
});

test('Store + pacedAccepts routes XHS search.posts exclusively to web:xhs:default past 2026-12-17 while Redmi still claims profile.posts', t => {
  const profile = loadProfile('human_v1');
  const now = Date.parse('2026-12-18T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: XHS_CAPS });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: XHS_CAPS });
  store.register({ id: XHS_WEB, kind: 'web', capabilities: XHS_CAPS });

  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });
  const accepts = pacedAccepts(pacer);

  // Unpinned XHS search.posts must NOT be claimed by Redmi (even if only phones are offered)
  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'redmi-exclude-search-1',
    platform: 'xiaohongshu',
    operation: 'search.posts',
    effort: 'full',
    targets: [{ keyword: '上海美食' }],
  });
  assert.equal(store.claim({ deviceIds: [REDMI, OPPO], accepts }), null, 'neither Redmi nor OPPO claims unpinned XHS search.posts');
  const webClaim = store.claim({ deviceIds: [REDMI, OPPO, XHS_WEB], accepts });
  assert.ok(webClaim, 'web:xhs:default claims XHS search.posts');
  assert.equal(webClaim.device_id, XHS_WEB);

  // Redmi still claims profile.posts normally
  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'redmi-allow-profile-1',
    platform: 'xiaohongshu',
    operation: 'profile.posts',
    effort: 'full',
    targets: [{ user_id: '5a1b2c3d4e5f60718293a4b5' }],
  });
  const redmiClaim = store.claim({ deviceIds: [REDMI], accepts });
  assert.ok(redmiClaim, 'Redmi claims profile.posts');
  assert.equal(redmiClaim.device_id, REDMI);
});

test('Safety controls remain intact alongside permanent Redmi search.posts exclusion', () => {
  const profile = loadProfile('human_v1');
  assert.deepEqual(profile.android.sleep[OPPO], ['23:30', '04:30']);
  assert.deepEqual(profile.android.sleep[REDMI], ['05:00', '10:00']);
  assert.equal(profile.android.sleep_after[REDMI], OPPO);
  assert.deepEqual(profile.android.usage, { hours: 8, jitter_h: 1, block_min: [30, 120] });
  assert.equal(profile.android.phone_cross_stagger_s, 30);
  assert.deepEqual(profile.android.devices[OPPO].exclude_ops, ['search.posts']);
  assert.equal(profile.android.probation[OPPO].until, '2026-12-23T05:00:00+08:00');
  assert.deepEqual(profile.android.probation[OPPO].exclude_ops, ['search.posts']);
  assert.equal(profile.web.devices[XHS_WEB].reserve.campaign.daily, 10);
  assert.equal(profile.web.devices[XHS_WEB].reserve.normal.daily, 30);
  assert.equal(profile.web.devices['web:douyin:default'].reserve.campaign.daily, 6);
  assert.equal(profile.web.devices['web:douyin:default'].reserve.normal.daily, 20);
  assert.equal(profile.web.devices['web:bili:default'].reserve.campaign.daily, 6);
  assert.equal(profile.web.devices['web:bili:default'].reserve.normal.daily, 15);
});

test('OPPO (android:c7dee0b3) permanently excludes search.posts during and past 2026-12-23 probation while routing search exclusively to web:xhs:default', t => {
  const profile = loadProfile('human_v1');
  assert.deepEqual(profile.android.devices[OPPO].exclude_ops, ['search.posts']);

  let now = Date.parse('2026-12-21T15:00:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: XHS_CAPS });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: XHS_CAPS });
  store.register({ id: XHS_WEB, kind: 'web', capabilities: XHS_CAPS });

  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  // Before 2026-12-23 05:00 CST: probation blocks both unpinned and pinned search.posts
  assert.ok(pacer.probation(OPPO, now));
  assert.equal(pacer.deviceExcludes(OPPO, 'search.posts'), true);
  assert.equal(pacer.excludes(OPPO, 'search.posts', now), true);
  assert.equal(pacer.excludes(OPPO, 'search.posts', now, { pinned: true }), true);
  assert.equal(pacer.excludes(OPPO, 'profile.posts', now), false);

  // Past 2026-12-23 05:00 CST and far future: OPPO STILL excludes unpinned search.posts permanently
  for (const ts of ['2026-12-23T12:00:00+08:00', '2027-02-01T14:00:00+08:00']) {
    now = Date.parse(ts);
    assert.equal(pacer.probation(OPPO, now), null, `probation expired at ${ts}`);
    assert.equal(pacer.excludes(OPPO, 'search.posts', now), true, `OPPO permanently excludes search.posts at ${ts}`);
    assert.equal(pacer.excludes(OPPO, 'profile.posts', now), false, `OPPO allows profile.posts at ${ts}`);
    assert.equal(pacer.excludes(OPPO, 'profile.get', now), false, `OPPO allows profile.get at ${ts}`);
    assert.equal(pacer.excludes(OPPO, 'post.detail', now), false, `OPPO allows post.detail at ${ts}`);
    assert.equal(pacer.excludes(OPPO, 'search.posts', now, { pinned: true }), false, 'operator-pinned test remains allowed after probation');
  }

  // Store + pacedAccepts routes XHS search.posts exclusively to web:xhs:default past 2026-12-23
  now = Date.parse('2026-12-24T14:00:00+08:00');
  const accepts = pacedAccepts(pacer);
  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'oppo-exclude-search-after-probation',
    platform: 'xiaohongshu',
    operation: 'search.posts',
    effort: 'full',
    targets: [{ keyword: '上海咖啡' }],
  });
  assert.equal(store.claim({ deviceIds: [REDMI, OPPO], accepts }), null, 'neither phone claims unpinned XHS search.posts past 2026-12-23');
  const webClaim = store.claim({ deviceIds: [REDMI, OPPO, XHS_WEB], accepts });
  assert.ok(webClaim);
  assert.equal(webClaim.device_id, XHS_WEB);
});
