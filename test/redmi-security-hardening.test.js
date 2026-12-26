'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../service/store');
const { Pacer, loadProfile, localDay } = require('../service/pacer');
const { WebActivity } = require('../service/web_activity');
const { XhsNavigation } = require('../adapters/xhs-phone/navigation');
const { browseFeed } = require('../adapters/xhs-phone/warmup');
const { incidentFacts, factLine } = require('../tools/watcher/facts');

const MIN = 60000;
const HOUR = 60 * MIN;
const AFTERNOON = localDay(Date.UTC(2026, 11, 12, 6)) + 14 * HOUR;
const REDMI = 'android:7e9c701e';
const WEB = 'web:xhs:default';

test('Q1+Q6 Redmi keeps flat pace=1, excludes search.posts, and applies flat 24h 0.65x post-Class-C cap', (t) => {
  const now = AFTERNOON;
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e' });
  store.register({ id: WEB, kind: 'web' });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  pacer.row(REDMI, now);
  assert.equal(pacer.pace(REDMI, now), 1, 'pace is always fixed at 1');
  assert.equal(pacer.excludes(REDMI, 'search.posts', now), true);
  assert.equal(pacer.excludes(REDMI, 'profile.posts', now), false);
  const steady = pacer.effectiveDailyCap(REDMI, now);
  assert.equal(steady.tier, 'steady');
  assert.ok(steady.cap >= 105 && steady.cap <= 130);
  assert.equal(pacer.effectiveHourlyCap(REDMI, now), 20);

  // Recent Class C brake -> 24h 0.65x post-Class-C cap
  store.db.prepare("UPDATE device_pacing SET last_brake_at=?, last_hard_brake_at=?, brake_until=?, brake_class='C' WHERE device_id=?").run(now - 3600e3, now - 3600e3, now - 600e3, REDMI);
  const rec = pacer.effectiveDailyCap(REDMI, now);
  assert.equal(rec.tier, 'recovery');
  assert.equal(rec.cap, Math.round(steady.cap * 0.65));
  assert.equal(pacer.effectiveHourlyCap(REDMI, now), 13);
});

test('Q2 Web->Phone campaign stagger blocks phone campaign read for 45s after a web campaign attempt', (t) => {
  let now = AFTERNOON;
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  const caps = [{ platform: 'xiaohongshu', operation: 'post.detail' }, { platform: 'xiaohongshu', operation: 'profile.posts' }];
  store.register({ id: WEB, kind: 'web', capabilities: caps });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: caps });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  // Complete a campaign attempt on Web
  const r = store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'camp-web-1',
    platform: 'xiaohongshu',
    operation: 'post.detail',
    priority: 'campaign',
    effort: 'full',
    targets: [{ post_id: '6b1b9cfb000000000b03be5d' }],
    routing: { kinds: ['web'] },
  });
  const c = store.claim({ deviceIds: [WEB] });
  store.commit(c, { done: true });

  // 10s later -> phone campaign must wait
  now += 10000;
  assert.equal(pacer.excludes(REDMI, 'profile.posts', now, { priority: 'campaign' }), true);
  // 50s after web finished -> phone campaign allowed
  now += 40000;
  assert.equal(pacer.excludes(REDMI, 'profile.posts', now, { priority: 'campaign' }), false);
});

test('Q3 navigation overshoot uses distinct X coordinate and >=1.5s wait; warmup halts on English Security Restrictions', async () => {
  const swipes = [];
  const waits = [];
  const screen = [
    { text: 'Notes', package: 'com.xingin.xhs', center: [540, 1200], width: 1080, height: 2200, clickable: 'true', enabled: 'true' },
  ];
  const adb = {
    ui: async () => screen,
    shell: async (...a) => { if (a[1] === 'swipe') swipes.push(a.slice(2).map(Number)); },
    tap: async () => {},
    wait: async (ms) => { waits.push(ms); },
  };
  // Force r() to trigger overshoot (r() < 0.07)
  let seq = 0;
  const draws = [0.5, 0.5, 0.5, 0.5, 0.5, 0.02, 0.5, 0.5, 0.2, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
  const nav = new XhsNavigation(adb, { guard: () => {}, random: () => draws[seq++ % draws.length] });
  await nav.swipe(1);
  assert.equal(swipes.length, 2, 'overshoot correction fired');
  assert.notEqual(swipes[0][0], swipes[1][0], 'overshoot start X must differ from main swipe X');
  assert.ok(waits[0] >= 1500, `overshoot wait must be >=1500ms, got ${waits[0]}`);

  // Warmup must stop immediately on English Security Restrictions screen
  const secScreen = [
    { text: 'Security Restrictions', package: 'com.xingin.xhs', center: [540, 800], width: 800, height: 100 },
    { text: 'Account abnormal. Switch account and retry.', package: 'com.xingin.xhs', center: [540, 950], width: 800, height: 100 },
  ];
  await assert.rejects(
    browseFeed({ ui: async () => secScreen, shell: async () => {}, tap: async () => {}, wait: async () => {} }, { guard: () => {}, dwell: async () => {}, random: () => 0.5 }),
    { code: 'XHS_ACCESS_RESTRICTED' },
  );
});

test('Q5 facts.js exposes 6h profile burst, 2h DM+crawl overlap, and 12h FAST_INPUT candidates for Qwen 3.8FN', () => {
  const res = incidentFacts(
    { code: 'LOGIN_OR_VERIFICATION_REQUIRED', op: 'profile.posts' },
    { items: [{ t: -20, op: 'profile.posts', state: 'failed', code: 'LOGIN_OR_VERIFICATION_REQUIRED' }], gaps_s: [] },
    [],
    {
      dailyCap: 200,
      countToday: 88,
      profilePosts6h: 57,
      openLinks6h: 63,
      dmSent2h: 2,
      fastInput12h: 1,
    },
  );
  const ids = res.candidates.map((c) => c.id);
  assert.ok(ids.includes('profile_burst_6h'));
  assert.ok(ids.includes('dm_crawl_overlap'));
  assert.ok(ids.includes('recent_fast_input'));
  const line = factLine(res.facts);
  assert.match(line, /6 h load: 57 profile\.posts, 63 deep links/);
  assert.match(line, /2 DM\(s\) sent in prior 2 h/);
  assert.match(line, /1 FAST_INPUT hit\(s\) in 12 h/);
});
