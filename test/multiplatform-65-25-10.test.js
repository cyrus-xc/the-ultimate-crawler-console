'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer, loadProfile, localDay } = require('../service/pacer');
const { PhoneWarmup } = require('../service/phone_warmup');
const { WebActivity } = require('../service/web_activity');
const { Watcher, WEB_SELF_FIX } = require('../tools/watcher/watcher');
const { Checkup, gather } = require('../tools/watcher/checkup');
const bp = require('../tools/watcher/behavior_planner');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const REDMI = 'android:7e9c701e', OPPO = 'android:c7dee0b3';
const XHS_WEB = 'web:xhs:default', DY_WEB = 'web:douyin:default', BILI_WEB = 'web:bili:default';

const settle = async (svc) => {
  const ps = [...(svc.running instanceof Map ? svc.running.values() : []), ...(svc.active instanceof Map ? [...svc.active.values()].map(t => t.done) : [])];
  await Promise.allSettled(ps);
};

test('Q2: PhoneWarmup browseEnabled=false skips feed browsing while keeping putDown HOME-key guard', async (t) => {
  const day = localDay(Date.parse('2026-12-20T12:00:00+08:00'));
  let now = day + 12 * HOUR;
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  let browseCalls = 0, putDownCalls = 0;
  const warmup = new PhoneWarmup(
    store,
    { retire: async () => {}, forgetReleased: () => {} },
    {
      pacer,
      sessions: true,
      browseEnabled: false,
      random: () => 0.5,
      activeNow: () => now,
      browse: async () => { browseCalls++; },
      putDown: async () => { putDownCalls++; },
    },
  );
  t.after(async () => { await warmup.close(); store.close(); });

  const use = pacer.usage(REDMI, now);
  assert.ok(use && use.blocks.length > 0, 'phone keeps usage blocks');

  // Inside an active usage block: warmup must NEVER browse, and view reports enabled=false
  now = use.blocks[0][0] + 5 * MIN;
  warmup.tick();
  await settle(warmup);
  assert.equal(browseCalls, 0, 'CRAWLER_PHONE_WARMUP=0 must never run idle feed browsing');
  assert.equal(warmup.view(store.devices().find(d => d.id === REDMI)).enabled, false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM phone_warmup WHERE device_id=?').get(REDMI).n, 0);

  // Outside usage block (gap/sleep): putDown HOME-key guard MUST still fire!
  now = use.blocks[0][1] + 2 * MIN;
  warmup.tick();
  await settle(warmup);
  assert.equal(putDownCalls, 1, 'putDown HOME-key guard must still run when leaving usage blocks');
  assert.equal(browseCalls, 0);
  const putEv = store.db.prepare("SELECT 1 FROM events WHERE type='device.put_down' AND json_extract(payload,'$.device_id')=?").get(REDMI);
  assert.ok(putEv, 'device.put_down event recorded');
});

test('Q2: WebActivity browseMinutesPerDay=0 disables /browse while preserving web follow/post and phone follow/DM/post/inbox', async (t) => {
  let now = Date.parse('2026-12-20T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  store.register({ id: XHS_WEB, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  const calls = [];
  const fakeAdapter = (devId) => ({
    textInput: true,
    activity: async (route, body) => {
      calls.push([devId, route, body]);
      if (route === '/follow') return { followed: true };
      if (route === '/dm') return { sent: true };
      if (route === '/publish') return { published: true, post_id: 'note-1' };
      if (route === '/inbox') return { threads: [] };
      return {};
    },
  });
  const adapters = new Map([[XHS_WEB, fakeAdapter(XHS_WEB)], [REDMI, fakeAdapter(REDMI)]]);
  const wa = new WebActivity(store, adapters, {
    pacer,
    browseMinutesPerDay: 0,
    phoneActivity: new Set([REDMI]),
    random: () => 0.5,
    plan: {
      devices: {
        [XHS_WEB]: { active_hours: ['08:00', '23:00'], follow: { avg: 5, min: 2, max: 8 }, post: { avg_week: 2 } },
        [REDMI]: { active_hours: ['08:00', '23:00'], follow: { avg: 5, min: 2, max: 8 }, dm: { avg: 2, min: 1, max: 3 }, post: { avg_week: 2 } },
      },
    },
  });
  t.after(async () => { await wa.close(); store.close(); });

  // 1) Web idle for 5 min with no approved follow/post -> ZERO /browse calls!
  wa.tick();
  now += 5 * MIN;
  wa.tick();
  await settle(wa);
  assert.equal(calls.filter(([, r]) => r === '/browse').length, 0, 'browseMinutesPerDay=0 never runs /browse');
  assert.equal(wa.due(XHS_WEB, now), null);

  // 2) Web approved follow STILL executes cleanly!
  const wf = wa.propose('follow', XHS_WEB, { user_id: '5f08fcf0daf9528f45a9c078' });
  assert.equal(wf.state, 'approved');
  now += 65 * MIN;
  wa.tick();
  await settle(wa);
  assert.ok(calls.some(([d, r]) => d === XHS_WEB && r === '/follow'), 'web follow preserved when browseMinutesPerDay=0');
  assert.equal(calls.filter(([, r]) => r === '/browse').length, 0);

  // 3) Phone approved follow STILL executes cleanly inside a usage block!
  const use = pacer.usage(REDMI, now);
  now = use.blocks.find(([, end]) => end > now)?.[0] + 5 * MIN || (use.blocks[0][0] + 5 * MIN);
  const pf = wa.propose('follow', REDMI, { user_id: '623471000000000001000001' });
  assert.equal(pf.state, 'approved');
  assert.equal(wa.phoneWants(REDMI, now), true, 'phoneWants remains true for approved phone follow');
  wa.tick();
  await settle(wa);
  assert.ok(calls.some(([d, r]) => d === REDMI && (r === '/follow' || r === '/inbox')), 'phone social activity preserved');
});

test('Q3: Per-device web sleep windows (Douyin 02-07, XHS 02-06:30; Bili/YT 24/7) + Douyin search guard + phone staggered sleeps intact', (t) => {
  const profile = loadProfile('human_v1');
  const store = new Store(':memory:', { now: () => Date.parse('2026-12-20T03:30:00+08:00') });
  t.after(() => store.close());
  store.register({ id: XHS_WEB, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'search.posts' }, { platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'search.posts' }, { platform: 'douyin', operation: 'profile.posts' }] });
  store.register({ id: BILI_WEB, kind: 'web', capabilities: [{ platform: 'bili', operation: 'search.posts' }, { platform: 'bili', operation: 'profile.posts' }] });
  store.register({ id: 'web:youtube:default', kind: 'web', capabilities: [{ platform: 'youtube', operation: 'profile.posts' }] });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });

  const pacer = new Pacer(store, profile, { random: () => 0.5 });

  // Single-cookie XHS (02:00-06:30) and Douyin (02:00-07:00) sleep at 03:30 CST; Bili & YouTube remain 24/7
  const at0330 = Date.parse('2026-12-20T03:30:00+08:00');
  assert.deepEqual(profile.web.sleep[DY_WEB], ['02:00', '07:00']);
  assert.deepEqual(profile.web.sleep[XHS_WEB], ['02:00', '06:30']);
  assert.ok(pacer.sleepWindow(XHS_WEB, at0330), 'web:xhs:default sleeps at 03:30 CST');
  assert.equal(pacer.state(XHS_WEB, at0330).state, 'sleep');
  assert.ok(pacer.sleepWindow(DY_WEB, at0330), 'web:douyin:default sleeps at 03:30 CST');
  assert.equal(pacer.state(DY_WEB, at0330).state, 'sleep');
  assert.equal(pacer.sleepWindow(BILI_WEB, at0330), null, 'web:bili:default stays 24/7');
  assert.equal(pacer.sleepWindow('web:youtube:default', at0330), null, 'web:youtube:default stays 24/7');

  // Douyin nighttime search guard remains defense-in-depth for 02:00-06:59 CST even across jittered sleep edges
  const at0159 = Date.parse('2026-12-20T01:59:00+08:00');
  const at0200 = Date.parse('2026-12-20T02:00:00+08:00');
  const at0659 = Date.parse('2026-12-20T06:59:00+08:00');
  const at0700 = Date.parse('2026-12-20T07:00:00+08:00');
  assert.equal(pacer.excludes(DY_WEB, 'search.posts', at0159), false);
  assert.equal(pacer.excludes(DY_WEB, 'search.posts', at0200), true);
  assert.equal(pacer.excludes(DY_WEB, 'search.posts', at0330, { pinned: true }), true, 'night search guard applies even when pinned');
  assert.equal(pacer.excludes(DY_WEB, 'search.posts', at0659), true);
  assert.equal(pacer.excludes(DY_WEB, 'search.posts', at0700), false);
  assert.equal(pacer.excludes(BILI_WEB, 'search.posts', at0330), false, 'Bilibili has no night search exclusion');

  // Phones KEEP staggered 5h sleep windows intact (OPPO ~23:30-04:30, Redmi ~05:00-10:00)
  assert.deepEqual(profile.android.sleep[OPPO], ['23:30', '04:30']);
  assert.deepEqual(profile.android.sleep[REDMI], ['05:00', '10:00']);
  assert.equal(profile.android.sleep_after[REDMI], OPPO);
});

test('Q3: web:bili:default dedicated caps + RATE_LIMITED backs off cleanly instead of permanently faulting device', (t) => {
  let now = Date.parse('2026-12-20T12:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({
    id: BILI_WEB,
    kind: 'web',
    capabilities: [
      { platform: 'bili', operation: 'search.posts' },
      { platform: 'bili', operation: 'profile.get' },
      { platform: 'bili', operation: 'profile.posts' },
      { platform: 'bili', operation: 'post.metrics' },
    ],
  });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  // Dedicated web:bili:default caps
  const bs = pacer.settings(BILI_WEB);
  assert.equal(bs.daily_cap, 95);
  assert.deepEqual(bs.daily_cap_range, [75, 115]);
  assert.equal(bs.hourly_cap, 13);
  assert.deepEqual(bs.hourly_cap_range, [10, 16]);
  assert.equal(bs.rate.per_hour, 16);
  assert.deepEqual(bs.op_caps['search.posts'], { daily: 8, hourly: 2, gap_min: [8, 15] });
  assert.equal(pacer.kept(BILI_WEB, 'campaign'), 0);
  assert.equal(pacer.kept(BILI_WEB, 'normal'), 6);
  assert.equal(pacer.kept(BILI_WEB, 'background'), 21);

  // Simulate Bilibili -412 / -799 RATE_LIMITED (scope: 'platform') -> Store must NOT fault web:bili:default!
  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'bili-rl-1',
    platform: 'bili',
    operation: 'profile.posts',
    targets: [{ user_id: '123456' }],
  });
  const claim = store.claim({ deviceIds: [BILI_WEB] });
  assert.ok(claim);
  pacer.started(BILI_WEB, 'profile.posts', now);
  store.fail(claim, { code: 'RATE_LIMITED', scope: 'platform' });
  pacer.finished(BILI_WEB, 'RATE_LIMITED', now, 'profile.posts');

  const dev = store.devices().find(d => d.id === BILI_WEB);
  assert.equal(dev.health, 'ready', 'RATE_LIMITED must not mark web:bili:default unavailable');
  assert.deepEqual(dev.faults, {}, 'RATE_LIMITED must not permanently set devices.faults.bili');
  const unit = store.db.prepare('SELECT state FROM units WHERE id=?').get(claim.unit_id);
  assert.equal(unit.state, 'queued', 'unit remains queued for retry after backoff');

  // 1st backoff: 15-30m (random=0.5 -> 22.5m)
  const st1 = pacer.state(BILI_WEB, now);
  assert.equal(st1.state, 'break');
  assert.ok(st1.until - now >= 15 * MIN && st1.until - now <= 30 * MIN, `1st backoff ${(st1.until - now) / MIN}m in [15,30]m`);

  // Automatically recovers after 1st cooldown
  now = st1.until + 1000;
  assert.equal(pacer.state(BILI_WEB, now).state, 'ready');

  // 2nd RATE_LIMITED within 2h -> escalates to 60-120m (random=0.5 -> 90m)
  pacer.started(BILI_WEB, 'profile.posts', now);
  pacer.finished(BILI_WEB, 'RATE_LIMITED', now, 'profile.posts');
  const st2 = pacer.state(BILI_WEB, now);
  assert.equal(st2.state, 'break');
  assert.ok(st2.until - now >= 60 * MIN && st2.until - now <= 120 * MIN, `repeat backoff ${(st2.until - now) / MIN}m in [60,120]m`);

  const evs = store.db.prepare("SELECT payload FROM events WHERE type='device.rate_limit_backoff' ORDER BY seq").all().map(r => JSON.parse(r.payload));
  assert.equal(evs.length, 2);
  assert.equal(evs[0].repeat, false);
  assert.equal(evs[1].repeat, true);
});

test('Q4: DOUYIN_WORKER_PROTOCOL & DOUYIN_READ_FAILED are lone-failure tolerant and watcher WEB_SELF_FIX auto-recovers', async (t) => {
  let now = Date.parse('2026-12-20T11:00:00+08:00');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-dy-resilience-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });

  // 1 lone DOUYIN_WORKER_PROTOCOL keeps web:douyin:default ready & does not exclude the unit
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'dy-1', platform: 'douyin', operation: 'profile.posts', targets: [{ user_id: 'MS4wLjABAAAA1' }] });
  const c1 = store.claim({ deviceIds: [DY_WEB] });
  store.fail(c1, { code: 'DOUYIN_WORKER_PROTOCOL', scope: 'device' });
  assert.equal(store.devices().find(d => d.id === DY_WEB).health, 'ready');
  assert.equal(store.db.prepare('SELECT count(*) n FROM unit_device_exclusions WHERE device_id=?').get(DY_WEB).n, 0);

  // 2nd consecutive failure (DOUYIN_READ_FAILED) marks web:douyin:default unavailable
  now += 5000;
  const c2 = store.claim({ deviceIds: [DY_WEB] });
  assert.ok(c2);
  store.fail(c2, { code: 'DOUYIN_READ_FAILED', scope: 'device' });
  assert.equal(store.devices().find(d => d.id === DY_WEB).health, 'unavailable');

  // Watcher WEB_SELF_FIX auto-recovers both DOUYIN_WORKER_PROTOCOL and DOUYIN_READ_FAILED
  assert.ok(WEB_SELF_FIX.has('DOUYIN_WORKER_PROTOCOL'));
  assert.ok(WEB_SELF_FIX.has('DOUYIN_READ_FAILED'));
  const recoveredCalls = [];
  const w = new Watcher({
    runtime: dir,
    now: () => now,
    service: { url: 'http://127.0.0.1:18323', token: 'tok' },
    fetchImpl: async (url) => {
      recoveredCalls.push(url);
      store.recoverDevice(DY_WEB, { stopped: true });
      return { ok: true, status: 200, json: async () => ({ recovered: true, device: { health: 'ready' } }) };
    },
  });
  t.after(() => w.db.close());
  const d = w.db.prepare('SELECT * FROM devices WHERE id=?').get(DY_WEB);
  const plan = w.webFixPlan(d, now);
  assert.ok(plan && plan.code === 'DOUYIN_READ_FAILED');
  const ok = await w.selfFixWeb(d, plan, now);
  assert.equal(ok, true);
  assert.equal(recoveredCalls.length, 1);
  assert.equal(store.devices().find(x => x.id === DY_WEB).health, 'ready');
});

test('Brain: 5-device Qwen behavior_planner (incl. web:bili:default), 65/25/10 share telemetry, and English daily summary/checkup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-qwen-5dev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-20T23:35:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());

  for (const [id, kind, serial, plat] of [
    [REDMI, 'android', '7e9c701e', 'xiaohongshu'],
    [OPPO, 'android', 'c7dee0b3', 'xiaohongshu'],
    [XHS_WEB, 'web', null, 'xiaohongshu'],
    [DY_WEB, 'web', null, 'douyin'],
    [BILI_WEB, 'web', null, 'bili'],
  ]) {
    store.register({ id, kind, serial, capabilities: [{ platform: plat, operation: 'profile.posts' }] });
  }
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, rhythmPlanFile: path.join(dir, 'watcher', 'rhythm-plan.json') });

  // Seed attempts: 65 XHS (40+25), 25 Douyin, 10 Bilibili -> exact 65/25/10 share
  const addAttempts = (devId, plat, n) => {
    for (let i = 0; i < n; i++) {
      store.submit({ schema_version: 'crawler.request.v1', idempotency_key: `${devId}-${i}`, platform: plat, operation: 'profile.posts', targets: [{ user_id: `u${i}` }] });
      const c = store.claim({ deviceIds: [devId] });
      store.commit(c, { items: [{ key: 'k', value: { ok: true } }], done: true });
    }
  };
  addAttempts(XHS_WEB, 'xiaohongshu', 6);
  addAttempts(REDMI, 'xiaohongshu', 7);
  addAttempts(DY_WEB, 'douyin', 5);
  addAttempts(BILI_WEB, 'bili', 2);
  store.event(null, 'device.rate_limit_backoff', { device_id: BILI_WEB, code: 'RATE_LIMITED', until: now + 900000, repeat: false });

  // Verify 5 default PERSONAS include web:bili:default
  assert.deepEqual(Object.keys(bp.PERSONAS).sort(), [OPPO, REDMI, BILI_WEB, DY_WEB, XHS_WEB].sort());

  // 1 batched Qwen call plans ALL 5 devices and receives 65/25/10 fleet_share telemetry
  const pacingCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'pacing.json'), 'utf8'));
  const planFile = path.join(dir, 'watcher', 'rhythm-plan.json');
  let capturedPrompt = null, askCalls = 0;
  const planRes = await bp.planDailyRhythm({
    db: store.db,
    pacingCfg,
    outFile: planFile,
    now,
    ask: async (sys, usr) => {
      askCalls++;
      capturedPrompt = { sys, usr: JSON.parse(usr) };
      return JSON.stringify({
        [REDMI]: { daily_cap: 118, peak_hours: [12, 21], quiet_hours: [15], burst_style: 'medium_casual', gap_multiplier: 1.0, friction_prebrake: false, reason: 'Steady Redmi' },
        [OPPO]: { daily_cap: 114, peak_hours: [9, 19], quiet_hours: [14], burst_style: 'short_snappy', gap_multiplier: 0.96, friction_prebrake: false, reason: 'Anti-correlated OPPO' },
        [XHS_WEB]: { daily_cap: 158, peak_hours: [10, 16], quiet_hours: [4], burst_style: 'medium_casual', gap_multiplier: 1.02, friction_prebrake: false, reason: '24/7 XHS web' },
        [DY_WEB]: { daily_cap: 136, peak_hours: [11, 15, 20], quiet_hours: [3, 4], burst_style: 'medium_casual', gap_multiplier: 0.98, friction_prebrake: false, reason: '25% Douyin scale' },
        [BILI_WEB]: { daily_cap: 102, peak_hours: [11, 18], quiet_hours: [5], burst_style: 'short_snappy', gap_multiplier: 0.95, friction_prebrake: false, reason: '10% Bili scale' },
      });
    },
  });
  assert.equal(askCalls, 1, 'all 5 devices planned in 1 single batched Qwen call');
  assert.equal(planRes.planned.length, 5);
  assert.equal(capturedPrompt.usr.fleet_share.actual_24h.pct.xiaohongshu, 65);
  assert.equal(capturedPrompt.usr.fleet_share.actual_24h.pct.douyin, 25);
  assert.equal(capturedPrompt.usr.fleet_share.actual_24h.pct.bili, 10);
  assert.match(capturedPrompt.sys, /65% XHS \/ 25% Douyin \/ 10% Bilibili/);

  // Pacer reads Qwen caps for all 5 devices (including web:bili:default & web:douyin:default)
  pacer._rhythmCache = { at: 0, data: null };
  assert.equal(pacer.effectiveDailyCap(BILI_WEB, now).source, 'qwen');
  assert.equal(pacer.effectiveDailyCap(BILI_WEB, now).cap, 102);
  assert.equal(pacer.effectiveDailyCap(DY_WEB, now).source, 'qwen');
  assert.equal(pacer.effectiveDailyCap(DY_WEB, now).cap, 136);

  // Watcher daily summary writes daily-summary-latest.json + journal without standalone Feishu push by default;
  // WATCHER_DAILY_FEISHU=1 re-enables standalone English summary send.
  const sent = [];
  const w = new Watcher({
    runtime: dir,
    env: { CRAWLER_PHONE_WARMUP: '0', CRAWLER_WEB_BROWSE_MINUTES: '0' },
    now: () => now,
  });
  t.after(() => w.db.close());
  w.ask = async () => 'Fleet hit exact 65/25/10 target with warmup off and 1 Bilibili backoff.';
  w.feishu = async (text) => { sent.push(text); return true; };
  w.append('digests.jsonl', JSON.stringify({ agent: 'crawler', at: now - 1000, device: DY_WEB, self_fix: 'DOUYIN_WORKER_PROTOCOL', ok: true, action: 'recover_web' }) + '\n');

  await w.summaries(now);
  assert.equal(sent.length, 0, 'standalone daily summary Feishu push is disabled by default');
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'watcher', 'daily-summary-latest.json'), 'utf8'));
  assert.equal(snap.schema, 'crawler_daily_summary_v1');
  assert.equal(snap.platform_share.actual_24h_pct.xiaohongshu, 65);
  assert.equal(snap.platform_share.actual_24h_pct.douyin, 25);
  assert.equal(snap.platform_share.actual_24h_pct.bili, 10);
  assert.equal(snap.auto_fixes_24h.web, 1);
  assert.equal(snap.auto_fixes_24h.rate_limit_backoffs, 1);
  // Opt-in WATCHER_DAILY_FEISHU=1 still formats full English summary
  w.settings.WATCHER_DAILY_FEISHU = '1';
  w.state.summaries = {};
  await w.summaries(now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Platform share \(24h \/ 7d vs 65\/25\/10 target\): XHS 65% \/ 65%, Douyin 25% \/ 25%, Bilibili 10% \/ 10%/);
  assert.match(sent[0], /Warmup: OFF/);
  assert.match(sent[0], /web:douyin:default:DOUYIN_WORKER_PROTOCOL\(ok\)/);
  assert.match(sent[0], /web:bili:default:RATE_LIMITED/);

  // Checkup gather() exposes fleet_share and web_recoveries_24h
  const facts = gather(w.db, { now, from: now - 3 * HOUR, units: [] });
  assert.equal(facts.fleet_share.actual_24h.pct.bili, 10);
  assert.equal(facts.web_recoveries_24h.rate_limit_backoffs, 1);
});

test('Q6: previousWebFailure and restoreLoneWebFailure ignore stale pre-recovery attempts after device.recovered', (t) => {
  let now = Date.parse('2026-12-16T03:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: XHS_WEB, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });

  // Two pre-recovery failures take web:xhs:default unavailable
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'pre-1', platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'n1' }] });
  const c1 = store.claim({ deviceIds: [XHS_WEB] });
  store.fail(c1, { code: 'CRAWLER_TIMEOUT', scope: 'device' });
  now += 5000;
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'pre-2', platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'n2' }] });
  const c2 = store.claim({ deviceIds: [XHS_WEB] });
  store.fail(c2, { code: 'CRAWLER_ACCESS_UNAVAILABLE', scope: 'device' });
  assert.equal(store.devices().find(d => d.id === XHS_WEB).health, 'unavailable');

  // Operator recovers web:xhs:default -> emits device.recovered at now
  now += 60000;
  store.recoverDevice(XHS_WEB, { stopped: true });
  assert.equal(store.devices().find(d => d.id === XHS_WEB).health, 'ready');

  // First post-recovery failure MUST be treated as a lone failure (ignoring stale pre-recovery attempts!)
  now += 10000;
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'post-1', platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'n3' }] });
  const c3 = store.claim({ deviceIds: [XHS_WEB] });
  store.fail(c3, { code: 'CRAWLER_ACCESS_UNAVAILABLE', scope: 'device' });
  assert.equal(store.devices().find(d => d.id === XHS_WEB).health, 'ready', '1st post-recovery lone failure must keep web ready');

  // Verify restoreLoneWebFailure honors operator recovery boundary (1 post-recovery failure -> restored),
  // while lone:true auto-restore still counts c3 so an immediate 2nd post-recovery failure marks unavailable!
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(XHS_WEB);
  assert.deepEqual(store.restoreLoneWebFailure(), [XHS_WEB]);
  assert.equal(store.devices().find(d => d.id === XHS_WEB).health, 'ready');

  // 2nd consecutive post-recovery failure (c3 + c4 with no operator recovery between) STILL marks unavailable
  now += 10000;
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'post-2', platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'n4' }] });
  const c4 = store.claim({ deviceIds: [XHS_WEB] });
  store.fail(c4, { code: 'CRAWLER_TIMEOUT', scope: 'device' });
  assert.equal(store.devices().find(d => d.id === XHS_WEB).health, 'unavailable', '2 consecutive post-recovery failures still mark unavailable');
});
