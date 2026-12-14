'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');

test('web:douyin:default has tuned caps/reserves/3-per-hour search without altering web:xhs:default, and OPPO excludes search.posts through 2026-12-23', () => {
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

  // Douyin settings
  const dy = pacer.settings('web:douyin:default');
  assert.equal(dy.daily_cap, 68);
  assert.equal(dy.hourly_cap, 10);
  assert.equal(dy.rate.per_hour, 10);
  assert.equal(dy.op_caps['search.posts'].daily, 6);
  assert.equal(dy.op_caps['search.posts'].hourly, 3);
  assert.deepEqual(profile.web.sleep['web:douyin:default'], ['02:00', '07:00']);

  // Priority reserves: background stops at 48, normal stops at 62, campaign reaches 68
  assert.equal(pacer.kept('web:douyin:default', 'background'), 20);
  assert.equal(pacer.kept('web:douyin:default', 'normal'), 6);
  assert.equal(pacer.kept('web:douyin:default', 'campaign'), 0);

  // XHS web untouched
  const xhs = pacer.settings('web:xhs:default');
  assert.equal(xhs.daily_cap, 160);
  assert.equal(xhs.hourly_cap, 20);
  assert.equal(xhs.op_caps['search.posts'].daily, 14);

  // OPPO search.posts excluded during 7-day trust recovery, profile.posts still allowed
  assert.equal(pacer.excludes('android:c7dee0b3', 'search.posts', now), true);
  assert.equal(pacer.excludes('android:c7dee0b3', 'profile.posts', now), false);
  const afterProbation = Date.parse('2026-12-23T06:00:00+08:00');
  assert.equal(pacer.excludes('android:c7dee0b3', 'search.posts', afterProbation), false);

  // Sleep window at 03:30 CST blocks Douyin
  const sleepNow = Date.parse('2026-12-17T03:30:00+08:00');
  assert.ok(pacer.sleepWindow('web:douyin:default', sleepNow));
  assert.equal(pacer.sleepWindow('web:douyin:default', now), null);

  store.close();
});
