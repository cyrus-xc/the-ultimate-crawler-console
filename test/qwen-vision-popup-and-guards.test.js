'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { XhsNavigation } = require('../adapters/xhs-phone/navigation');
const { XhsSocial } = require('../adapters/xhs-phone/social');
const { normalizeEpochMs, envelope } = require('../adapters/xhs-phone/projection');
const vt = require('../tools/watcher/vision_triage');
const bp = require('../tools/watcher/behavior_planner');
const operator = require('../tools/watcher/operator');

const mkNode = (text, extra = {}) => ({
  package: 'com.xingin.xhs',
  class: 'android.widget.TextView',
  text,
  'content-desc': '',
  clickable: 'true',
  enabled: 'true',
  center: [540, 1200],
  width: 240,
  height: 80,
  ...extra,
});

test('1. navigation.js dismisses XHS personalized-notifications prompt via Don\'t show again (never Turn on)', async () => {
  const modal = [
    mkNode('your following', { clickable: 'false', center: [540, 600] }),
    mkNode('Turn on personalized notifications for people you follow', { clickable: 'false', center: [540, 900] }),
    mkNode("Don't show again", { center: [320, 1400] }),
    mkNode('Turn on', { center: [760, 1400] }),
  ];
  const after = [mkNode('Following', { center: [540, 500] })];
  const views = [modal, after];
  const taps = [];
  const nav = new XhsNavigation(
    { ui: async () => views.shift() || after, tap: async n => taps.push(n), wait: async () => {} },
    { guard: () => {} },
  );
  const res = await nav.ui();
  assert.equal(taps.length, 1);
  assert.equal(taps[0].text, "Don't show again");
  assert.equal(res[0].text, 'Following');
});

test('2. navigation.js does NOT misclassify note detail author named "知道了" as an xhs_notice dialog', async () => {
  const noteDetail = [
    mkNode('知道了', { clickable: 'false', center: [200, 160] }),
    mkNode('Follow', { center: [880, 160] }),
    mkNode('Like 50', { center: [650, 2100] }),
    mkNode('Save 26', { center: [800, 2100] }),
    mkNode('Say something', { center: [220, 2100] }),
  ];
  const taps = [];
  const nav = new XhsNavigation(
    { ui: async () => noteDetail, tap: async n => taps.push(n), wait: async () => {} },
    { guard: () => {} },
  );
  const res = await nav.ui();
  assert.equal(taps.length, 0);
  assert.equal(res.length, noteDetail.length);
});

test('3. vision_triage actively taps safe dismiss_label node, supports icon-X box, and HARD-BLOCKS security_captcha & forbidden buttons', async () => {
  const badBtn = vt.parseVisionTriage('{"class":"harmless_popup","dismiss_label":"Turn on","dismiss_box":null,"reason":"notif"}');
  assert.equal(badBtn.class, 'harmless_popup');
  assert.equal(badBtn.dismiss_label, null);

  const cap = vt.parseVisionTriage('{"class":"security_captcha","dismiss_label":"Close","dismiss_box":[0.8,0.2],"reason":"slider"}');
  assert.equal(cap.dismiss_label, null);
  assert.equal(cap.dismiss_box, null);

  const tmpLog = path.join(os.tmpdir(), `vt-test-${Date.now()}.jsonl`);
  const before = [mkNode('Promo Offer', { clickable: 'false' }), mkNode('Got it', { center: [540, 1500] })];
  const after = [mkNode('Profile', { center: [540, 300] })];
  let screen = before;
  const taps = [];
  const adb = {
    serial: '7e9c701e',
    ui: async () => screen,
    tap: async n => { taps.push(n.text); screen = after; },
    shell: async (...args) => { if (args[0] === 'wm') return 'Physical size: 1080x2340\n'; taps.push(args.join(' ')); screen = after; },
    wait: async () => {},
  };
  const r1 = await vt.dismissPhonePopupWithVision({
    adb,
    code: 'UI_BLOCKED_BY_OVERLAY',
    nodes: before,
    pngBuffer: Buffer.alloc(2048, 1),
    askVision: async () => '{"class":"harmless_popup","dismiss_label":"Got it","dismiss_box":null,"reason":"promo modal"}',
    logFile: tmpLog,
    waitMs: 0,
  });
  assert.equal(r1.dismissed, true);
  assert.equal(r1.action, 'tap_node');
  assert.deepEqual(taps, ['Got it']);

  const beforeIcon = [mkNode('Special Event', { clickable: 'false', center: [540, 1100], width: 800, height: 600 })];
  screen = beforeIcon;
  taps.length = 0;
  const r2 = await vt.dismissPhonePopupWithVision({
    adb,
    code: 'UI_BLOCKED_BY_OVERLAY',
    nodes: beforeIcon,
    pngBuffer: Buffer.alloc(2048, 1),
    askVision: async () => '{"class":"harmless_popup","dismiss_label":null,"dismiss_box":[0.85,0.2],"reason":"icon X"}',
    logFile: tmpLog,
    waitMs: 0,
  });
  assert.equal(r2.dismissed, true);
  assert.equal(r2.action, 'tap_box');
  assert.deepEqual(taps, ['input tap 918 468'], 'on the scale of the screen: the only node ends at 940x1400');

  let visionCalled = false;
  taps.length = 0;
  const authScreen = [mkNode('请完成安全验证', { clickable: 'false' }), mkNode('关闭')];
  const r3 = await vt.dismissPhonePopupWithVision({
    adb,
    code: 'UI_BLOCKED_BY_OVERLAY',
    nodes: authScreen,
    pngBuffer: Buffer.alloc(2048, 1),
    askVision: async () => { visionCalled = true; return '{"class":"harmless_popup","dismiss_label":"关闭"}'; },
    logFile: tmpLog,
    waitMs: 0,
  });
  assert.equal(r3.dismissed, false);
  assert.equal(r3.guard_blocked, 'auth_or_risk_node');
  assert.equal(visionCalled, false);
  assert.equal(taps.length, 0);
  fs.rmSync(tmpLog, { force: true });
});

// The model proposes, these guards decide. Each case ends without a tap, whatever the model answered.
test('3b. no tap by a model answer on risk wording, on a screen that cannot be read, on one that changed, or on a button that is no close button', async () => {
  const answer = { class: 'harmless_popup', dismiss_label: 'Got it', dismiss_box: [0.5, 0.5], reason: 'popup' };
  const button = mkNode('Got it', { center: [540, 1500] });
  const run = async (screens, over = {}, size = 'Physical size: 1080x2340') => {
    const taps = [], list = [...screens];
    const adb = { serial: 's', ui: async () => (list.length > 1 ? list.shift() : list[0]), tap: async (n) => taps.push(n.text), shell: async (...a) => (a[0] === 'wm' ? size : taps.push(a.join(' '))), wait: async () => {} };
    const done = await vt.dismissPhonePopupWithVision({ adb, code: 'UI_BLOCKED_BY_OVERLAY', pngBuffer: Buffer.alloc(2048, 1), waitMs: 0, askVision: async () => JSON.stringify({ ...answer, ...over }) });
    assert.deepEqual([taps, done.dismissed], [[], false], JSON.stringify(screens).slice(0, 200));
    return done;
  };
  // What XHS shows when it refuses us stops the phone as well: the model is not even asked.
  for (const text of ['操作过于频繁，请稍后再试', '你的账号存在异常', '访问已被限制', '检测到异常访问', '请拖动下方滑块完成拼图', 'Verification required',
    'Your account has been restricted', 'Security verification', 'Unusual access detected', 'Access restricted'])
    assert.equal((await run([[mkNode(text, { clickable: 'false' }), button]])).class, 'security_captcha', text);
  // Said about the account on screen, or inside a long text: no tap, but no stop of the phone either.
  for (const text of ['该账号存在异常', '该账号因违反社区规范被禁言', '你发布的笔记违反社区规范', 'x'.repeat(130) + ' 请先登录后再试'])
    assert.deepEqual(Object.values(await run([[mkNode(text, { clickable: 'false' }), button]])).filter((x) => ['harmless_popup', 'auth_or_risk_node'].includes(x)).length, 2, text);
  assert.equal((await run([[]])).guard_blocked, 'screen_unreadable');
  assert.equal((await run([[mkNode('Promo', { clickable: 'false' }), button], [mkNode('安全验证', { clickable: 'false' }), button]])).guard_blocked, 'auth_or_risk_node', 'it changed while the model was thinking');
  for (const label of ['确定', '删除', '发送', '关注', 'Confirm', 'Send', 'Follow']) {
    const screen = [mkNode('Notice', { clickable: 'false', center: [540, 900] }), mkNode(label)];
    await run([screen], { dismiss_label: label, dismiss_box: null });
    await run([screen], { dismiss_label: null, dismiss_box: [0.5, 0.513] });
  }
  assert.equal((await run([[mkNode('Notice', { clickable: 'false' })]], { dismiss_label: null, dismiss_box: [0.85, 0.2] }, 'error')).action, 'no_safe_target', 'the size of the screen is not known');
  assert.ok(vt.isSafeDismissLabel("Don't show again.") && vt.isSafeDismissLabel('以后再说'));
});

test('4. social.js follow() invokes Vision fallback when an unknown popup blocks FOLLOW_UNCONFIRMED', async () => {
  const followedProfile = [
    mkNode('张轶柯Echo', { clickable: 'false', center: [300, 320] }),
    mkNode('rednote ID: 123456', { clickable: 'false', center: [300, 420] }),
    mkNode('Following', { center: [760, 560] }),
    mkNode('Message', { center: [920, 560] }),
    mkNode('Notes', { center: [200, 900] }),
    mkNode('Followers', { center: [320, 720] }),
  ];
  const unknownPopup = [mkNode('New creator perk!', { clickable: 'false' }), mkNode('Mystery Close', { center: [540, 1500] })];
  let current = unknownPopup;
  let visionCalls = 0;
  const nav = {
    ui: async () => current,
    tryVisionDismiss: async (code) => {
      visionCalls++;
      assert.equal(code, 'FOLLOW_UNCONFIRMED');
      current = followedProfile;
      return followedProfile;
    },
  };
  const adb = { tap: async () => {}, shell: async () => {}, wait: async () => {} };
  const s = new XhsSocial(adb, { nav, sleep: async () => {}, random: () => 0.3 });
  s.openProfile = async () => [
    mkNode('张轶柯Echo', { clickable: 'false', center: [300, 320] }),
    mkNode('rednote ID: 123456', { clickable: 'false', center: [300, 420] }),
    mkNode('Follow', { center: [760, 560] }),
    mkNode('Message', { center: [920, 560] }),
    mkNode('Notes', { center: [200, 900] }),
    mkNode('Followers', { center: [320, 720] }),
  ];
  s.profileTop = s.openProfile;
  const out = await s.follow({ nickname: '张轶柯Echo', user_id: '5adb6031e8ac2b6cd617dd1b', read_notes: 0 });
  assert.equal(out.state, 'followed');
  assert.equal(out.red_id, '123456');
  assert.equal(visionCalls, 1);
});

test('5. behavior_planner excludes item-scope INVALID_BUDGET from anti-bot friction and blocks hallucinated error codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-test-'));
  const store = new Store(path.join(dir, 'q.db'));
  const now = Date.now();
  store.db.prepare("INSERT INTO devices(id,kind,capabilities,health) VALUES('web:xhs:default','web','[]','ready')").run();
  store.db.prepare("INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES('r1','s','k1','h','{\"platform\":\"xiaohongshu\",\"operation\":\"profile.posts\"}','failed',?,?,?)").run(now - 60000, now - 60000, now - 60000);
  store.db.prepare("INSERT INTO units(id,request_id,target,state) VALUES('u1','r1','{}','failed')").run();
  store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,started,finished,error) VALUES('a1','u1','web:xhs:default','failed',?,?,?)").run(now - 50000, now - 49000, JSON.stringify({ code: 'INVALID_BUDGET', scope: 'item' }));
  store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,started,finished,error) VALUES('a2','u1','web:xhs:default','failed',?,?,?)").run(now - 40000, now - 39000, JSON.stringify({ code: 'INVALID_BUDGET', scope: 'item' }));
  const tel = bp.collectDeviceTelemetry(store.db, 'web:xhs:default', now);
  assert.equal(tel.friction_24h, 0);
  assert.equal(tel.non_antibot_errors_24h, 2);
  assert.equal(tel.non_antibot_codes[0].code, 'INVALID_BUDGET');

  const plan = bp.parseBehaviorAnswer(
    JSON.stringify({
      daily_cap: 148,
      peak_hours: [10, 15],
      quiet_hours: [12, 17],
      burst_style: 'cautious_slow',
      gap_multiplier: 1.25,
      friction_prebrake: true,
      reason: 'Mitigate CRAWLER_ACCESS_UNAVAILABLE errors.',
    }),
    { daily_min: 142, daily_max: 176 },
    { frictionCount: 0, yesterdayCount: 160, hoursSinceBrake: null, allowedCodes: new Set() },
  );
  assert.equal(plan.friction_prebrake, false);
  assert.ok(!plan.reason.includes('CRAWLER_ACCESS_UNAVAILABLE'));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('6. operator.js enforces code_change on chronic internal adapter failures (>=3x/14d)', () => {
  const facts = {
    failure: 'OBSERVER_DETACHED',
    during: 'profile.posts',
    same_failure_before_14_days: { times: 7, next_read_worked: 6, next_read_failed_the_same_way: 1 },
  };
  const d = operator.parseDecision('{"action":"reconnect","why":"Previous stop was 11h ago.","code_change":null}', ['reconnect', 'rest'], facts);
  assert.equal(d.action, 'reconnect');
  assert.ok(typeof d.code_change === 'string' && d.code_change.includes('OBSERVER_DETACHED'));
});

test('7. projection.js normalizes 10-digit phone seconds to 13-digit ms and rejects pre-2000/1970 timestamps', () => {
  const nowMs = Date.parse('2026-12-17T04:00:00Z');
  assert.equal(normalizeEpochMs(1765000000, nowMs), 1765000000000);
  assert.equal(normalizeEpochMs(1765000000000, nowMs), 1765000000000);
  assert.equal(normalizeEpochMs(1796722, nowMs), null);
  assert.equal(normalizeEpochMs(0, nowMs), null);
  assert.equal(normalizeEpochMs(9999999999999, nowMs), null);

  const noteId = '691234560000000001000001';
  const env = envelope({
    captured_at_ms: nowMs,
    operation: 'user_posted',
    response: { data: { notes: [{ id: noteId, title: 'test', create_time: 1765000000, user: { userid: 'u1' } }] } },
    request: {},
  }, 'profile.posts', { user_id: 'u1' });
  assert.equal(env.data.raw.feeds[0].noteCard.time, 1765000000000);
  assert.equal(env.data.native_list_observations[noteId].create_time, 1765000000);
});

test('8. social.js openProfile falls back to verified user_id deep-link on USER_AMBIGUOUS namesakes', async () => {
  const ambiguousSearch = [
    mkNode('All', { center: [100, 300], height: 60 }),
    mkNode('Users', { center: [260, 300], height: 60, selected: 'true' }),
    mkNode('梁一口echo', { center: [260, 620], height: 60 }),
    mkNode('rednote ID: 111111', { center: [260, 720], height: 50 }),
    mkNode('梁一口echo', { center: [260, 960], height: 60 }),
    mkNode('rednote ID: 222222', { center: [260, 1060], height: 50 }),
  ];
  const resolvedProfile = [
    mkNode('梁一口echo', { clickable: 'false', center: [300, 320] }),
    mkNode('rednote ID: 111111', { clickable: 'false', center: [300, 420] }),
    mkNode('Following', { center: [760, 560] }),
    mkNode('Message', { center: [920, 560] }),
    mkNode('Notes', { center: [200, 900] }),
  ];
  let screen = ambiguousSearch;
  let openedUid = null;
  const nav = {
    ui: async () => screen,
    search: async () => {},
    openProfile: async uid => { openedUid = uid; screen = resolvedProfile; },
  };
  const adb = { tap: async () => {}, shell: async () => {}, wait: async () => {} };
  const s = new XhsSocial(adb, { nav, sleep: async () => {}, random: () => 0.3 });
  s.returnHome = async () => {};
  const nodes = await s.openProfile('梁一口echo', { userId: '5b3c477be8ac2b6f7b0b58e0' });
  assert.equal(openedUid, '5b3c477be8ac2b6f7b0b58e0');
  assert.ok(nodes.some(n => n.text === '梁一口echo'));
});


test('behavior_planner over-target share guard blocks ceiling cap, short_snappy, and contradictory deficit reason', () => {
  const res = bp.parseBehaviorAnswer(
    JSON.stringify({
      daily_cap: 176,
      peak_hours: [10, 14, 20],
      quiet_hours: [3, 4, 5],
      burst_style: 'short_snappy',
      gap_multiplier: 0.95,
      friction_prebrake: false,
      reason: 'Max cap to aggressively correct XHS share deficit; errors are non-anti-bot.',
    }),
    { daily_min: 142, daily_max: 176 },
    {
      frictionCount: 0,
      yesterdayCount: 120,
      hoursSinceBrake: null,
      allowedCodes: new Set(),
      shareStatus: { platform: 'xiaohongshu', actual_pct: 83.4, target_pct: 65, delta_pp: 18.4, status: 'OVER_TARGET' },
    }
  );
  assert.ok(res.daily_cap <= 164, `over-target cap should be moderated (<=164), got ${res.daily_cap}`);
  assert.notEqual(res.burst_style, 'short_snappy');
  assert.ok(res.gap_multiplier >= 1.02, `gap_multiplier >= 1.02, got ${res.gap_multiplier}`);
  assert.doesNotMatch(res.reason, /deficit|max cap/i);
  assert.match(res.reason, /over target/i);
});

test('behavior_planner strips phone sleep_hours from quiet/peak and deconflicts Redmi vs OPPO peak_hours', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-deconflict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planFile = path.join(dir, 'rhythm-plan.json');
  const now = Date.parse('2026-12-18T00:05:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  for (const id of ['android:7e9c701e', 'android:c7dee0b3']) {
    store.register({ id, kind: 'android', serial: id, capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  }
  const pacingCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'pacing.json'), 'utf8'));
  const res = await bp.planDailyRhythm({
    db: store.db, pacingCfg, outFile: planFile,
    deviceIds: ['android:7e9c701e', 'android:c7dee0b3'], now, force: true,
    ask: async () => JSON.stringify({
      'android:7e9c701e': {
        daily_cap: 125, peak_hours: [12, 13, 21, 22], quiet_hours: [5, 6, 7, 8, 9],
        burst_style: 'medium_casual', gap_multiplier: 1.05, friction_prebrake: false,
        reason: 'Redmi schedule',
      },
      'android:c7dee0b3': {
        daily_cap: 72, peak_hours: [8, 9, 12, 13], quiet_hours: [0, 1, 2, 3, 4],
        burst_style: 'cautious_slow', gap_multiplier: 1.2, friction_prebrake: false,
        reason: 'OPPO schedule',
      },
    }),
  });
  assert.equal(res.planned.length, 2);
  const saved = JSON.parse(fs.readFileSync(planFile, 'utf8')).devices;
  const redmi = saved['android:7e9c701e'];
  const oppo = saved['android:c7dee0b3'];
  // Neither phone has sleep hours in quiet_hours or peak_hours
  for (const h of [5, 6, 7, 8, 9]) {
    assert.ok(!redmi.quiet_hours.includes(h), `Redmi quiet_hours must exclude sleep hour ${h}`);
    assert.ok(!redmi.peak_hours.includes(h), `Redmi peak_hours must exclude sleep hour ${h}`);
  }
  assert.ok(redmi.quiet_hours.length >= 2, 'Redmi must still get >=2 waking dip quiet_hours');
  for (const h of [23, 0, 1, 2, 3, 4]) {
    assert.ok(!oppo.quiet_hours.includes(h), `OPPO quiet_hours must exclude sleep hour ${h}`);
    assert.ok(!oppo.peak_hours.includes(h), `OPPO peak_hours must exclude sleep hour ${h}`);
  }
  assert.ok(oppo.quiet_hours.length >= 2, 'OPPO must still get >=2 waking dip quiet_hours');
  // ZERO overlap between Redmi and OPPO peak_hours
  const overlap = oppo.peak_hours.filter(h => redmi.peak_hours.includes(h));
  assert.deepEqual(overlap, [], `Redmi and OPPO peak_hours must not collide, got overlap ${overlap}`);
});


test('playbook.appendLesson inserts into Zone 1 above CURATED_HEADER and curateWeeklyLessons rescues tagged permanent rules + blocks factual contradictions', () => {
  const playbook = require('../tools/watcher/playbook');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-lessons-zone-'));
  try {
    const wdir = path.join(dir, 'watcher');
    fs.mkdirSync(wdir, { recursive: true });
    const lfile = path.join(wdir, 'lessons.md');
    fs.writeFileSync(lfile, [
      '# Crawler Watcher & Fix-Draft Lessons Learned',
      '- [2026-12-16] [permanent-red-lines] Core guardrail.',
      '',
      playbook.CURATED_HEADER,
      '<!-- Last curated: 2026-12-16T00:00 -->',
      '- [2026-12-16] (OLD) Old weekly rule.',
      '- [2026-12-17] [vision-popup-dismiss] Permanent tagged lesson accidentally appended in Zone 2.',
      '',
    ].join('\n'));

    playbook.appendLesson(dir, { at: '2026-12-18T00:00Z', scope: 'teacher', rule: 'Inserted permanent rule survives curation' });
    const cur = playbook.curateWeeklyLessons(dir, {
      at: '2026-12-18T06:00Z',
      bullets: [
        { scope: 'XHS_NOTE_IDS_ALTERED', rule: 'Flag XHS_NOTE_IDS_ALTERED as data integrity failure requiring captured payload inspection.' },
        { scope: 'CRAWLER_TIMEOUT', rule: 'Classify repeated CRAWLER_TIMEOUT errors as requiring manual verification checks.' },
        { scope: 'android:7e9c701e, android:c7dee0b3', rule: 'Treat SEARCH_CONTROL_UNAVAILABLE as transient UI state desync requiring one reconnect before escalating.' },
      ],
    });
    assert.equal(cur.rejected, 2, 'must reject factually contradictory XHS_NOTE_IDS_ALTERED and CRAWLER_TIMEOUT lessons');
    assert.equal(cur.kept, 1);
    const finalText = fs.readFileSync(lfile, 'utf8');
    const hdrIdx = finalText.indexOf(playbook.CURATED_HEADER);
    assert.ok(finalText.indexOf('Inserted permanent rule survives curation') < hdrIdx, 'appendLesson rule must live in Zone 1');
    assert.ok(finalText.indexOf('[vision-popup-dismiss]') < hdrIdx, 'tagged permanent bullet must be rescued into Zone 1');
    assert.ok(!finalText.includes('data integrity failure'), 'contradictory XHS_NOTE_IDS_ALTERED rule must be blocked');
    assert.ok(finalText.includes('(android:7e9c701e)'), 'comma-truncated multi-device scope normalized to clean single token');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reflection.collectWeeklySummary includes fix_drafts device and incident meaning for grounded attribution', () => {
  const reflection = require('../tools/watcher/reflection');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-reflect-sum-'));
  try {
    const now = Date.now();
    const wdir = path.join(dir, 'watcher');
    const fdir = path.join(dir, 'fix-drafts', '20261217-1000-CRAWLER_TIMEOUT');
    fs.mkdirSync(wdir, { recursive: true });
    fs.mkdirSync(fdir, { recursive: true });
    fs.writeFileSync(path.join(wdir, 'incidents.jsonl'), JSON.stringify({
      at: now - 1000, device: 'android:c7dee0b3', code: 'XHS_NOTE_IDS_ALTERED',
      facts: { meaning: 'XHS anti-bot trust signal: discard list and rest.' },
      analysis: { cause: 'unknown' },
    }) + '\n');
    fs.writeFileSync(path.join(fdir, 'report.json'), JSON.stringify({
      at: now - 1000, status: 'needs_review',
      request: { device: 'web:xhs:default', failure: 'CRAWLER_TIMEOUT', op: 'profile.posts' },
    }));
    const sum = reflection.collectWeeklySummary(dir, now);
    assert.equal(sum.fix_drafts[0].device, 'web:xhs:default');
    assert.match(sum.incidents[0].meaning, /anti-bot trust signal/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('V2 cutover: checkup monitors all 5 unified V2 units and alerts when a V2 daemon stops or auditor fails', () => {
  const checkup = require('../tools/watcher/checkup');
  const { parseUnits, unitFindings, V2_SERVICES, TIMERS, JOBS, SOURCING_JOBS } = checkup;
  for (const svc of [
    'kol-collector-orchestrator.service',
    'kol-qwen-analyzer.service',
    'rockhouse-media-origin.service',
    'rockhouse-media-tunnel.service',
  ]) {
    assert.ok(V2_SERVICES[svc], `missing V2 daemon ${svc}`);
  }
  assert.ok(TIMERS['kol-asset-auditor.timer'], 'missing kol-asset-auditor.timer');
  assert.ok(JOBS['kol-asset-auditor.service'], 'missing kol-asset-auditor.service');
  assert.ok(SOURCING_JOBS.has('kol-asset-auditor.service'));

  const at = 1797555769000;
  const HOUR = 3600000;
  const healthyRaw = [
    'Id=ultimate-crawler.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=\nActiveEnterTimestamp=@1797500000',
    'Id=kol-collector-orchestrator.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=\nActiveEnterTimestamp=@1797540539',
    'Id=kol-qwen-analyzer.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=\nActiveEnterTimestamp=@1797540539',
    'Id=rockhouse-media-origin.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=\nActiveEnterTimestamp=@1797539424',
    'Id=rockhouse-media-tunnel.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=\nActiveEnterTimestamp=@1797539446',
    'Id=kol-asset-auditor.timer\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-asset-auditor.service\nLoadState=loaded\nUnitFileState=static\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=@1797555769',
  ].join('\n\n');
  assert.deepEqual(unitFindings(parseUnits(healthyRaw), at - HOUR, at + HOUR), []);

  const brokenRaw = [
    'Id=ultimate-crawler.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-collector-orchestrator.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-qwen-analyzer.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nResult=exit-code\nExecMainExitTimestamp=@1797555769',
    'Id=rockhouse-media-origin.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=',
    'Id=rockhouse-media-tunnel.service\nLoadState=loaded\nUnitFileState=enabled\nActiveState=failed\nResult=exit-code\nExecMainExitTimestamp=@1797555769',
    'Id=kol-asset-auditor.timer\nLoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-asset-auditor.service\nLoadState=loaded\nUnitFileState=static\nActiveState=failed\nResult=exit-code\nExecMainExitTimestamp=@1797555769',
  ].join('\n\n');
  const findings = unitFindings(parseUnits(brokenRaw), at - HOUR, at + HOUR);
  assert.deepEqual(
    findings.map((f) => [f.kind, f.unit, f.must]),
    [
      ['service_down', 'kol-qwen-analyzer.service', true],
      ['service_down', 'rockhouse-media-tunnel.service', true],
      ['schedule_stopped', 'kol-asset-auditor.timer', true],
      ['job_failed', 'kol-asset-auditor.service', true],
    ],
  );
});

test('V2 cutover: checkup stays silent on disabled/not-found legacy timers & jobs, and catches rollback re-enable', () => {
  const { parseUnits, unitFindings } = require('../tools/watcher/checkup');
  const at = 1797555769000;
  const HOUR = 3600000;

  const retiredRaw = [
    'Id=food-creator-daily-am.timer\nLoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=douyin-food-daily-am.timer\nLoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=bili-food-daily-am.timer\nLoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=food-catalog-refresh.timer\nLoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=bili-catalog-refresh.timer\nLoadState=not-found\nUnitFileState=\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-taxonomy-sync.timer\nLoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=crawler-data-audit.timer\nLoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-enrichment-backfill.timer\nLoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-enrichment-backfill.service\nLoadState=loaded\nUnitFileState=static\nActiveState=failed\nResult=timeout\nExecMainExitTimestamp=@1797555769',
  ].join('\n\n');
  assert.deepEqual(
    unitFindings(parseUnits(retiredRaw), at - HOUR, at + HOUR),
    [],
    'cutover-retired disabled/not-found legacy timers and their paired static services must stay silent',
  );

  // Rollback: re-enabling legacy timers immediately restores monitoring for both timer_down and job_failed
  const rollbackRaw = [
    'Id=food-creator-daily-am.timer\nLoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-enrichment-backfill.timer\nLoadState=loaded\nUnitFileState=enabled\nActiveState=active\nResult=success\nExecMainExitTimestamp=',
    'Id=kol-enrichment-backfill.service\nLoadState=loaded\nUnitFileState=static\nActiveState=failed\nResult=exit-code\nExecMainExitTimestamp=@1797555769',
  ].join('\n\n');
  assert.deepEqual(
    unitFindings(parseUnits(rollbackRaw), at - HOUR, at + HOUR).map((f) => [f.kind, f.unit, f.must]),
    [
      ['schedule_stopped', 'food-creator-daily-am.timer', true],
      ['job_failed', 'kol-enrichment-backfill.service', true],
    ],
  );
});

test('V2 cutover: checkup detects kol-collector-orchestrator silent crawl-burn (>=3 ROCKHOUSE_API_TOKEN_MISSING, 0 ok) with bounded --since', async (t) => {
  const { Watcher } = require('../tools/watcher/watcher');
  const { Checkup, inspectOrchestratorJournal } = require('../tools/watcher/checkup');
  const HOUR = 3600000;

  // Below threshold or unrelated QUEUE_DEADLINE stays silent
  const okCheck = inspectOrchestratorJournal([
    'Dec 18 07:01:10 hpc python[1]: {"event":"work_item_error","platform":"xiaohongshu","error":"CrawlerConsoleError: QUEUE_DEADLINE"}',
    'Dec 18 07:33:40 hpc python[1]: {"event":"work_item_error","platform":"bili","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
    'Dec 18 07:42:21 hpc python[1]: {"event":"work_item_error","platform":"bili","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
  ].join('\n'));
  assert.equal(okCheck.broken, false);
  assert.equal(okCheck.ingestErrors, 2);

  // Real orchestrator success event (work_item_done) AND work_item_ok prevent false-positive broken alert (both JSON and raw fallback)
  const donePrevents = inspectOrchestratorJournal([
    'Dec 18 12:25:38 hpc python[41]: {"event":"work_item_error","platform":"xiaohongshu","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
    'Dec 18 12:28:00 hpc python[41]: {"event":"work_item_error","platform":"bili","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
    'Dec 18 12:30:00 hpc python[41]: {"event":"work_item_error","platform":"bili","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
    'Dec 18 12:32:00 hpc python[41]: {"event":"work_item_done","platform":"bili","uid":"123"}',
  ].join("\n"));
  assert.equal(donePrevents.ingestErrors, 3);
  assert.equal(donePrevents.okCount, 1);
  assert.equal(donePrevents.broken, false, "work_item_done must prevent orchestrator_ingest_broken");

  const fallbackDone = inspectOrchestratorJournal([
    "work_item_error V2IngestError: transient",
    "work_item_error V2IngestError: transient",
    "work_item_error V2IngestError: transient",
    "non-json work_item_done uid=42",
  ].join("\n"));
  assert.equal(fallbackDone.okCount, 1);
  assert.equal(fallbackDone.broken, false, "regex fallback must also count work_item_done");

  const okAliasPrevents = inspectOrchestratorJournal([
    'Dec 18 12:25:38 hpc python[41]: {"event":"work_item_error","platform":"bili","error":"V2IngestError: x"}',
    'Dec 18 12:26:38 hpc python[41]: {"event":"work_item_error","platform":"bili","error":"V2IngestError: x"}',
    'Dec 18 12:27:38 hpc python[41]: {"event":"work_item_error","platform":"bili","error":"V2IngestError: x"}',
    'Dec 18 12:28:38 hpc python[41]: {"event":"work_item_ok","platform":"bili","uid":"123"}',
  ].join("\n"));
  assert.equal(okAliasPrevents.okCount, 1);
  assert.equal(okAliasPrevents.broken, false, "work_item_ok must also prevent orchestrator_ingest_broken");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-v2-orch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  let now = Date.UTC(2026, 11, 18, 5, 5);
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });

  const sent = [];
  const journalCalls = [];
  let journalLog = [
    'Dec 18 12:25:38 hpc python[41]: {"at":"2026-12-18T12:25:38+08:00","event":"work_item_error","platform":"xiaohongshu","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
    'Dec 18 12:53:27 hpc python[41]: {"at":"2026-12-18T12:53:27+08:00","event":"work_item_error","platform":"xiaohongshu","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
    'Dec 18 12:57:37 hpc python[41]: {"at":"2026-12-18T12:57:37+08:00","event":"work_item_error","platform":"bili","error":"V2IngestError: ROCKHOUSE_API_TOKEN_MISSING"}',
  ].join('\n');
  let activeEnter = now - 6 * HOUR;

  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body || '{}');
    let json = { code: 0 };
    if (url.includes('tenant_access_token')) json = { tenant_access_token: 't' };
    else if (url.includes('chat/completions')) {
      const q = JSON.parse(body.messages[1].content);
      // Even if Qwen tries to return tell:false, must:true forces alert!
      json = { choices: [{ message: { content: JSON.stringify({ findings: q.findings.map((x) => ({ id: x.id, tell: false, why: 'trying to suppress' })) }) } }] };
    } else if (url.includes('/im/v1/messages')) sent.push(JSON.parse(body.content).text);
    else if (url.endsWith('/v1/models')) json = { served_model: 'qwen3.8-flash' };
    return { ok: true, json: async () => json };
  };
  const w = new Watcher({ runtime, env: { FEISHU_APP_ID: 'app', PIPELINE_AGENT_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'chat', FEISHU_INFRA_CHAT_ID: 'infra' }, until: now + 1, now: () => now, fetchImpl });
  w.state.model = { up: true, served: 'qwen3.8-flash' };
  w.checkup = new Checkup(w, {
    units: async () => [
      { id: 'ultimate-crawler.service', enabled: true, active: 'active', result: 'success', ended: null },
      { id: 'kol-collector-orchestrator.service', enabled: true, loadState: 'loaded', unitFileState: 'enabled', active: 'active', result: 'success', ended: null, activeEnter },
    ],
    readJournal: async (unit, opts) => {
      journalCalls.push({ unit, opts });
      return journalLog;
    },
  });

  await w.checkup.cycle(now);
  assert.equal(journalCalls.length, 1);
  assert.equal(journalCalls[0].unit, 'kol-collector-orchestrator.service');
  assert.equal(journalCalls[0].opts.sinceMs, now - 3 * HOUR, 'must pass bounded --since window');
  assert.equal(sent.length, 1, 'must alert despite LLM tell:false because orchestrator_ingest_broken is must:true');
  assert.match(sent[0], /kol-collector-orchestrator\.service.*3 work_item_error.*0 work_item_done\/ok/);
  assert.match(sent[0], /ROCKHOUSE_API_TOKEN_MISSING/);

  // Next cycle after restart + recovery (work_item_done logged even with >=3 transient V2IngestErrors & newer activeEnter)
  now += 3 * HOUR;
  activeEnter = now - 30 * 60000;
  journalLog = [
    'Dec 18 15:40:00 hpc python[99]: {"at":"2026-12-18T15:40:00+08:00","event":"work_item_error","platform":"bili","error":"V2IngestError: transient 502"}',
    'Dec 18 15:41:00 hpc python[99]: {"at":"2026-12-18T15:41:00+08:00","event":"work_item_error","platform":"bili","error":"V2IngestError: transient 502"}',
    'Dec 18 15:42:00 hpc python[99]: {"at":"2026-12-18T15:42:00+08:00","event":"work_item_error","platform":"bili","error":"V2IngestError: transient 502"}',
    'Dec 18 15:45:00 hpc python[99]: {"at":"2026-12-18T15:45:00+08:00","event":"work_item_done","platform":"bili","uid":"123"}',
  ].join('\n');
  await w.checkup.cycle(now);
  assert.equal(journalCalls[1].opts.sinceMs, activeEnter, 'fresh restart activeEnter must tighten --since window');
  assert.equal(sent.length, 2);
  assert.match(sent[1], /Resolved: previous alert cleared — kol-collector-orchestrator\.service/);
});

test('V2 cutover: CRAWLER_BRAIN_PLAYBOOK.md stays well under MAX_PLAYBOOK_CHARS and covers all 5 unified V2 units', () => {
  const playbook = require('../tools/watcher/playbook');
  const raw = fs.readFileSync(playbook.DEFAULT_PLAYBOOK, 'utf8').trim();
  assert.ok(raw.length <= playbook.MAX_PLAYBOOK_CHARS, `playbook ${raw.length} exceeds MAX_PLAYBOOK_CHARS=${playbook.MAX_PLAYBOOK_CHARS}`);
  assert.ok(raw.length <= 5400, `playbook should stay well under 5800 chars, got ${raw.length}`);
  for (const token of [
    'kol-collector-orchestrator',
    'kol-qwen-analyzer',
    'kol-asset-auditor',
    'rockhouse-media-origin',
    'rockhouse-media-tunnel',
    'orchestrator_ingest_broken',
  ]) {
    assert.ok(raw.includes(token), `playbook missing ${token}`);
  }
  const loaded = playbook.loadContext();
  assert.ok(!loaded.includes('...(truncated)'), 'playbook must not be truncated by loadContext()');
});



test('Android post.detail obeys rate.ops spacing on Redmi and OPPO (steady + recovery) to prevent OPEN_LINK_BURST', () => {
  const { Pacer, loadProfile } = require('../service/pacer');
  const now = Date.parse('2026-12-18T16:00:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  try {
    const profile = loadProfile('human_v1');
    for (const devId of ['android:7e9c701e', 'android:c7dee0b3']) {
      store.register({ id: devId, kind: 'android', serial: devId, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
    }
    const pacer = new Pacer(store, profile, { now: () => now, random: () => 0.5 });
    for (const devId of ['android:7e9c701e', 'android:c7dee0b3']) {
      const rate = pacer.rateFor(devId, 'post.detail');
      assert.ok(rate, `${devId} must register post.detail in rate.ops`);
      assert.ok(rate.ops.includes('post.detail'));
      pacer.started(devId, 'post.detail', now);
      pacer.finished(devId, null, now + 5000, 'post.detail');
      assert.equal(pacer.rateTimes(devId, now + 10000).length, 1, `${devId} post.detail must record into rate_times`);
      const st = pacer.state(devId, now + 10000);
      assert.notEqual(st.state, 'ready', `${devId} must space back-to-back post.detail deep links instead of firing immediately`);
      assert.ok((st.until || 0) > now + 60000, `${devId} next post.detail gap should be >60s (got ${Math.round(((st.until || 0) - now)/1000)}s)`);
    }
  } finally {
    store.close();
  }
});
