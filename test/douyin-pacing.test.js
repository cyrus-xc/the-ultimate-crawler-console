'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');

test('web:douyin:default has 25% 24/7 caps/reserves + 02-07 CST search guard without altering web:xhs:default, and OPPO excludes search.posts through 2026-12-23', () => {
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

  // Douyin 25% fleet settings (24/7 with night search guard)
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
  assert.equal(profile.web.sleep['web:douyin:default'], undefined);

  // Priority reserves: campaign=6, normal=20 -> background keeps 26
  assert.equal(pacer.kept('web:douyin:default', 'background'), 26);
  assert.equal(pacer.kept('web:douyin:default', 'normal'), 6);
  assert.equal(pacer.kept('web:douyin:default', 'campaign'), 0);

  // XHS web strict caps untouched
  const xhs = pacer.settings('web:xhs:default');
  assert.equal(xhs.daily_cap, 160);
  assert.equal(xhs.hourly_cap, 20);
  assert.equal(xhs.op_caps['search.posts'].daily, 14);

  // OPPO search.posts excluded during 7-day trust recovery, profile.posts still allowed
  assert.equal(pacer.excludes('android:c7dee0b3', 'search.posts', now), true);
  assert.equal(pacer.excludes('android:c7dee0b3', 'profile.posts', now), false);
  const afterProbation = Date.parse('2026-12-23T06:00:00+08:00');
  assert.equal(pacer.excludes('android:c7dee0b3', 'search.posts', afterProbation), false);

  // 24/7 awake at 03:30 CST, but search.posts is hard-blocked while profile.posts is allowed
  const nightNow = Date.parse('2026-12-17T03:30:00+08:00');
  assert.equal(pacer.sleepWindow('web:douyin:default', nightNow), null);
  assert.equal(pacer.excludes('web:douyin:default', 'search.posts', nightNow), true);
  assert.equal(pacer.excludes('web:douyin:default', 'profile.posts', nightNow), false);
  assert.equal(pacer.excludes('web:douyin:default', 'search.posts', now), false);

  store.close();
});
