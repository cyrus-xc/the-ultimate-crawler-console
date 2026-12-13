'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');

test('web:douyin:default has dedicated conservative caps, reserves, search caps, and sleep window without altering web:xhs:default', () => {
  const profile = loadProfile('human_v1');
  const now = Date.parse('2026-12-14T10:00:00+08:00');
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

  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  // Douyin settings
  const dy = pacer.settings('web:douyin:default');
  assert.equal(dy.daily_cap, 60);
  assert.equal(dy.hourly_cap, 10);
  assert.equal(dy.rate.per_hour, 10);
  assert.equal(dy.op_caps['search.posts'].daily, 6);
  assert.equal(dy.op_caps['search.posts'].hourly, 2);
  assert.deepEqual(profile.web.sleep['web:douyin:default'], ['02:00', '07:00']);

  // Priority reserves: background stops at 30, normal stops at 54, campaign reaches 60
  assert.equal(pacer.kept('web:douyin:default', 'background'), 30);
  assert.equal(pacer.kept('web:douyin:default', 'normal'), 6);
  assert.equal(pacer.kept('web:douyin:default', 'campaign'), 0);

  // XHS settings untouched
  const xhs = pacer.settings('web:xhs:default');
  assert.equal(xhs.daily_cap, 160);
  assert.equal(xhs.hourly_cap, 20);
  assert.equal(xhs.op_caps['search.posts'].daily, 14);

  // Sleep window at 03:30 CST blocks Douyin
  const sleepNow = Date.parse('2026-12-14T03:30:00+08:00');
  assert.ok(pacer.sleepWindow('web:douyin:default', sleepNow));
  assert.equal(pacer.sleepWindow('web:douyin:default', now), null);

  store.close();
});
