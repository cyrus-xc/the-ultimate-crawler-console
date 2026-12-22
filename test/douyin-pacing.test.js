'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');

test('web:douyin:default (02:00-07:00) & web:xhs:default (02:00-06:30) enforce overnight sleep while bili/youtube stay 24/7, and OPPO permanently excludes search.posts', () => {
  const profile = loadProfile('human_v1');
  const now = Date.parse('2026-12-17T10:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({
    id: 'web:douyin:default',
    kind: 'web',
    capabilities: [
      { platform: 'douyin', operation: 'search.posts' },
      { platform: 'douyin', operation: 'profile.posts' },
    ],
  });
  store.register({
    id: 'web:xhs:default',
    kind: 'web',
    capabilities: [
      { platform: 'xiaohongshu', operation: 'search.posts' },
      { platform: 'xiaohongshu', operation: 'profile.posts' },
    ],
  });
  store.register({
    id: 'android:c7dee0b3',
    kind: 'android',
    serial: 'c7dee0b3',
    capabilities: [
      { platform: 'xiaohongshu', operation: 'search.posts' },
      { platform: 'xiaohongshu', operation: 'profile.posts' },
    ],
  });

  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  // Douyin 25% fleet settings with full 02:00-07:00 CST sleep + night search guard
  const dy = pacer.settings('web:douyin:default');
  assert.equal(dy.daily_cap, 130);
  assert.deepEqual(dy.daily_cap_range, [115, 145]);
  assert.equal(dy.hourly_cap, 13);
  assert.deepEqual(dy.hourly_cap_range, [10, 15]);
  assert.equal(dy.rate.per_hour, 13);
  assert.equal(dy.op_caps['search.posts'].daily, 9);
  assert.equal(dy.op_caps['search.posts'].hourly, 2);
  assert.deepEqual(dy.op_caps['search.posts'].gap_min, [12, 20]);
  assert.deepEqual(dy.night_exclude_ops, { hours: [2, 7], ops: ['search.posts'] });
  assert.deepEqual(profile.web.sleep['web:douyin:default'], ['02:00', '07:00']);
  assert.deepEqual(profile.web.sleep['web:xhs:default'], ['02:00', '06:30']);
  assert.equal(profile.web.sleep['web:bili:default'], undefined);
  assert.equal(profile.web.sleep['web:youtube:default'], undefined);

  // Priority reserves: campaign=6, normal=20 -> background keeps 26
  assert.equal(pacer.kept('web:douyin:default', 'background'), 26);
  assert.equal(pacer.kept('web:douyin:default', 'normal'), 6);
  assert.equal(pacer.kept('web:douyin:default', 'campaign'), 0);

  // XHS web strict caps untouched
  const xhs = pacer.settings('web:xhs:default');
  assert.equal(xhs.daily_cap, 160);
  assert.equal(xhs.hourly_cap, 20);
  assert.equal(xhs.op_caps['search.posts'].daily, 14);

  // OPPO permanently excludes unpinned search.posts during AND past 2026-12-23 probation
  assert.deepEqual(profile.android.devices['android:c7dee0b3'].exclude_ops, ['search.posts']);
  assert.equal(pacer.excludes('android:c7dee0b3', 'search.posts', now), true);
  assert.equal(pacer.excludes('android:c7dee0b3', 'profile.posts', now), false);
  const afterProbation = Date.parse('2026-12-23T06:00:00+08:00');
  assert.equal(pacer.probation('android:c7dee0b3', afterProbation), null);
  assert.equal(pacer.excludes('android:c7dee0b3', 'search.posts', afterProbation), true);
  assert.equal(pacer.excludes('android:c7dee0b3', 'profile.posts', afterProbation), false);
  assert.equal(pacer.excludes('android:c7dee0b3', 'search.posts', afterProbation, { pinned: true }), false);

  // Full overnight sleep at 03:30 CST (blocks all ops including profile.posts); search guard also active
  const nightNow = Date.parse('2026-12-17T03:30:00+08:00');
  assert.ok(pacer.sleepWindow('web:douyin:default', nightNow));
  assert.equal(pacer.state('web:douyin:default', nightNow).state, 'sleep');
  assert.ok(pacer.sleepWindow('web:xhs:default', nightNow));
  assert.equal(pacer.state('web:xhs:default', nightNow).state, 'sleep');
  assert.equal(pacer.excludes('web:douyin:default', 'search.posts', nightNow), true);
  assert.equal(pacer.sleepWindow('web:douyin:default', now), null);
  assert.equal(pacer.sleepWindow('web:xhs:default', now), null);
  assert.equal(pacer.excludes('web:douyin:default', 'search.posts', now), false);

  store.close();
});

test('view() exposes read-only op_caps headroom that agrees with excludes() and never moves the pacing state', () => {
  const HOUR = 3600000, MIN = 60000;
  const profile = loadProfile('human_v1');
  let now = Date.parse('2026-12-22T10:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  const id = 'web:bili:default';
  store.register({ id, kind: 'web', capabilities: [{ platform: 'bili', operation: 'search.posts' }] });
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });
  const cap = pacer.settings(id).op_caps['search.posts'];
  const search = () => pacer.view(id).op_caps['search.posts'];

  assert.deepEqual(search(), {
    hourly_used: 0, hourly_cap: cap.hourly, hourly_remaining: cap.hourly,
    daily_used: 0, daily_cap: cap.daily, daily_remaining: cap.daily, next_allowed_at: null,
  });

  // One search: gap_min holds the next one although quota is left.
  const first = now;
  pacer.started(id, 'search.posts');
  pacer.finished(id, null, now, 'search.posts');
  let v = search();
  assert.equal(v.hourly_used, 1);
  assert.equal(v.hourly_remaining, cap.hourly - 1);
  assert.equal(v.next_allowed_at, Math.round(first + pacer.between(cap.gap_min) * MIN));
  assert.equal(pacer.excludes(id, 'search.posts'), true);
  now = v.next_allowed_at;
  assert.equal(search().next_allowed_at, null);
  assert.equal(pacer.excludes(id, 'search.posts'), false);

  // Hourly quota spent: the next slot opens one hour after the oldest run in the window.
  for (let i = 1; i < cap.hourly; i++) pacer.started(id, 'search.posts');
  v = search();
  assert.equal(v.hourly_remaining, 0);
  assert.equal(v.next_allowed_at, first + HOUR);
  now = first + HOUR - 1;
  assert.equal(pacer.excludes(id, 'search.posts'), true);
  now = first + HOUR;
  assert.equal(search().next_allowed_at, null);
  assert.equal(pacer.excludes(id, 'search.posts'), false);

  // Daily quota spent: nothing before local midnight, even with an empty hour.
  while (search().daily_remaining > 0) { now += 2 * HOUR / cap.daily; pacer.started(id, 'search.posts'); }
  now += 2 * HOUR;
  v = search();
  assert.equal(v.hourly_used, 0);
  assert.equal(v.daily_remaining, 0);
  assert.equal(v.next_allowed_at, Date.parse('2026-12-23T00:00:00+08:00'));
  assert.equal(pacer.excludes(id, 'search.posts'), true);

  const row = () => JSON.stringify(store.db.prepare('SELECT op_times,op_next,count,next_at,break_until FROM device_pacing WHERE device_id=?').get(id));
  const before = row();
  pacer.opHeadroom(id);
  assert.equal(row(), before);

  // A device without op caps reports none.
  store.register({ id: 'headless:bili', kind: 'headless', capabilities: [{ platform: 'bili', operation: 'profile.get' }] });
  assert.deepEqual(pacer.view('headless:bili').op_caps, {});
});
