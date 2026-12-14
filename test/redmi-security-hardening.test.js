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

test('Q1+Q6 Redmi speed.max clamps persisted pace 1.477 -> 1.0 and probation caps apply through Dec 17', (t) => {
  const now = AFTERNOON;
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e' });
  store.register({ id: WEB, kind: 'web' });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  // Simulate persisted accelerated pace from prior days
  pacer.row(REDMI, now);
  store.db.prepare('UPDATE device_pacing SET pace=1.477, pace_since=? WHERE device_id=?').run(now - 3600e3, REDMI);

  assert.equal(pacer.pace(REDMI, now), 1.0, 'persisted pace > speed.max must clamp immediately to 1.0');
  // Simulate recent brake -> 48h recovery_tier (~80 [68,92], 18/h) applies
  store.db.prepare('UPDATE device_pacing SET last_brake_at=?, brake_until=? WHERE device_id=?').run(now - 3600e3, now - 600e3, REDMI);
  const set = pacer.settings(REDMI, now);
  assert.equal(set.daily_cap, 80, '48h recovery_tier daily_cap (~80)');
  assert.deepEqual(set.daily_cap_range, [68, 92]);
  assert.equal(set.hourly_cap, 13, '48h recovery_tier hourly_cap');
  assert.equal(set.rate.per_hour, 18);
  assert.deepEqual(set.runs['profile.posts'].run, [2, 5]);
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

test('Q4 DM/follow crawl cooldown defers opening DM right after a crawl and cools down phone after DM', (t) => {
  let now = localDay(Date.UTC(2026, 11, 12, 6)) + 22 * HOUR; // 22:00 CST (inside Redmi active window 21:00-25:00)
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const prof4 = loadProfile('human_v1'); delete prof4.android.usage;
  const pacer = new Pacer(store, prof4, { now: () => now, random: () => 0.5 });
  const act = new WebActivity(store, new Map([[REDMI, { activity: async () => ({ state: 'sent' }), textInput: true }]]), {
    pacer,
    phoneActivity: true,
    now: () => now,
    plan: {
      devices: { [REDMI]: { follow: { avg: 2, min: 0, max: 3 }, dm: { avg: 1.5, min: 1, max: 2 }, dm_crawl_cooldown_min: 25, active: [['21:00', '25:00']] } },
      dm_after_days: [1, 1],
    },
  });
  t.after(async () => { await act.close(); });

  const uid = '5c87a736000000001001812e';
  const f = act.propose('follow', REDMI, { user_id: uid, nickname: '面包战士' });
  store.db.prepare("UPDATE activities SET state='done', done_at=? WHERE id=?").run(now - 2 * 24 * HOUR, f.id);
  const dm = act.propose('dm', REDMI, { user_id: uid, nickname: '面包战士', message: '你好' });
  act.decide(dm.id, true);

  // Just finished a profile.posts crawl 5 min ago -> opening DM must be deferred
  const req = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'c1', platform: 'xiaohongshu', operation: 'profile.posts', effort: 'full', targets: [{ user_id: uid }], routing: { kinds: ['android'] } });
  const cl = store.claim({ deviceIds: [REDMI] });
  store.commit(cl, { done: true });
  now += 5 * MIN;
  assert.equal(act.due(REDMI, now, { phone: true }), null, 'opening DM deferred while crawl cooldown active');

  // After 30 min -> opening DM allowed
  now += 25 * MIN;
  assert.equal(act.due(REDMI, now, { phone: true })?.kind, 'dm');

  // Post-DM coolDown puts phone into break for 25 min
  pacer.coolDown(REDMI, 25 * MIN, now);
  assert.equal(pacer.state(REDMI, now).state, 'break');
  assert.ok(pacer.state(REDMI, now).until >= now + 25 * MIN);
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
