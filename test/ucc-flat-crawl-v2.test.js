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
const { evaluateAndroidNodes } = require('../service/post_control_probe');
const { isAuthCode, authStateOf, ACCOUNT_RESTRICTED_TEXT } = require('../service/auth_risk');
const { manifest } = require('../service/outage_codes');
const { Watcher, explainAlert } = require('../tools/watcher/watcher');
const { gather } = require('../tools/watcher/checkup');
const { TIMERS, JOBS } = require('../tools/watcher/checkup_units');
const { meaningOf } = require('../tools/watcher/facts');
const bp = require('../tools/watcher/behavior_planner');
const { PLAYBOOKS, PlaybookExecutor, FIRST_CHECK, LAST_CHECK } = require('../tools/brain/playbooks');
const { assertSafeModalDismiss, assertServiceCall } = require('../tools/brain/red_lines');
const { openEpisodes } = require('../tools/brain/episodes');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ROOT = path.resolve(__dirname, '..');
const REDMI = 'android:7e9c701e';
const OPPO = 'android:c7dee0b3';
const WEB_XHS = 'web:xhs:default';
const WEB_DY = 'web:douyin:default';
const WEB_BILI = 'web:bili:default';
const TOKEN = 'ucc-flat-crawl-v2-test-token-0123456789';

function mkTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-v2-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Req 1: pure crawl fleet excised posting/personas/social artifacts and keeps safe GET /v1/activities', async (t) => {
  for (const rel of [
    'deploy/systemd/crawler-posts-tick.timer',
    'deploy/systemd/crawler-posts-tick.service',
    'tools/posts',
    'config/personas',
    'adapters/xhs-phone/social.js',
    'service/activity_reroute.js',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }
  assert.equal('crawler-posts-tick.timer' in TIMERS, false);
  assert.equal('crawler-posts-tick.service' in JOBS, false);
  assert.equal(Object.hasOwn(PLAYBOOKS, 'fleet.reroute_or_park_activities'), false);

  const actCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/activity.json'), 'utf8'));
  assert.equal(actCfg.enabled, false);
  assert.equal(actCfg.mode, 'pure_crawl');
  assert.deepEqual(actCfg.devices, {});

  // Persona names & posting copy stripped from behavior_planner
  const bpSrc = fs.readFileSync(path.join(ROOT, 'tools/watcher/behavior_planner.js'), 'utf8');
  assert.doesNotMatch(bpSrc, /阿杰|小满|林夏|follow\/DM\/post/);

  const store = new Store(':memory:');
  t.after(() => store.close());
  const server = createServer({ store, token: TOKEN, idleSweepMs: 0 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const getAct = await fetch(`${base}/v1/activities`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(getAct.status, 200);
  const getBody = await getAct.json();
  assert.deepEqual(getBody.activities, []);
  assert.equal(getBody.disabled, true);

  const postAct = await fetch(`${base}/v1/activities`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'follow', device_id: REDMI, payload: { user_id: 'u1' } }),
  });
  assert.equal(postAct.status, 410);
});

test('Req 2: XHS_ACCOUNT_RESTRICTED classification, contract parity, accurate wording, and 45m Feishu dedupe cooldown', async (t) => {
  // Byte-for-byte outage codes contract parity
  const contractJson = fs.readFileSync(path.join(ROOT, 'contracts/device-outage-codes.v1.json'), 'utf8');
  assert.equal(contractJson, manifest());

  assert.equal(isAuthCode('XHS_ACCOUNT_RESTRICTED'), true);
  assert.equal(authStateOf('XHS_ACCOUNT_RESTRICTED'), 'restricted');
  for (const text of ['安全限制', 'Account abnormal', '切换账号', 'Security restrictions']) {
    assert.equal(ACCOUNT_RESTRICTED_TEXT.test(text), true, `ACCOUNT_RESTRICTED_TEXT matches ${text}`);
  }

  // Accurate wording (risk restriction, NOT re-login needed)
  assert.match(meaningOf('XHS_ACCOUNT_RESTRICTED', REDMI), /risk restriction|461|300011/i);
  assert.match(explainAlert('DEVICE_FAULT:XHS_ACCOUNT_RESTRICTED'), /risk restriction/i);
  assert.match(explainAlert('DEVICE_FAULT:XHS_ACCOUNT_RESTRICTED'), /NOT logged out/i);
  assert.match(explainAlert('ACCOUNT_AUTH:restricted'), /risk restriction/i);

  const dir = mkTempDir(t);
  let now = Date.parse('2026-12-26T14:00:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);

  const facts = gather(store.db, { now, from: now - 3 * HOUR, units: [] });
  const faultFinding = facts.findings.find((f) => f.key === `fault:${REDMI}:xiaohongshu`);
  assert.ok(faultFinding);
  assert.match(faultFinding.what, /account risk restriction XHS_ACCOUNT_RESTRICTED/i);
  assert.match(faultFinding.what, /NOT logged out/i);

  // 45-minute per-(device_id, code) Feishu alert dedupe cooldown across fault -> clear -> fault
  const sent = [];
  const w = new Watcher({ runtime: dir, env: { FEISHU_QUIET_HOURS: 'off' }, now: () => now });
  t.after(() => w.db.close());
  w.feishu = async (text) => { sent.push(text); w.lastFeishuResult = { sent: true, held: false }; return true; };

  await w.alerts(now);
  assert.equal(sent.length, 1, 'initial XHS_ACCOUNT_RESTRICTED alert fires');

  // Clear fault and re-trigger 10 minutes later -> MUST be deduped by 45m cooldown
  now += 5 * MIN;
  store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(REDMI);
  await w.alerts(now);
  now += 5 * MIN;
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  await w.alerts(now);
  assert.equal(sent.length, 1, 'rapid fault/recover/fault within 45m is deduped');

  // Clear and re-trigger 46 minutes after initial alert -> allowed again
  now += 40 * MIN;
  store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(REDMI);
  await w.alerts(now);
  now += 2 * MIN;
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  await w.alerts(now);
  assert.equal(sent.length, 2, 're-alert allowed after 45m cooldown expires');
});

test('Req 3: independent safe ceilings, reclaimed Douyin reserve, no OVER_TARGET throttle, and 3-class safety brake', (t) => {
  const prof = loadProfile('human_v1');
  assert.deepEqual(prof.web.devices[WEB_XHS].daily_cap_range, [145, 175]);
  assert.deepEqual(prof.android.devices[OPPO].daily_cap_range, [105, 130]);
  assert.deepEqual(prof.android.devices[REDMI].daily_cap_range, [105, 130]);
  assert.deepEqual(prof.web.devices[WEB_DY].daily_cap_range, [125, 145]);
  assert.deepEqual(prof.web.devices[WEB_BILI].daily_cap_range, [95, 115]);
  assert.equal(prof.web.devices[WEB_DY].reserve.normal.daily, 5);
  assert.equal(prof.web.devices[WEB_DY].reserve.campaign.daily, 6);
  assert.deepEqual(prof.android.sleep[OPPO], ['23:30', '04:30']);
  assert.deepEqual(prof.web.sleep[WEB_XHS], ['02:00', '06:30']);
  assert.deepEqual(prof.android.sleep[REDMI], ['05:00', '10:00']);

  // No relative-share OVER_TARGET throttling in behavior_planner when XHS pauses
  const share = {
    actual_24h: { core_total: 200, counts: { xiaohongshu: 20, douyin: 110, bili: 70 }, pct: { xiaohongshu: 10, douyin: 55, bili: 35 } },
    actual_7d: { core_total: 1000, counts: { xiaohongshu: 300, douyin: 400, bili: 300 }, pct: { xiaohongshu: 30, douyin: 40, bili: 30 } },
  };
  const dyStatus = bp.computeShareStatus('douyin', share);
  assert.notEqual(dyStatus.status, 'OVER_TARGET');
  const dyPlan = bp.parseBehaviorAnswer(
    JSON.stringify({ daily_cap: 145, peak_hours: [10, 14, 20], quiet_hours: [3, 4], burst_style: 'short_snappy', gap_multiplier: 0.95, friction_prebrake: false, reason: 'healthy independent ceiling' }),
    { daily_min: 125, daily_max: 145 },
    { shareStatus: dyStatus }
  );
  assert.equal(dyPlan.daily_cap, 145, 'healthy Douyin lane is NOT throttled when XHS pauses');
  assert.equal(dyPlan.burst_style, 'short_snappy');

  // 3-Class Safety Brake tests
  let now = Date.parse('2026-12-26T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: WEB_DY, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'search.posts' }, { platform: 'douyin', operation: 'profile.posts' }] });
  const pacer = new Pacer(store, prof, { now: () => now, random: () => 0.5 });

  // Class A: 0h brake, 2-5m cooldown, NEVER enters 48h recovery_tier
  for (const code of ['UI_BLOCKED_BY_OVERLAY', 'OBSERVER_DETACHED', 'APP_MAIN_PROCESS_MISMATCH', 'APP_NOT_READY', 'CAPTURE_TIMEOUT']) {
    pacer.started(REDMI, 'profile.posts', now);
    pacer.finished(REDMI, code, now, 'profile.posts');
    const v = pacer.view(REDMI, now);
    assert.notEqual(v.state, 'brake', `Class A ${code} must NOT trigger safety brake`);
    assert.equal(v.tier, 'steady', `Class A ${code} must NEVER enter recovery_tier`);
    assert.equal(v.last_brake_at, null, `Class A ${code} must not record last_brake_at`);
    const row = pacer.row(REDMI, now);
    assert.ok(row.cooldown_until >= now + 2 * MIN && row.cooldown_until <= now + 5 * MIN, `Class A ${code} uses 2-5m safety cooldown`);
    now += 6 * MIN;
  }

  // Class B: Douyin search.posts VERIFICATION_REQUIRED -> 30-90m op-specific cooldown, profile.posts stays open
  pacer.started(WEB_DY, 'search.posts', now);
  pacer.finished(WEB_DY, 'VERIFICATION_REQUIRED', now, 'search.posts');
  const dyView = pacer.view(WEB_DY, now);
  assert.notEqual(dyView.state, 'brake', 'Douyin search.posts verification must NOT whole-device brake');
  assert.equal(pacer.excludes(WEB_DY, 'search.posts', now), true, 'Douyin search.posts is on op cooldown');
  assert.equal(pacer.excludes(WEB_DY, 'profile.posts', now), false, 'Douyin profile.posts stays active');
  const nextSearchAt = pacer.opNext(WEB_DY)['search.posts'];
  assert.ok(nextSearchAt >= now + 30 * MIN && nextSearchAt <= now + 90 * MIN);

  // Class B: XHS_NOTE_IDS_ALTERED -> 2-4h first rest (NO 48h recovery_tier), 6-10h repeat <12h (enters recovery_tier)
  const tAlt1 = now;
  pacer.started(OPPO, 'profile.posts', tAlt1);
  pacer.finished(OPPO, 'XHS_NOTE_IDS_ALTERED', tAlt1, 'profile.posts');
  const vAlt1 = pacer.view(OPPO, tAlt1);
  assert.equal(vAlt1.state, 'brake');
  assert.ok(vAlt1.brake_until >= tAlt1 + 2 * HOUR && vAlt1.brake_until <= tAlt1 + 4 * HOUR, 'first XHS_NOTE_IDS_ALTERED rests 2-4h');
  assert.equal(vAlt1.tier, 'steady', 'first XHS_NOTE_IDS_ALTERED must NOT halve cap via 48h recovery_tier');

  const tAlt2 = vAlt1.brake_until + MIN;
  now = tAlt2;
  pacer.started(OPPO, 'profile.posts', tAlt2);
  pacer.finished(OPPO, 'XHS_NOTE_IDS_ALTERED', tAlt2, 'profile.posts');
  const vAlt2 = pacer.view(OPPO, tAlt2);
  assert.equal(vAlt2.state, 'brake');
  assert.ok(vAlt2.brake_until >= tAlt2 + 6 * HOUR && vAlt2.brake_until <= tAlt2 + 10 * HOUR, 'repeat XHS_NOTE_IDS_ALTERED <12h rests 6-10h');
  assert.equal(vAlt2.tier, 'recovery', 'repeat XHS_NOTE_IDS_ALTERED enters recovery_tier');

  // Class C: XHS_ACCOUNT_RESTRICTED -> 8-12h clean rest, 18-24h repeat; clearBrake() PRESERVES last_brake_at!
  const tC1 = now;
  pacer.started(REDMI, 'profile.posts', tC1);
  pacer.finished(REDMI, 'XHS_ACCOUNT_RESTRICTED', tC1, 'profile.posts');
  const vC1 = pacer.view(REDMI, tC1);
  assert.equal(vC1.state, 'brake');
  assert.ok(vC1.brake_until >= tC1 + 8 * HOUR && vC1.brake_until <= tC1 + 12 * HOUR, 'Class C 1st brake is 8-12h');
  assert.equal(vC1.last_brake_at, tC1);

  const cleared = pacer.clearBrake(REDMI, { by: 'operator', reason: 'manual_unbrake', now: tC1 + HOUR });
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.preserved_last_brake_at, tC1);
  assert.equal(cleared.pacing.last_brake_at, tC1, 'clearBrake MUST preserve last_brake_at');

  // Repeat Class C within 24h after manual_unbrake still sees preserved last_brake_at -> 18-24h repeat!
  const tC2 = tC1 + 2 * HOUR;
  now = tC2;
  pacer.started(REDMI, 'profile.posts', tC2);
  pacer.finished(REDMI, 'XHS_ACCOUNT_RESTRICTED', tC2, 'profile.posts');
  const vC2 = pacer.view(REDMI, tC2);
  assert.ok(vC2.brake_until >= tC2 + 18 * HOUR && vC2.brake_until <= tC2 + 24 * HOUR, 'repeat Class C after manual unbrake still gets 18-24h');
});

test('Req 4: Campaign Express Preemption bypasses break_until + gets +4/h burst, refuses Class C faults, and post.detail falls back across web/android', (t) => {
  let now = Date.parse('2026-12-26T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: WEB_XHS, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }, { platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }, { platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const prof = loadProfile('human_v1');
  delete prof.android.usage;
  delete prof.android.sleep;
  delete prof.web.sleep;
  const pacer = new Pacer(store, prof, { now: () => now, random: () => 0.5 });

  // Put WEB_XHS into break_until for 10 min
  pacer.row(WEB_XHS, now);
  store.db.prepare('UPDATE device_pacing SET break_until=?,next_at=? WHERE device_id=?').run(now + 10 * MIN, now + 10 * MIN + 15000, WEB_XHS);
  assert.equal(pacer.ready(WEB_XHS, now, { priority: 'normal' }), false);
  assert.equal(pacer.ready(WEB_XHS, now, { priority: 'background' }), false);
  assert.equal(pacer.ready(WEB_XHS, now, { priority: 'campaign' }), true, 'campaign bypasses break_until');

  // Active Class C hard auth/restriction fault MUST refuse even campaign
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), WEB_XHS);
  assert.equal(pacer.ready(WEB_XHS, now, { priority: 'campaign' }), false, 'campaign refuses Class C faulted device');
  store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(WEB_XHS);

  // +4/h hourly burst headroom for campaign when normal hourly cap is full
  const hCap = pacer.effectiveHourlyCap(WEB_XHS, now);
  const times = Array.from({ length: hCap }, (_, i) => now - (i + 1) * 1000);
  store.db.prepare('UPDATE device_pacing SET break_until=0,next_at=0,hour_times=?,rate_times=? WHERE device_id=?')
    .run(JSON.stringify(times), JSON.stringify(times), WEB_XHS);
  assert.equal(pacer.state(WEB_XHS, now, { priority: 'normal' }).state, 'hourly_cap');
  assert.equal(pacer.state(WEB_XHS, now, { priority: 'campaign' }).state, 'ready', 'campaign gets +4/h hourly burst headroom');
  assert.equal(pacer.hourly(WEB_XHS, now, { priority: 'campaign' }).remaining, 4);

  // Tokenless post.detail fallback across ['web', 'android']
  const req = store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'detail-fallback-1',
    platform: 'xiaohongshu',
    operation: 'post.detail',
    targets: [{ post_id: 'a'.repeat(24) }],
    routing: { kinds: ['web'] },
  });
  const c1 = store.claim({ deviceIds: [WEB_XHS, REDMI] });
  assert.equal(c1.device_id, WEB_XHS, 'requested primary kind web tried first');
  store.fail(c1, { code: 'CRAWLER_ACCESS_UNAVAILABLE', scope: 'device' });
  assert.equal(store.devices().find((d) => d.id === WEB_XHS).health, 'ready', 'tokenless post.detail miss does not mark web unavailable');
  const c2 = store.claim({ deviceIds: [WEB_XHS, REDMI] });
  assert.equal(c2.device_id, REDMI, 'tokenless post.detail falls back cleanly to android');
  assert.equal(c2.request_id, req.id);
});

test('Req 5: post_control_probe rejects degenerate <3 label dumps + 4 bounded Qwen4 self-heal tools with red lines & circuit breaker', async (t) => {
  // 1. Degenerate dump rejection
  const degen = evaluateAndroidNodes([{ package: 'com.xingin.xhs', text: '关注' }]);
  assert.equal(degen.xhsForeground, true);
  assert.equal(degen.screenClear, false, 'degenerate 1-label dump ["关注"] MUST be screenClear: false');
  assert.equal(degen.degenerateDump, true);

  const realFeed = evaluateAndroidNodes([
    { package: 'com.xingin.xhs', text: '发现' },
    { package: 'com.xingin.xhs', text: '购物' },
    { package: 'com.xingin.xhs', text: '上海美食推荐' },
  ]);
  assert.equal(realFeed.xhsForeground, true);
  assert.equal(realFeed.screenClear, true);
  assert.equal(realFeed.degenerateDump, false);

  // 2. Red-line hard locks for modal dismissal & canary recover
  assert.throws(() => assertSafeModalDismiss([{ text: 'Free upgrade' }], 'Free upgrade'), { code: 'RED_LINE_INSTALL_OR_UNSAFE_TAP' });
  assert.throws(() => assertSafeModalDismiss([{ text: '立即升级' }], '立即升级'), { code: 'RED_LINE_INSTALL_OR_UNSAFE_TAP' });
  assert.throws(() => assertSafeModalDismiss([{ text: '安全验证' }, { text: 'Later' }], 'Later'), { code: 'RED_LINE_AUTH_SCREEN' });
  assert.doesNotThrow(() => assertSafeModalDismiss([{ text: 'Free upgrade available' }, { text: 'Later' }], 'Later'));
  assert.throws(() => assertServiceCall('/v1/devices/android:7e9c701e/recover', { clear_faults: true, unquarantine: true, by: 'rule', reason: 'blind' }), { code: 'RED_LINE_SERVICE_CALL' });
  assert.doesNotThrow(() => assertServiceCall('/v1/devices/android:7e9c701e/recover', { platform: 'xiaohongshu', clear_faults: true, unquarantine: true, canary_verified: true, by: 'brain-canary', reason: 'canary_probe_passed' }));

  // 3. Execute all 4 new bounded tools through PlaybookExecutor (red lines + 2-strike breaker + T+2m/T+15m verify)
  const dir = mkTempDir(t);
  let now = Date.parse('2026-12-26T15:00:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const brain = openEpisodes({ runtime: dir, now: () => now });
  t.after(() => brain.close());

  const adbCalls = [];
  const apiCalls = [];
  let canaryBehavior = { ok: false, code: 'XHS_ACCOUNT_RESTRICTED', http_status: 461 };
  let guardRests = [];

  const exec = new PlaybookExecutor({
    runtime: dir,
    env: {},
    db: store.db,
    now: () => now,
    sleep: async () => {},
    brain: () => brain,
    guard: {
      restAtLeast: async (id, min, reasons) => { guardRests.push({ id, min, reasons }); return { ok: true, until: now + min * MIN, changed: true }; },
    },
    adb: async (args) => { adbCalls.push(args); return ''; },
    api: async (route, body) => {
      apiCalls.push({ route, body });
      if (route === '/v1/device-leases') return { ok: true, body: { lease: { device_id: body.device_id, token: 't1', generation: 1 } } };
      if (route === '/v1/device-leases/release' || route === '/v1/device-leases/heartbeat') return { ok: true, body: {} };
      if (/\/recover$/.test(route) && body.canary_verified) {
        store.clearPlatformFault(REDMI, { platform: body.platform, setReady: true, clearQuarantine: true, reason: body.reason, confirmation: 'operator', by: body.by });
        return { ok: true, body: { recovered: true } };
      }
      return { ok: true, body: {} };
    },
    screen: () => ({ ui: async () => [{ text: 'Update available', package: 'com.xingin.xhs' }, { text: 'Later', package: 'com.xingin.xhs' }] }),
    inspect: async () => ({ status: 'ok', screen_class: 'popup', subject: 'harmless_popup', confidence: 0.95 }),
    dismiss: async ({ triage }) => ({ dismissed: true, tapped_label: triage.dismiss_label, action: 'tap_node' }),
    canaryProbe: async () => canaryBehavior,
  });

  // Tool 1: phone.clear_modal_and_home
  const rModal = await exec.execute('phone.clear_modal_and_home', { device_id: REDMI }, { code: 'UI_BLOCKED_BY_OVERLAY', by: 'qwen4' });
  assert.equal(rModal.ok, true);
  assert.equal(rModal.tapped_label, 'Later');
  assert.equal(rModal.returned_home, true);
  assert.ok(adbCalls.some((a) => a.join(' ').includes('KEYCODE_HOME')));

  // Tool 2: phone.canary_probe_and_restore (refuses during active brake; extends rest on 461; restores on 200)
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });
  pacer.started(REDMI, 'profile.posts', now);
  pacer.finished(REDMI, 'XHS_ACCOUNT_RESTRICTED', now, 'profile.posts');

  const rRefused = await exec.execute('phone.canary_probe_and_restore', { device_id: REDMI }, { code: 'XHS_ACCOUNT_RESTRICTED', by: 'qwen4' });
  assert.equal(rRefused.ok, false);
  assert.equal(rRefused.code, 'CLASS_C_REST_ACTIVE');

  // Advance past brake -> canary hits 461 -> extends rest cleanly AND returns ok:false so episodes.db NEVER marks healed!
  now += 13 * HOUR;
  const rExtend = await exec.execute('phone.canary_probe_and_restore', { device_id: REDMI }, { code: 'XHS_ACCOUNT_RESTRICTED', by: 'qwen4' });
  assert.equal(rExtend.ok, false);
  assert.equal(rExtend.restored, false);
  assert.equal(rExtend.extended_rest, true);
  assert.equal(rExtend.alert_suppressed, true);
  assert.equal(guardRests.length, 1);
  const epRow = brain.db.prepare('SELECT verify_status FROM episodes WHERE id=?').get(rExtend.episode_id);
  assert.equal(epRow.verify_status, 'still_failing', '461 canary must NEVER record episode as healed');

  // Canary passes -> restores device via canary_verified:true
  canaryBehavior = { ok: true, api_ok: true, http_status: 200 };
  now += 5 * MIN;
  const rRestore = await exec.execute('phone.canary_probe_and_restore', { device_id: REDMI }, { code: 'XHS_ACCOUNT_RESTRICTED', by: 'qwen4' });
  assert.equal(rRestore.ok, true);
  assert.equal(rRestore.restored, true);
  assert.deepEqual(store.devices().find((d) => d.id === REDMI).faults, {});

  // Tool 3: fleet.rebalance_lane_overflow lifts stale backpressure & writes overflow.json when peer has headroom
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  const bpFile = path.join(dir, 'brain', 'backpressure.json');
  fs.mkdirSync(path.dirname(bpFile), { recursive: true });
  fs.writeFileSync(bpFile, JSON.stringify({ version: 1, updated_at: now, platforms: { xiaohongshu: { scope: 'android_only', reason: 'ALL_XHS_PHONES_BRAKED', since: now - MIN, expires_at: now + 20 * MIN } } }));
  const rRebal = await exec.execute('fleet.rebalance_lane_overflow', { from_device_id: REDMI, platform: 'xiaohongshu' }, { code: 'XHS_ACCOUNT_RESTRICTED', by: 'qwen4' });
  assert.equal(rRebal.ok, true);
  assert.deepEqual(rRebal.peer_lanes, [OPPO]);
  assert.equal(rRebal.backpressure_cleared, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(bpFile, 'utf8')).platforms, {});

  // Tool 4: queue.quarantine_poison_target stops 16s re-dispatch loop after >=2 consecutive platform-signal failures
  const poisonUid = '6af477e50000000012345678';
  const req1 = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'poison-1', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: poisonUid }] });
  const a1 = store.claim({ deviceIds: [OPPO] });
  store.fail(a1, { code: 'XHS_NOTE_IDS_ALTERED', scope: 'platform' });
  // Only 1 failure -> must refuse quarantine
  const qTooEarly = await exec.execute('queue.quarantine_poison_target', { platform: 'xiaohongshu', target: poisonUid, reason: 'XHS_NOTE_IDS_ALTERED' }, { code: 'XHS_NOTE_IDS_ALTERED', by: 'qwen4' });
  assert.equal(qTooEarly.ok, false);
  assert.equal(qTooEarly.code, 'INSUFFICIENT_CONSECUTIVE_FAILURES');

  // 2nd consecutive platform-signal failure -> quarantines for 6h and blocks subsequent claim!
  const req2 = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'poison-2', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: poisonUid }] });
  const a2 = store.claim({ deviceIds: [OPPO] });
  store.fail(a2, { code: 'XHS_NOTE_IDS_ALTERED', scope: 'platform' });

  const qOk = await exec.execute('queue.quarantine_poison_target', { platform: 'xiaohongshu', target: poisonUid, reason: 'XHS_NOTE_IDS_ALTERED' }, { code: 'XHS_NOTE_IDS_ALTERED', by: 'qwen4' });
  assert.equal(qOk.ok, true);
  assert.equal(qOk.quarantine_hours, 6);
  assert.equal(qOk.consecutive_failures, 2);

  // Subsequent request for exact same poison target is immediately failed as TARGET_QUARANTINED (zero re-dispatch loop!)
  const req3 = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'poison-3', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: poisonUid }] });
  const c3 = store.claim({ deviceIds: [OPPO] });
  assert.equal(c3, null);
  assert.equal(store.request(req3.id).units[0].error.code, 'TARGET_QUARANTINED');

  // Verify T+2m and T+15m playbook verification lifecycle runs cleanly
  now += FIRST_CHECK + 1000;
  await exec.verifyDue(now);
  now += LAST_CHECK + 1000;
  const done = await exec.verifyDue(now);
  assert.ok(done.length > 0, 'T+15m verification settled episodes');
});


test('Adversarial QA Fixes 1-6: canary endpoint + Tier-0 trigger, campaign cooldown/gap safety, Douyin store.fail op-cooldown, feed-card guard, active overflow, scoped poison, directional post.detail, anti-correlated rotation', async (t) => {
  const { LocalWorker } = require('../service/worker');
  const { createServer } = require('../service/server');
  const { isAccountRestrictedLabel } = require('../service/auth_risk');
  const { ANDROID_AUTO_CLEAR_FAULTS } = require('../service/post_control_probe');
  const { createHealer } = require('../tools/watcher/self_heal');
  const { runTier0 } = require('../tools/brain/qwen_brain');
  const { openEpisodes } = require('../tools/brain/episodes');
  const { PlaybookExecutor } = require('../tools/brain/playbooks');
  const { assertServiceCall } = require('../tools/brain/red_lines');
  const http = require('node:http');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-v2-qa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-12-26T14:00:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());

  // Fix 6d: attempts_finished index exists
  const idx = store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='attempts_finished'").get();
  assert.equal(idx?.name, 'attempts_finished');

  // Fix 4b: feed card guard on ACCOUNT_RESTRICTED_TEXT
  assert.equal(isAccountRestrictedLabel('账号存在安全限制，请切换账号'), true);
  assert.equal(isAccountRestrictedLabel('笔记, 小红书安全限制怎么办 来自 博主A'), false, 'feed card title must never trigger Class C restriction');
  assert.equal(isAccountRestrictedLabel('安全限制 ' + 'x'.repeat(130)), false, '>120 char text must never trigger Class C restriction');

  // Fix 5: LOGIN_REQUIRED removed from Android passive auto-clear
  assert.equal(ANDROID_AUTO_CLEAR_FAULTS.has('LOGIN_REQUIRED'), false);
  assert.equal(ANDROID_AUTO_CLEAR_FAULTS.has('XHS_ACCOUNT_RESTRICTED'), false);

  // Register multi-platform fleet
  store.register({
    id: REDMI,
    kind: 'android',
    serial: '7e9c701e',
    capabilities: [
      { platform: 'xiaohongshu', operation: 'profile.posts' },
      { platform: 'xiaohongshu', operation: 'profile.get' },
      { platform: 'xiaohongshu', operation: 'post.detail' },
      { platform: 'douyin', operation: 'profile.posts' },
    ],
  });
  store.register({
    id: OPPO,
    kind: 'android',
    serial: 'c7dee0b3',
    capabilities: [
      { platform: 'xiaohongshu', operation: 'profile.posts' },
      { platform: 'xiaohongshu', operation: 'post.detail' },
    ],
  });
  store.register({
    id: WEB_XHS,
    kind: 'web',
    capabilities: [
      { platform: 'xiaohongshu', operation: 'profile.posts' },
      { platform: 'xiaohongshu', operation: 'post.detail' },
      { platform: 'xiaohongshu', operation: 'link.resolve' },
    ],
  });
  store.register({
    id: WEB_DY,
    kind: 'web',
    capabilities: [
      { platform: 'douyin', operation: 'search.posts' },
      { platform: 'douyin', operation: 'profile.posts' },
      { platform: 'douyin', operation: 'post.detail' },
    ],
  });
  store.register({
    id: WEB_BILI,
    kind: 'web',
    capabilities: [{ platform: 'bili', operation: 'profile.posts' }],
  });

  // Fix 6e: Real anti-correlated intra-day cool-off blocks between Redmi & OPPO
  const fullProf = loadProfile('human_v1');
  const rotPacer = new Pacer(store, fullProf, { now: () => now, random: () => 0.5 });
  const oppoUse = rotPacer.usage(OPPO, now);
  const redmiUse = rotPacer.usage(REDMI, now);
  assert.ok(oppoUse?.blocks?.length > 0 && redmiUse?.blocks?.length > 0);
  assert.equal(redmiUse.anti_correlated_with, OPPO);
  // Every Redmi block falls inside an OPPO cool-off gap (zero overlap with OPPO active blocks during shared wake span)
  for (const [rf, rt] of redmiUse.blocks) {
    for (const [of_, ot] of oppoUse.blocks) {
      const overlap = Math.min(rt, ot) - Math.max(rf, of_);
      assert.ok(overlap <= 0, `Redmi [${rf},${rt}] should not overlap OPPO [${of_},${ot}]`);
    }
  }

  // Test pacer without sleep/usage blocks for deterministic scheduling checks
  const prof = loadProfile('human_v1');
  delete prof.android.usage;
  delete prof.android.sleep;
  delete prof.web.sleep;
  const overflowFile = path.join(dir, 'brain', 'overflow.json');
  const pacer = new Pacer(store, prof, { now: () => now, random: () => 0.5, overflowFile });

  // Fix 2d: pacer.view() exposes reserve: { campaign, normal }
  const dyView0 = pacer.view(WEB_DY, now);
  assert.deepEqual(dyView0.reserve, { campaign: 6, normal: 5 });

  // Fix 2a & 2b: Campaign Express NEVER bypasses safety cooldown (Class A / RATE_LIMITED) AND respects next_at / gap_until floor
  pacer.started(WEB_BILI, 'profile.posts', now);
  pacer.finished(WEB_BILI, 'RATE_LIMITED', now, 'profile.posts');
  assert.equal(pacer.ready(WEB_BILI, now, { priority: 'campaign', platform: 'bili' }), false, 'campaign MUST NOT bypass RATE_LIMITED cooldown');
  assert.equal(pacer.state(WEB_BILI, now, { priority: 'campaign', platform: 'bili' }).reason, 'safety_cooldown');

  pacer.started(REDMI, 'profile.posts', now);
  pacer.finished(REDMI, 'UI_BLOCKED_BY_OVERLAY', now, 'profile.posts');
  assert.equal(pacer.ready(REDMI, now, { priority: 'campaign', platform: 'xiaohongshu' }), false, 'campaign MUST NOT bypass Class A transient cooldown');

  // Clear cooldown and verify human break_until bypass STILL obeys 8-15s gap_until floor
  store.db.prepare('UPDATE device_pacing SET cooldown_until=0,break_until=?,gap_until=?,next_at=? WHERE device_id=?')
    .run(now + 180000, now + 12000, now + 195000, REDMI);
  assert.equal(pacer.ready(REDMI, now + 5000, { priority: 'campaign', platform: 'xiaohongshu' }), false, 'campaign respects 8-15s gap_until floor');
  assert.equal(pacer.state(REDMI, now + 5000, { priority: 'campaign', platform: 'xiaohongshu' }).state, 'gap');
  assert.equal(pacer.ready(REDMI, now + 13000, { priority: 'campaign', platform: 'xiaohongshu' }), true, 'campaign bypasses human break_until once gap_until passes');
  assert.equal(pacer.ready(REDMI, now + 13000, { priority: 'normal', platform: 'xiaohongshu' }), false, 'normal still waits out human break_until');
  store.db.prepare('UPDATE device_pacing SET break_until=0,gap_until=0,next_at=0 WHERE device_id=?').run(REDMI);

  // Fix 2c: worker.js does NOT globally filter out LOGIN_REQUIRED web:xhs (anonymous link.resolve still claims!) or multi-platform phone healthy platform!
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED' }), WEB_XHS);
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  pacer.row(WEB_XHS, now);
  pacer.row(REDMI, now);
  store.db.prepare('UPDATE device_pacing SET next_at=0,gap_until=0,break_until=0,cooldown_until=0').run();
  const claimedBy = [];
  const fakeAdapter = (devId) => ({
    version: 'test',
    execute: async (ctx) => {
      const { claim } = ctx;
      claimedBy.push({ devId, op: claim.payload.operation, platform: claim.payload.platform });
      ctx.commit({ items: [{ key: 'ok', value: { ok: true } }] });
    },
  });
  const adapters = new Map([
    [WEB_XHS, fakeAdapter(WEB_XHS)],
    [REDMI, fakeAdapter(REDMI)],
  ]);
  const worker = new LocalWorker(store, adapters, { pacer });
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'anon-link-1', platform: 'xiaohongshu', operation: 'link.resolve', priority: 'campaign', targets: [{ url: 'http://xhslink.com/a/test123' }] });
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'redmi-dy-1', platform: 'douyin', operation: 'profile.posts', priority: 'campaign', routing: { device_ids: [REDMI] }, targets: [{ user_id: 'dy-uid-1' }] });
  const dispatched = worker.dispatch();
  assert.equal(dispatched, 2, 'anonymous web:xhs link.resolve AND healthy douyin on XHS-faulted Redmi must both dispatch');
  await Promise.all([...worker.active.values()]);
  assert.ok(claimedBy.some((c) => c.devId === WEB_XHS && c.op === 'link.resolve'));
  assert.ok(claimedBy.some((c) => c.devId === REDMI && c.platform === 'douyin'));
  store.db.prepare("UPDATE devices SET faults='{}'").run();

  // Fix 3a: End-to-end store.fail() on web:douyin:default search.posts VERIFICATION_REQUIRED -> op-only cooldown on 1st hit, profile.posts stays claimable; repeat <12h escalates
  pacer.row(WEB_DY, now);
  store.db.prepare('UPDATE device_pacing SET next_at=0,gap_until=0,break_until=0,cooldown_until=0').run();
  const dySearch1 = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'dy-s-1', platform: 'douyin', operation: 'search.posts', targets: [{ keyword: 'coffee' }] });
  const dyClaim1 = store.claim({ deviceIds: [WEB_DY] });
  assert.ok(dyClaim1);
  store.fail(dyClaim1, { code: 'VERIFICATION_REQUIRED', scope: 'platform' });
  pacer.finished(WEB_DY, 'VERIFICATION_REQUIRED', now, 'search.posts');
  assert.deepEqual(store.devices().find((d) => d.id === WEB_DY).faults, {}, '1st Douyin search.posts verification must NOT set faults.douyin');
  assert.equal(pacer.excludes(WEB_DY, 'search.posts', now), true);
  assert.equal(pacer.excludes(WEB_DY, 'profile.posts', now), false);
  const dyProfReq = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'dy-p-1', platform: 'douyin', operation: 'profile.posts', targets: [{ user_id: 'dy-creator-1' }] });
  const dyProfClaim = store.claim({ deviceIds: [WEB_DY], accepts: (id, p) => !pacer.excludes(id, p.operation, now) });
  assert.ok(dyProfClaim, 'Douyin profile.posts remains immediately claimable while search.posts cools down');
  store.commit(dyProfClaim, { ...{ items: [{ key: 'k', value: { ok: true } }] }, done: true });
  // Repeat <12h escalates to device fault + Class C brake
  now += 2 * HOUR;
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'dy-s-2', platform: 'douyin', operation: 'search.posts', targets: [{ keyword: 'tea' }] });
  const dyClaim2 = store.claim({ deviceIds: [WEB_DY] });
  assert.ok(dyClaim2);
  store.fail(dyClaim2, { code: 'VERIFICATION_REQUIRED', scope: 'platform' });
  pacer.finished(WEB_DY, 'VERIFICATION_REQUIRED', now, 'search.posts');
  assert.equal(store.devices().find((d) => d.id === WEB_DY).faults.douyin, 'VERIFICATION_REQUIRED', 'repeat <12h sets faults.douyin');
  assert.equal(pacer.view(WEB_DY, now).state, 'brake', 'repeat <12h escalates to Class C brake');
  store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(WEB_DY);

  // Fix 3b: Pre-V2 row with last_brake_at set & last_hard_brake_at NULL preserves inRecoveryTier() after first-hit Class B soft brake
  pacer.row(OPPO, now);
  store.db.prepare('UPDATE device_pacing SET last_brake_at=?,last_hard_brake_at=NULL,brake_until=0,brake_class=NULL WHERE device_id=?')
    .run(now - 5 * HOUR, OPPO);
  assert.ok(pacer.inRecoveryTier(OPPO, now), 'pre-V2 row is in 48h recovery_tier');
  pacer.finished(OPPO, 'XHS_NOTE_IDS_ALTERED', now, 'profile.posts');
  assert.ok(pacer.inRecoveryTier(OPPO, now + 5 * HOUR), 'first-hit Class B soft brake must NOT clear pre-V2 recovery_tier');

  // Fix 6b: fleet.rebalance_lane_overflow actively increases peer XHS hourly (+2/h) & daily cap in pacer.js
  store.db.prepare('UPDATE device_pacing SET last_brake_at=NULL,last_hard_brake_at=NULL,brake_until=0,brake_class=NULL WHERE device_id=?').run(OPPO);
  const baseHCap = pacer.effectiveHourlyCap(OPPO, now);
  fs.mkdirSync(path.dirname(overflowFile), { recursive: true });
  fs.writeFileSync(overflowFile, JSON.stringify({
    version: 1,
    updated_at: now,
    rebalance: { xiaohongshu: { from_device_id: REDMI, platform: 'xiaohongshu', peer_lanes: [OPPO], since: now, expires_at: now + 2 * HOUR } },
  }));
  assert.equal(pacer.effectiveHourlyCap(OPPO, now), baseHCap + 2, 'active overflow grant gives peer XHS lane +2/h burst');
  assert.equal(pacer.view(OPPO, now).overflow_active, true);

  // Fix 6c: Scoped poison targets (platform, op, device_kind, target) — phone-only failure never blocks web; never drops campaign
  const poisonFile = path.join(dir, 'brain', 'poison-targets.json');
  fs.writeFileSync(poisonFile, JSON.stringify({
    version: 1,
    updated_at: now,
    targets: {
      'xiaohongshu:profile.posts:android:uid_phone_poison': { platform: 'xiaohongshu', op: 'profile.posts', device_kind: 'android', target: 'uid_phone_poison', expires_at: now + 6 * HOUR },
    },
  }));
  store.db.prepare("UPDATE devices SET faults='{}'").run();
  pacer.row(OPPO, now);
  store.db.prepare('UPDATE device_pacing SET next_at=0,gap_until=0,break_until=0,cooldown_until=0,brake_until=0').run();
  const rWebOk = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'poison-web-ok', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: 'uid_phone_poison' }] });
  const cWeb = store.claim({ deviceIds: [WEB_XHS, OPPO] });
  assert.equal(cWeb?.device_id, WEB_XHS, 'android-only poison quarantine must NOT block healthy web:xhs');
  store.commit(cWeb, { ...{ items: [{ key: 'w', value: { ok: true } }] }, done: true });
  const rCampOk = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'poison-camp-ok', platform: 'xiaohongshu', operation: 'profile.posts', priority: 'campaign', routing: { kinds: ['android'] }, targets: [{ user_id: 'uid_phone_poison' }] });
  const cCamp = store.claim({ deviceIds: [OPPO] });
  assert.equal(cCamp?.device_id, OPPO, 'poison quarantine must NEVER drop priority=campaign');
  store.commit(cCamp, { ...{ items: [{ key: 'c', value: { ok: true } }] }, done: true });

  // Fix 6d: Directional post.detail fallback
  // 1) Explicit kinds:['android'] without xsec_token must NEVER fall back to web:xhs
  const rNoTok = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'det-and-notok', platform: 'xiaohongshu', operation: 'post.detail', routing: { kinds: ['android'] }, targets: [{ post_id: 'b'.repeat(24) }] });
  assert.equal(store.claim({ deviceIds: [WEB_XHS] }), null, 'tokenless kinds:[android] must NEVER fall back to web:xhs');
  store.transition(rNoTok.id, 'cancel');
  // 2) Explicit kinds:['android'] WITH valid xsec_token CAN fall back to web:xhs
  const rWithTok = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'det-and-tok', platform: 'xiaohongshu', operation: 'post.detail', routing: { kinds: ['android'] }, targets: [{ post_id: 'c'.repeat(24), observed_url: 'https://www.xiaohongshu.com/explore/' + 'c'.repeat(24) + '?xsec_token=AB123' }] });
  const cWithTok = store.claim({ deviceIds: [WEB_XHS] });
  assert.equal(cWithTok?.device_id, WEB_XHS, 'kinds:[android] WITH xsec_token may fall back to web:xhs');
  store.commit(cWithTok, { ...{ items: [{ key: 't', value: { ok: true } }] }, done: true });
  // 3) Explicit kinds:['web'] (even with observed_url having xsec_token=) CAN fall back to android when web is unavailable/asleep!
  const rWebToAnd = store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'det-web-and', platform: 'xiaohongshu', operation: 'post.detail', routing: { kinds: ['web'] }, targets: [{ post_id: 'd'.repeat(24), observed_url: 'https://www.xiaohongshu.com/explore/' + 'd'.repeat(24) + '?xsec_token=AB123' }] });
  const cWebToAnd = store.claim({ deviceIds: [OPPO] });
  assert.equal(cWebToAnd?.device_id, OPPO, 'kinds:[web] may fall back to android deep-link when web is unavailable');
  store.commit(cWebToAnd, { ...{ items: [{ key: 'a', value: { ok: true } }] }, done: true });

  // Fix 1: Real POST /v1/devices/:id/canary-probe + red_lines allowlist + createHealer canaryProbe + Tier-0 post-rest auto trigger
  const { DeviceModes } = require('../service/device_modes');
  store.modes = new DeviceModes(store);
  assert.doesNotThrow(() => assertServiceCall('/v1/devices/android%3A7e9c701e/canary-probe', { platform: 'xiaohongshu' }));
  let canaryMode = 'empty';
  let lastCanaryCtx = null;
  const canaryAdapters = new Map([[REDMI, {
    version: 'test',
    execute: async (ctx) => {
      lastCanaryCtx = ctx;
      assert.equal(ctx.claim.payload.operation, 'profile.get');
      assert.equal(ctx.claim.device_id, REDMI);
      assert.equal(ctx.claim.payload.limits.max_pages, 1, 'canary must set limits.max_pages=1 for PhoneConsumer loop');
      assert.equal(ctx.claim.payload.cache.mode, 'refresh', 'canary must set cache for web adapters');
      assert.ok(Array.isArray(ctx.resume.seen_ids), 'canary must set resume.seen_ids array');
      if (canaryMode === 'empty') return; // 0 items committed -> must NOT return ok:true!
      if (canaryMode === '461') throw Object.assign(new Error('XHS_ACCOUNT_RESTRICTED'), { code: 'XHS_ACCOUNT_RESTRICTED', http_status: 461 });
      ctx.commit({ items: [{ key: 'canary', value: { ok: true } }] });
    },
  }]]);
  const token = 't'.repeat(40);
  const srv = createServer({ store, token, pacer, scheduler: { worker: { adapters: canaryAdapters } } });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  t.after(() => new Promise((res) => srv.close(res)));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  // Wire createHealer with real watcher-style runCanaryProbe hitting live server + real DeviceModes restAtLeast
  const brain = openEpisodes({ runtime: dir, now: () => now });
  t.after(() => brain.close());
  const selfHealMethods = require('../tools/watcher/self_heal').methods;
  const fakeWatcher = {
    runtime: dir,
    db: store.db,
    now: () => now,
    env: () => ({}),
    brain: () => brain,
    episodeBase: () => ({}),
    noteTrip: () => {},
    service: () => ({ url: baseUrl, token }),
    fetchImpl: fetch,
    guard: {
      mode: (id) => store.modes.get(id),
      restAtLeast: async (id, mins) => {
        store.modes.set(id, { mode: 'off', hours: mins / 60 });
        return { ok: true, until: now + mins * MIN };
      },
    },
    llmSource: () => null,
    visionLog: () => path.join(dir, 'vision.jsonl'),
    setProxyClosed: () => {},
    phoneTelemetry: () => null,
    state: {},
    ...selfHealMethods,
  };
  const healer = createHealer(fakeWatcher, { adb: async () => '', screen: () => ({ ui: async () => [{ text: '发现' }, { text: '购物' }, { text: '我的' }] }), sleep: async () => {} });
  assert.equal(typeof healer.ctx.canaryProbe, 'function', 'createHealer MUST wire real canaryProbe');

  // Verify empty 0-commit adapter execution NEVER falsely returns ok:true!
  const emptyRes = await healer.ctx.canaryProbe({ device_id: REDMI, platform: 'xiaohongshu' });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.code, 'CANARY_EMPTY_RESULT');
  assert.ok(lastCanaryCtx);

  // Set REDMI fault = XHS_ACCOUNT_RESTRICTED with rest elapsed -> Tier-0 auto-triggers canary!
  canaryMode = '461';
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  store.db.prepare('UPDATE device_pacing SET brake_until=? WHERE device_id=?').run(now - 1000, REDMI);
  const tier0Calls = [];
  const tier0Ctx = {
    db: store.db,
    healer,
    now: () => now,
    steps: { holdCollectors: async () => {}, cleanSession: async () => {}, followPower: async () => {}, careForWifi: async () => {}, savePower: async () => {}, coverFor: async () => {} },
    playbook: async (tool, args, meta) => {
      const r = await healer.execute(tool, args, meta);
      tier0Calls.push({ tool, args, result: r });
      return r;
    },
  };
  const snap = { devices: [{ id: REDMI, kind: 'android', network: { wifi_enabled: true }, power: { status: 'charging' }, pacing: { brake_until: now - 1000 } }] };
  await runTier0(tier0Ctx, snap, [], now);
  assert.equal(tier0Calls.length, 1, 'Tier-0 must auto-trigger canary probe once Class C rest elapses');
  assert.equal(tier0Calls[0].tool, 'phone.canary_probe_and_restore');
  assert.equal(tier0Calls[0].result.ok, false);
  assert.equal(tier0Calls[0].result.http_status, 461);
  assert.equal(tier0Calls[0].result.extended_rest, true);

  // Back-to-back runTier0 ticks 15s and 2h later MUST NOT fire Canary #2 while 4h device_modes rest is active!
  now += 15000;
  await runTier0(tier0Ctx, snap, [], now);
  assert.equal(tier0Calls.length, 1, 'must NOT retry canary 15s later while 4h device_modes rest holds');
  const directCheck = await healer.execute('phone.canary_probe_and_restore', { device_id: REDMI }, { code: 'XHS_ACCOUNT_RESTRICTED', by: 'rule' });
  assert.equal(directCheck.ok, false);
  assert.equal(directCheck.code, 'CLASS_C_REST_ACTIVE');
  now += 2 * HOUR;
  await runTier0(tier0Ctx, snap, [], now);
  assert.equal(tier0Calls.length, 1, 'must NOT retry canary at +2h while 4h device_modes rest holds');

  // After full 4h rest expires -> canary runs healthy and restores device cleanly!
  canaryMode = 'ok';
  now += 2 * HOUR + 5 * MIN;
  await runTier0(tier0Ctx, snap, [], now);
  assert.equal(tier0Calls.length, 2, 'canary runs once 4h device_modes rest expires');
  assert.equal(tier0Calls[1].result.ok, true);
  assert.equal(tier0Calls[1].result.restored, true);
  assert.deepEqual(store.devices().find((d) => d.id === REDMI).faults, {});

  // Fix 6a: phone.clear_modal_and_home works even when a post-rest auth fault is pending (still red-line locked by Vision + assertSafeModalDismiss)
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  const modalExec = new PlaybookExecutor({
    runtime: dir,
    env: {},
    db: store.db,
    now: () => now,
    brain: () => brain,
    episodeBase: () => ({}),
    onTrip: () => {},
    api: async (route) => (route === '/v1/device-leases' ? { ok: true, body: { lease: { device_id: REDMI, token: 'lease-modal', generation: 1 } } } : { ok: true, body: {} }),
    adb: async () => '',
    screen: () => ({ ui: async () => [{ text: 'Later' }] }),
    inspect: async () => ({ status: 'ok', screen_class: 'popup', subject: 'harmless_popup' }),
    dismiss: async () => ({ dismissed: true, tapped_label: 'Later' }),
  });
  const modalRes = await modalExec.execute('phone.clear_modal_and_home', { device_id: REDMI, label_or_box: 'Later' }, { code: 'UI_BLOCKED_BY_OVERLAY', by: 'qwen4' });
  assert.equal(modalRes.ok, true, 'harmless leftover modal clears even before canary clears post-rest fault');
  assert.equal(modalRes.returned_home, true);
});
