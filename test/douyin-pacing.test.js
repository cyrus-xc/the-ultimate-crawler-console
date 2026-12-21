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
