'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const { LocalWorker, pacedAccepts } = require('../service/worker');
const { createServer } = require('../service/server');
const { computeWarmIn, listConfiguredStandbys } = require('../service/fleet_roles');
const { boundsForDevice, planDailyRhythm } = require('../tools/watcher/behavior_planner');
const { configuredStandbys } = require('../tools/watcher/self_heal');
const { sharedExits } = require('../tools/watcher/phone_proxy');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const XHS_CAPS = [
  { platform: 'xiaohongshu', operation: 'profile.posts' },
  { platform: 'xiaohongshu', operation: 'profile.get' },
  { platform: 'xiaohongshu', operation: 'search.posts' },
];

function baseProfile(deviceOverrides = {}, extraAndroid = {}) {
  return {
    fleet_roles: {
      default_role: 'active',
      warm_in_ramp_hours: 2,
      warm_in_start_factor: 0.25,
      warm_in_curve: 'linear',
      warm_in_exclude_ops: ['search.posts'],
      standby_allow_idle_priorities: [],
      standby_promoted_priorities: ['campaign', 'normal', 'background'],
    },
    android: {
      gap_s: { median: 8, sigma: 0.2, min: 5, max: 20 },
      burst: [20, 30],
      break_s: [60, 120],
      daily_cap: 120,
      hourly_cap: 16,
      start_stagger_s: [0, 0],
      rate: { ops: ['profile.get', 'profile.posts'], per_hour: 24, spread: [1, 1] },
      op_caps: {
        'search.posts': { daily: 12, hourly: 4, gap_min: [10, 15] },
        'profile.posts': { daily: 40, hourly: 8 },
      },
      devices: deviceOverrides,
      ...extraAndroid,
    },
    web: {
      gap_s: { median: 15, sigma: 0.2, min: 8, max: 30 },
      burst: [15, 20],
      break_s: [120, 180],
      daily_cap: 100,
      hourly_cap: 12,
      start_stagger_s: [0, 0],
      devices: {},
    },
    brake: {
      codes: ['VERIFICATION_REQUIRED', 'XHS_ACCESS_RESTRICTED'],
      repeat_window_h: 24,
      after_wake_min: [10, 10],
    },
  };
}

test('default active role is 100% backward compatible with existing config/pacing.json devices', () => {
  const now = Date.parse('2026-12-22T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  const redmi = 'android:7e9c701e';
  const oppo = 'android:c7dee0b3';
  const webXhs = 'web:xhs:default';
  store.register({ id: redmi, kind: 'android', serial: '7e9c701e', capabilities: XHS_CAPS });
  store.register({ id: oppo, kind: 'android', serial: 'c7dee0b3', capabilities: XHS_CAPS });
  store.register({ id: webXhs, kind: 'web', capabilities: XHS_CAPS });

  const profile = loadProfile('human_v1');
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  for (const id of [redmi, oppo, webXhs]) {
    const view = pacer.view(id, now);
    assert.equal(view.role, 'active', `${id} defaults to active`);
    assert.equal(view.effective_role, 'active');
    assert.equal(view.warm_in_progress, null);
    assert.equal(view.ramp_factor, 1);
    assert.equal(view.standby_promoted, false);
    assert.equal(view.promoted_reason, null);
  }
  assert.equal(pacer.kept(redmi, 'background', now), 30);
  assert.equal(pacer.kept(redmi, 'normal', now), 10);
  assert.equal(pacer.kept(redmi, 'campaign', now), 0);
  assert.deepEqual(configuredStandbys('human_v1'), []);
  store.close();
});

test('hot_standby suppresses idle background/normal/campaign traffic while active peers are healthy and respects allow_idle_priorities', async () => {
  const now = Date.parse('2026-12-22T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  const a1 = 'android:active1';
  const a2 = 'android:active2';
  const sb1 = 'android:standby1';
  const sbCamp = 'android:standby2';
  for (const id of [a1, a2, sb1, sbCamp]) {
    store.register({ id, kind: 'android', serial: id.split(':')[1], capabilities: XHS_CAPS });
  }

  const profile = baseProfile({
    [a1]: { role: 'active', daily_cap: 120 },
    [a2]: { daily_cap: 120 }, // omitted role -> active
    [sb1]: { role: 'hot_standby', daily_cap: 120 },
    [sbCamp]: { role: 'hot_standby', daily_cap: 120, standby_allow_idle_priorities: ['campaign'] },
  });
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  // Pure hot_standby stays completely idle while a1 and a2 are healthy
  assert.deepEqual(pacer.state(sb1, now), { state: 'standby', until: null });
  assert.equal(pacer.ready(sb1, now), false);
  assert.equal(pacer.excludes(sb1, 'profile.posts', now, { priority: 'background' }), true);
  assert.equal(pacer.excludes(sb1, 'profile.posts', now, { priority: 'normal' }), true);
  assert.equal(pacer.excludes(sb1, 'profile.posts', now, { priority: 'campaign' }), true);
  const v1 = pacer.view(sb1, now);
  assert.equal(v1.state, 'standby');
  assert.equal(v1.role, 'hot_standby');
  assert.equal(v1.effective_role, 'hot_standby');
  assert.equal(v1.standby_promoted, false);
  assert.equal(v1.promoted_reason, null);
  assert.equal(v1.ramp_factor, 0);

  // Campaign-capable standby still suppresses background & normal while ready for campaign
  assert.equal(pacer.state(sbCamp, now).state, 'ready');
  assert.equal(pacer.excludes(sbCamp, 'profile.posts', now, { priority: 'background' }), true);
  assert.equal(pacer.excludes(sbCamp, 'profile.posts', now, { priority: 'normal' }), true);
  assert.equal(pacer.excludes(sbCamp, 'profile.posts', now, { priority: 'campaign' }), false);

  // LocalWorker.dispatch() skips idle hot_standby and dispatches only to active peers
  const dispatched = [];
  const makeAdapter = (id) => ({
    version: "1.0.0",
    execute: async () => { dispatched.push(id); return { items: [], raw: {} }; },
  });
  store.submit({
    schema_version: "crawler.request.v1",
    idempotency_key: "standby-dispatch-1",
    platform: "xiaohongshu",
    operation: "profile.posts",
    effort: "full",
    priority: "background",
    targets: [{ user_id: "5a1b2c3d4e5f60718293a4b5" }],
  });
  const worker = new LocalWorker(store, new Map([[sb1, makeAdapter(sb1)], [a1, makeAdapter(a1)]]), { pacer });
  assert.equal(worker.dispatch(), 1);
  await worker.close();
  assert.deepEqual(dispatched, [a1], "idle standby must not receive background dispatch when active peer is healthy");

  // Worker accepts() rejects normal/background on idle standby
  const accepts = pacedAccepts(pacer);
  assert.equal(accepts(sb1, { operation: 'profile.posts', priority: 'background' }), false);
  assert.equal(accepts(sb1, { operation: 'profile.posts', priority: 'normal' }), false);
  assert.equal(accepts(a1, { operation: 'profile.posts', priority: 'background' }), true);

  // listConfiguredStandbys picks up both role:'hot_standby' and legacy android.hot_standby
  const legacyProfile = baseProfile({ [sb1]: { role: 'hot_standby' } }, { hot_standby: ['android:legacy_sb'] });
  assert.deepEqual(listConfiguredStandbys(legacyProfile, 'android').sort(), ['android:legacy_sb', sb1]);
  store.close();
});

test('hot_standby automatically promotes when an active peer brakes or goes unavailable, and demotes when peer recovers', () => {
  let now = Date.parse('2026-12-22T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  const a1 = 'android:active1';
  const a2 = 'android:active2';
  const sb1 = 'android:standby1';
  const sb2 = 'android:standby2';
  for (const id of [a1, a2, sb1, sb2]) {
    store.register({ id, kind: 'android', serial: id.split(':')[1], capabilities: XHS_CAPS });
  }

  const profile = baseProfile({
    [a1]: { role: 'active', daily_cap: 120 },
    [a2]: { role: 'active', daily_cap: 120 },
    [sb1]: { role: 'hot_standby', daily_cap: 120 },
    [sb2]: { role: 'hot_standby', daily_cap: 120, standby_promoted_priorities: ['campaign', 'normal'] },
  });
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  // Initially both standbys idle
  assert.equal(pacer.view(sb1, now).standby_promoted, false);
  assert.equal(pacer.view(sb2, now).standby_promoted, false);

  // Active peer a1 hits verification brake -> only sb1 (rank 0) promotes; sb2 stays in reserve
  pacer.finished(a1, 'VERIFICATION_REQUIRED', now, 'profile.posts');
  assert.equal(pacer.state(a1, now).state, 'brake');
  const vSb1 = pacer.view(sb1, now);
  assert.equal(vSb1.role, 'hot_standby');
  assert.equal(vSb1.effective_role, 'active');
  assert.equal(vSb1.standby_promoted, true);
  assert.equal(vSb1.promoted_reason, `peer_braked:${a1}`);
  assert.equal(vSb1.promoted_for, a1);
  assert.equal(vSb1.ramp_factor, 1);
  assert.equal(vSb1.state, 'ready');
  assert.equal(pacer.excludes(sb1, 'profile.posts', now, { priority: 'background' }), false);
  assert.equal(pacer.excludes(sb1, 'profile.posts', now, { priority: 'normal' }), false);
  assert.equal(pacer.view(sb2, now).standby_promoted, false);

  // Second active peer a2 becomes unavailable -> sb2 also promotes with restricted priorities
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(a2);
  const vSb2 = pacer.view(sb2, now);
  assert.equal(vSb2.standby_promoted, true);
  assert.equal(vSb2.effective_role, 'active');
  assert.equal(vSb2.promoted_reason, `peer_unavailable:${a2}`);
  assert.equal(pacer.excludes(sb2, 'profile.posts', now, { priority: 'campaign' }), false);
  assert.equal(pacer.excludes(sb2, 'profile.posts', now, { priority: 'normal' }), false);
  assert.equal(pacer.excludes(sb2, 'profile.posts', now, { priority: 'background' }), true, 'respects standby_promoted_priorities');

  // If sb1 itself gets braked, sb1 enters brake state and is no longer promoted
  pacer.finished(sb1, 'VERIFICATION_REQUIRED', now, 'profile.posts');
  const vSb1Braked = pacer.view(sb1, now);
  assert.equal(vSb1Braked.state, 'brake');
  assert.equal(vSb1Braked.standby_promoted, false);

  // Peer a2 recovers and a1 brake expires -> sb2 automatically returns to idle hot_standby
  store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(a2);
  const brakeUntil = pacer.view(a1, now).brake_until;
  now = brakeUntil + 5 * MIN;
  const vSb2Back = pacer.view(sb2, now);
  assert.equal(vSb2Back.standby_promoted, false);
  assert.equal(vSb2Back.effective_role, 'hot_standby');
  assert.equal(vSb2Back.promoted_reason, null);
  assert.equal(vSb2Back.state, 'standby');
  store.close();
});

test('hot_standby honors explicit runtime/brain/standby.json directive and expires automatically', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standby-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const standbyFile = path.join(dir, 'standby.json');

  let now = Date.parse('2026-12-22T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  const a1 = 'android:active1';
  const sb1 = 'android:standby1';
  store.register({ id: a1, kind: 'android', serial: 'active1', capabilities: XHS_CAPS });
  store.register({ id: sb1, kind: 'android', serial: 'standby1', capabilities: XHS_CAPS });

  const profile = baseProfile({ [a1]: { role: 'active' }, [sb1]: { role: 'hot_standby' } });
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5, standbyFile });

  assert.equal(pacer.view(sb1, now).standby_promoted, false);

  fs.writeFileSync(standbyFile, JSON.stringify({
    version: 1,
    updated_at: now,
    promoted: { [sb1]: { for_device_id: a1, reason: 'PHONE_BRAKED', since: now, expires_at: now + HOUR } },
  }));

  const promoted = pacer.view(sb1, now);
  assert.equal(promoted.standby_promoted, true);
  assert.equal(promoted.effective_role, 'active');
  assert.equal(promoted.promoted_reason, 'directive:PHONE_BRAKED');
  assert.equal(promoted.promoted_for, a1);

  now += HOUR + 1000;
  const expired = pacer.view(sb1, now);
  assert.equal(expired.standby_promoted, false);
  assert.equal(expired.effective_role, 'hot_standby');
  store.close();
});

test('warm_in 2-hour ramp smoothly scales daily/hourly/rate/op_caps across t=0, 30m, 60m, 120m+ and transitions to active', () => {
  const T0 = Date.parse('2026-12-22T10:00:00+08:00');
  let now = T0;
  const store = new Store(':memory:', { now: () => now });
  const warmId = 'android:newphone1';
  store.register({ id: warmId, kind: 'android', serial: 'newphone1', capabilities: XHS_CAPS });

  const profile = baseProfile({
    [warmId]: {
      role: 'warm_in',
      warm_in_started_at: new Date(T0).toISOString(),
      warm_in_ramp_hours: 2,
      warm_in_start_factor: 0.25,
      daily_cap: 120,
      hourly_cap: 16,
      rate: { ops: ['profile.get', 'profile.posts'], per_hour: 24, spread: [1, 1] },
      op_caps: {
        'search.posts': { daily: 12, hourly: 4 },
        'profile.posts': { daily: 40, hourly: 8 },
      },
    },
  });
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });

  // t = 0m: 25% ramp factor, search.posts excluded during warm_in
  const v0 = pacer.view(warmId, T0);
  assert.equal(v0.role, 'warm_in');
  assert.equal(v0.effective_role, 'warm_in');
  assert.equal(v0.warm_in_progress, 0);
  assert.equal(v0.ramp_factor, 0.25);
  assert.equal(v0.cap, 30);
  assert.equal(v0.hourly_cap, 4);
  assert.equal(pacer.rateCap(warmId, T0), 6);
  assert.equal(v0.op_caps['profile.posts'].daily_cap, 10);
  assert.equal(v0.op_caps['profile.posts'].hourly_cap, 2);
  assert.equal(v0.op_caps['search.posts'].daily_cap, 0);
  assert.equal(v0.op_caps['search.posts'].excluded_by_role, 'warm_in');
  assert.equal(pacer.excludes(warmId, 'search.posts', T0), true);
  assert.equal(pacer.excludes(warmId, 'profile.posts', T0), false);

  // t = 30m: progress 0.25 -> factor 0.4375
  const t30 = T0 + 30 * MIN;
  const v30 = pacer.view(warmId, t30);
  assert.equal(v30.warm_in_progress, 0.25);
  assert.equal(v30.ramp_factor, 0.4375);
  assert.equal(v30.effective_role, 'warm_in');
  assert.equal(v30.cap, 52);
  assert.equal(v30.hourly_cap, 7);
  assert.equal(pacer.rateCap(warmId, t30), 10);
  assert.equal(pacer.excludes(warmId, 'search.posts', t30), true);

  // t = 60m: progress 0.5 -> factor 0.625
  const t60 = T0 + 60 * MIN;
  const v60 = pacer.view(warmId, t60);
  assert.equal(v60.warm_in_progress, 0.5);
  assert.equal(v60.ramp_factor, 0.625);
  assert.equal(v60.effective_role, 'warm_in');
  assert.equal(v60.cap, 75);
  assert.equal(v60.hourly_cap, 10);
  assert.equal(pacer.rateCap(warmId, t60), 15);
  assert.equal(v60.op_caps['profile.posts'].daily_cap, 25);
  assert.equal(v60.op_caps['profile.posts'].hourly_cap, 5);

  // t = 120m: ramp completes -> automatic transition to effective_role 'active', never exceeds steady caps
  const t120 = T0 + 120 * MIN;
  const v120 = pacer.view(warmId, t120);
  assert.equal(v120.role, 'warm_in');
  assert.equal(v120.effective_role, 'active');
  assert.equal(v120.warm_in_progress, 1);
  assert.equal(v120.ramp_factor, 1);
  assert.equal(v120.cap, 120);
  assert.equal(v120.hourly_cap, 16);
  assert.equal(pacer.rateCap(warmId, t120), 24);
  assert.equal(pacer.excludes(warmId, 'search.posts', t120), false);
  assert.equal(v120.op_caps['search.posts'].daily_cap, 12);
  assert.equal(v120.op_caps['profile.posts'].daily_cap, 40);

  // t = 240m: post-completion never exceeds steady caps
  const t240 = T0 + 240 * MIN;
  const v240 = pacer.view(warmId, t240);
  assert.equal(v240.effective_role, 'active');
  assert.equal(v240.ramp_factor, 1);
  assert.equal(v240.cap, 120);
  assert.equal(v240.hourly_cap, 16);

  // Stepped curve verification
  assert.equal(computeWarmIn({ startedAt: T0, curve: 'stepped', now: T0 + 10 * MIN }).ramp_factor, 0.25);
  assert.equal(computeWarmIn({ startedAt: T0, curve: 'stepped', now: T0 + 35 * MIN }).ramp_factor, 0.5);
  assert.equal(computeWarmIn({ startedAt: T0, curve: 'stepped', now: T0 + 65 * MIN }).ramp_factor, 0.75);
  assert.equal(computeWarmIn({ startedAt: T0, curve: 'stepped', now: T0 + 95 * MIN }).ramp_factor, 0.9);
  assert.equal(computeWarmIn({ startedAt: T0, curve: 'stepped', now: T0 + 125 * MIN }).ramp_factor, 1);
  store.close();
});

test('warm_in respects brake resets, combines safely with recovery_tier, and persists auto-start across restarts', () => {
  const T0 = Date.parse('2026-12-22T10:00:00+08:00');
  let now = T0;
  const store = new Store(':memory:', { now: () => now });
  const warmId = 'android:newphone2';
  store.register({ id: warmId, kind: 'android', serial: 'newphone2', capabilities: XHS_CAPS });

  // Without warm_in_started_at in the config the first item starts the ramp, and SQLite keeps it across restarts
  const profile = baseProfile({
    [warmId]: {
      role: 'warm_in',
      daily_cap: 120,
      hourly_cap: 16,
      recovery_tier: { clean_hours: 48, daily_cap: 80, hourly_cap: 12 },
    },
  });
  const pacer1 = new Pacer(store, profile, { now: () => now, random: () => 0.5 });
  assert.equal(pacer1.view(warmId, T0 - HOUR).warm_in_progress, 0);
  pacer1.started(warmId, 'profile.get', T0);
  assert.equal(pacer1.view(warmId, T0).warm_in_progress, 0, 'the hour before the first item does not count');

  // Simulate process restart 60m later -> progress continues at 0.5 (not reset!)
  now = T0 + 60 * MIN;
  const pacer2 = new Pacer(store, profile, { now: () => now, random: () => 0.5 });
  assert.equal(pacer2.view(warmId, now).warm_in_progress, 0.5);
  assert.equal(pacer2.view(warmId, now).ramp_factor, 0.625);

  // Device triggers a platform brake at T0 + 60m
  pacer2.finished(warmId, 'VERIFICATION_REQUIRED', now, 'profile.posts');
  const whileBraked = pacer2.view(warmId, now + 5 * MIN);
  assert.equal(whileBraked.state, 'brake');
  assert.equal(whileBraked.warm_in_progress, 0);
  assert.equal(whileBraked.ramp_factor, 0.25);
  assert.equal(whileBraked.warm_in_brake_reset, true);

  // After brake expires, ramp restarts cleanly from brake_until (does NOT skip to 1.0!)
  // and scales the 48h recovery_tier cap (80), never exceeding recovery or steady caps.
  const brakeEnd = whileBraked.brake_until;
  const after1 = pacer2.view(warmId, brakeEnd + 1 * MIN);
  assert.equal(after1.effective_role, 'warm_in');
  assert.ok(after1.ramp_factor < 0.27, `expected freshly reset ramp near 0.25, got ${after1.ramp_factor}`);
  assert.ok(after1.cap <= 22, `expected ramped recovery cap <= 22, got ${after1.cap}`);

  const after60 = pacer2.view(warmId, brakeEnd + 60 * MIN);
  assert.equal(after60.warm_in_progress, 0.5);
  assert.equal(after60.ramp_factor, 0.625);
  assert.equal(after60.cap, 50, '62.5% of recovery_tier 80');

  const after120 = pacer2.view(warmId, brakeEnd + 120 * MIN);
  assert.equal(after120.effective_role, 'active');
  assert.equal(after120.warm_in_progress, 1);
  assert.equal(after120.ramp_factor, 1);
  assert.equal(after120.cap, 80, 'post-warm-in stays within 48h recovery_tier cap');
  store.close();
});

test('behavior_planner respects warm_in ramped bounds and skips unpromoted hot_standby', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-roles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const T0 = Date.parse('2026-12-22T10:00:00+08:00');
  const warmId = 'android:warm1';
  const sbId = 'android:sb1';
  const pacingCfg = {
    human_v1: baseProfile({
      [warmId]: {
        role: 'warm_in',
        warm_in_started_at: new Date(T0).toISOString(),
        warm_in_ramp_hours: 2,
        warm_in_start_factor: 0.25,
        daily_cap: 120,
        daily_cap_range: [100, 140],
      },
      [sbId]: { role: 'hot_standby', daily_cap: 120, daily_cap_range: [100, 140] },
    }),
  };

  // At t=0 (factor 0.25): [100, 140] -> [25, 35]
  const b0 = boundsForDevice(pacingCfg, warmId, null, { now: T0 });
  assert.equal(b0.tier, 'warm_in');
  assert.equal(b0.ramp_factor, 0.25);
  assert.equal(b0.daily_min, 25);
  assert.equal(b0.daily_max, 35);

  // At t=60m (factor 0.625): [100, 140] -> [62, 87]
  const b60 = boundsForDevice(pacingCfg, warmId, null, { now: T0 + 60 * MIN });
  assert.equal(b60.daily_min, 62);
  assert.equal(b60.daily_max, 87);

  // At t=120m+: full steady bounds [100, 140]
  const b120 = boundsForDevice(pacingCfg, warmId, null, { now: T0 + 120 * MIN });
  assert.equal(b120.tier, 'steady');
  assert.equal(b120.daily_min, 100);
  assert.equal(b120.daily_max, 140);

  // planDailyRhythm skips idle hot_standby and clamps warm_in plan inside ramped bounds
  const store = new Store(':memory:', { now: () => T0 + 60 * MIN });
  store.register({ id: warmId, kind: 'android', serial: 'warm1', capabilities: XHS_CAPS });
  store.register({ id: sbId, kind: 'android', serial: 'sb1', capabilities: XHS_CAPS });
  const asked = [];
  const res = await planDailyRhythm({
    db: store.db,
    pacingCfg,
    outFile: path.join(dir, 'watcher', 'rhythm-plan.json'),
    deviceIds: [warmId, sbId],
    now: T0 + 60 * MIN,
    ask: async (_sys, user) => {
      asked.push(JSON.parse(user));
      return JSON.stringify({
        daily_cap: 130, // wild cap above warm_in ceiling -> must clamp to 87!
        peak_hours: [12, 20],
        quiet_hours: [15, 16],
        burst_style: 'medium_casual',
        gap_multiplier: 1.05,
        friction_prebrake: false,
        reason: 'warm-in day 1',
      });
    },
  });
  assert.equal(asked.length, 1, 'only warm_in planned, unpromoted hot_standby skipped');
  assert.equal(asked[0].device_id, warmId);
  assert.equal(res.planned.length, 1);
  assert.equal(res.planned[0].daily_cap, 87);

  // DB-persisted warm_in_started_at (omitted from config) must advance through 2h ramp to steady bounds
  const warmDbId = 'android:warmdb1';
  store.register({ id: warmDbId, kind: 'android', serial: 'warmdb1', capabilities: XHS_CAPS });
  const dbPacingCfg = {
    human_v1: baseProfile({
      [warmDbId]: { role: 'warm_in', daily_cap: 120, daily_cap_range: [100, 140] },
    }),
  };
  const pacerDb = new Pacer(store, dbPacingCfg.human_v1, { now: () => T0, random: () => 0.5 });
  pacerDb.started(warmDbId, 'profile.get', T0);
  assert.equal(pacerDb.view(warmDbId, T0).warm_in_progress, 0, 'persists warm_in_started_at=T0 in SQLite');

  const resMid = await planDailyRhythm({
    db: store.db,
    pacingCfg: dbPacingCfg,
    outFile: path.join(dir, 'watcher', 'rhythm-plan-db-mid.json'),
    deviceIds: [warmDbId],
    now: T0 + 60 * MIN,
    ask: async () => JSON.stringify({ daily_cap: 135, peak_hours: [12, 20], quiet_hours: [15, 16], burst_style: 'medium_casual', gap_multiplier: 1.0, friction_prebrake: false, reason: 'mid ramp' }),
  });
  assert.equal(resMid.planned[0].tier, 'warm_in');
  assert.equal(resMid.planned[0].daily_cap, 87, 'mid-ramp clamps to 62.5% of 140 (not stuck at 25%)');

  const resDone = await planDailyRhythm({
    db: store.db,
    pacingCfg: dbPacingCfg,
    outFile: path.join(dir, 'watcher', 'rhythm-plan-db-done.json'),
    deviceIds: [warmDbId],
    now: T0 + 130 * MIN,
    ask: async () => JSON.stringify({ daily_cap: 135, peak_hours: [12, 20], quiet_hours: [15, 16], burst_style: 'medium_casual', gap_multiplier: 1.0, friction_prebrake: false, reason: 'post ramp' }),
  });
  assert.equal(resDone.planned[0].tier, 'steady', 'graduated after 2h using DB warm_in_started_at');
  assert.equal(resDone.planned[0].daily_cap, 135, 'steady bounds unlocked after DB-persisted 2h ramp');
  store.close();
});

test('/v1/devices exposes role, effective_role, warm_in_progress, ramp_factor, standby_promoted, and promoted_reason', async (t) => {
  const T0 = Date.parse('2026-12-22T10:00:00+08:00');
  let now = T0 + 60 * MIN;
  const store = new Store(':memory:', { now: () => now });
  const activeId = 'android:p1';
  const standbyId = 'android:p2';
  const warmId = 'android:p3';
  for (const id of [activeId, standbyId, warmId]) {
    store.register({ id, kind: 'android', serial: id.split(':')[1], capabilities: XHS_CAPS });
  }
  const profile = baseProfile({
    [activeId]: { role: 'active', daily_cap: 120 },
    [standbyId]: { role: 'hot_standby', daily_cap: 120 },
    [warmId]: { role: 'warm_in', warm_in_started_at: new Date(T0).toISOString(), daily_cap: 120, hourly_cap: 16 },
  });
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });
  const token = 'test-fleet-roles-token-000000000000';
  // The live server has an inventory, whose describe() returns the whole device row, `role` column included.
  const server = createServer({ store, token, pacer, inventory: { describe: (d) => ({ ...d }) } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });

  const getDevices = async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/devices`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    return Object.fromEntries(body.devices.map((d) => [d.id, d]));
  };

  let devs = await getDevices();
  assert.equal(devs[activeId].role, 'active');
  assert.equal(devs[activeId].effective_role, 'active');
  assert.equal(devs[activeId].ramp_factor, 1);
  assert.equal(devs[activeId].standby_promoted, false);

  assert.equal(devs[standbyId].role, 'hot_standby');
  assert.equal(devs[standbyId].effective_role, 'hot_standby');
  assert.equal(devs[standbyId].standby_promoted, false);
  assert.equal(devs[standbyId].promoted_reason, null);
  assert.equal(devs[standbyId].pacing.state, 'standby');

  assert.equal(devs[warmId].role, 'warm_in');
  assert.equal(devs[warmId].effective_role, 'warm_in');
  assert.equal(devs[warmId].warm_in_progress, 0.5);
  assert.equal(devs[warmId].ramp_factor, 0.625);
  assert.equal(devs[warmId].pacing.cap, 75);
  assert.equal(devs[warmId].pacing.op_caps['search.posts'].daily_cap, 0);

  // Trigger brake on activeId -> standbyId promotes on /v1/devices; advance past 2h -> warmId graduates to active
  pacer.finished(activeId, 'VERIFICATION_REQUIRED', now, 'profile.posts');
  now = T0 + 130 * MIN;
  devs = await getDevices();
  assert.equal(devs[standbyId].standby_promoted, true);
  assert.equal(devs[standbyId].effective_role, 'active');
  assert.equal(devs[standbyId].promoted_reason, `peer_braked:${activeId}`);
  assert.equal(devs[standbyId].pacing.standby_promoted, true);

  assert.equal(devs[warmId].role, 'warm_in');
  assert.equal(devs[warmId].effective_role, 'active');
  assert.equal(devs[warmId].warm_in_progress, 1);
  assert.equal(devs[warmId].ramp_factor, 1);
  assert.equal(devs[warmId].pacing.cap, 120);
});


test('a standby that shares an exit with a working phone is not promoted, by failover or by directive', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standby-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-22T10:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  const [p1, p2, p3, p4] = ['android:p1', 'android:p2', 'android:p3', 'android:p4'];
  for (const id of [p1, p2, p3, p4]) store.register({ id, kind: 'android', serial: id.split(':')[1], capabilities: XHS_CAPS });
  const profile = baseProfile({ [p1]: { daily_cap: 120 }, [p2]: { daily_cap: 120 }, [p3]: { role: 'hot_standby', daily_cap: 120 }, [p4]: { role: 'hot_standby', daily_cap: 120 } });
  const standbyFile = path.join(dir, 'standby.json');
  const relay = (host) => ({ host, port: 1080 });
  let config = {};
  const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5, standbyFile, sharedExits: () => sharedExits(config) });
  const promoted = () => [p3, p4].filter((id) => pacer.roleStatus(id).standby_promoted);
  pacer.finished(p1, 'VERIFICATION_REQUIRED', now, 'profile.posts');
  assert.deepEqual(promoted(), [p3]);

  config = { [p2]: relay('a'), [p3]: relay('a'), [p4]: relay('b') };
  assert.deepEqual(promoted(), [p4], 'the next standby covers instead');
  assert.equal(pacer.excludes(p3, 'profile.posts', now, { priority: 'campaign' }), true);
  fs.writeFileSync(standbyFile, JSON.stringify({ version: 1, promoted: { [p3]: { for_device_id: p1, reason: 'PHONE_BRAKED', expires_at: now + HOUR } } }));
  assert.deepEqual(promoted(), [p4], 'a directive neither overrides it nor uses up the place of the next standby');
  fs.rmSync(standbyFile);

  config = { [p1]: relay('a'), [p3]: relay('a') };
  assert.deepEqual(promoted(), [p3], 'the exit of the resting phone is free');
});
