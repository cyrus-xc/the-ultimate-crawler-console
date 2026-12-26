'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/store');
const { PhoneConsumer, escapeStuckDetailScreen } = require('../adapters/xhs-phone/consumer');
const { PostControlProbe } = require('../service/post_control_probe');
const { PLAYBOOKS, PlaybookExecutor } = require('../tools/brain/playbooks');
const { SHELL, assertAdb } = require('../tools/brain/red_lines');
const { runTier0, toolsFor, checkAction } = require('../tools/brain/qwen_brain');
const { buildHealthSnapshot } = require('../tools/brain/health_snapshot');
const { parseProbe, foregroundActivity } = require('../tools/watcher/device_telemetry');
const { openEpisodes } = require('../tools/brain/episodes');

const MIN = 60000;
const HOUR = 60 * MIN;
const REDMI = 'android:7e9c701e';
const REDMI_SERIAL = '7e9c701e';

const BLANK_SPINNER = [{ package: 'com.xingin.xhs', text: '关注' }];
const HEALTHY_FEED = [
  { package: 'com.xingin.xhs', text: '发现' },
  { package: 'com.xingin.xhs', text: '购物' },
  { package: 'com.xingin.xhs', text: '上海美食推荐' },
];

function mkTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-stuck-escape-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ============================================================================
// FIX 1: adapters/xhs-phone/consumer.js post-failure Back escape
// ============================================================================

test('Fix 1a: escapeStuckDetailScreen escapes blank ["关注"] spinner in 1 Back press, caps at 2 presses, and skips healthy profile', async () => {
  const calls = [];
  let step = 0;
  const adb = {
    ui: async () => (step++ === 0 ? BLANK_SPINNER : HEALTHY_FEED),
    shell: async (...args) => { calls.push(args); return ''; },
    logIncident: () => {},
  };
  const r1 = await escapeStuckDetailScreen(adb, 'post.detail', { waitMs: 5 });
  assert.equal(r1.escaped, true);
  assert.equal(r1.presses, 1);
  assert.deepEqual(calls, [['input', 'keyevent', '4']]);

  // Still blank after Back #1 -> presses Back a 2nd time, never more than 2
  const calls2 = [];
  const adbStuck = {
    ui: async () => BLANK_SPINNER,
    back: async () => { calls2.push('back'); },
  };
  const r2 = await escapeStuckDetailScreen(adbStuck, 'post.detail', { waitMs: 5 });
  assert.equal(r2.escaped, true);
  assert.equal(r2.presses, 2);
  assert.equal(calls2.length, 2);

  // Healthy profile.posts screen (>=3 labels) -> does NOT press Back
  const calls3 = [];
  const adbHealthy = {
    ui: async () => HEALTHY_FEED,
    shell: async (...args) => { calls3.push(args); return ''; },
  };
  const r3 = await escapeStuckDetailScreen(adbHealthy, 'profile.posts', { waitMs: 5 });
  assert.equal(r3.escaped, false);
  assert.equal(r3.presses, 0);
  assert.equal(calls3.length, 0);
});

test('Fix 1b: escapeStuckDetailScreen strictly enforces Red-Line #1 on login/captcha/restricted screens', async () => {
  for (const screen of [
    [{ package: 'com.xingin.xhs', text: '请先登录' }],
    [{ package: 'com.xingin.xhs', text: '安全验证' }],
    [{ package: 'com.xingin.xhs', text: 'Security restrictions' }],
    [{ package: 'com.xingin.xhs', text: '安全限制' }],
    [{ package: 'com.xingin.xhs', text: '切换账号' }],
  ]) {
    const calls = [];
    const res = await escapeStuckDetailScreen({
      ui: async () => screen,
      shell: async (...args) => { calls.push(args); return ''; },
    }, 'post.detail', { waitMs: 5 });
    assert.equal(res.escaped, false);
    assert.equal(res.presses, 0);
    assert.equal(res.refused, 'RED_LINE_AUTH_SCREEN');
    assert.equal(calls.length, 0, 'must NEVER press Back on auth/risk screen');
  }

  // If adb.ui() itself throws an auth error -> zero Back presses
  const callsErr = [];
  const resErr = await escapeStuckDetailScreen({
    ui: async () => { throw Object.assign(new Error('XHS_ACCOUNT_RESTRICTED'), { code: 'XHS_ACCOUNT_RESTRICTED' }); },
    shell: async (...args) => { callsErr.push(args); return ''; },
  }, 'post.detail', { waitMs: 5 });
  assert.equal(resErr.escaped, false);
  assert.equal(resErr.refused, 'RED_LINE_AUTH_SCREEN');
  assert.equal(callsErr.length, 0);

  // If Back #1 lands on a login/captcha screen -> stops immediately without pressing Back #2
  const callsMid = [];
  let idx = 0;
  const resMid = await escapeStuckDetailScreen({
    ui: async () => (idx++ === 0 ? BLANK_SPINNER : [{ package: 'com.xingin.xhs', text: '安全验证' }]),
    shell: async (...args) => { callsMid.push(args); return ''; },
  }, 'post.detail', { waitMs: 5 });
  assert.equal(resMid.presses, 1);
  assert.equal(resMid.refused, 'RED_LINE_AUTH_SCREEN');
  assert.equal(callsMid.length, 1);
});

test('Fix 1c: PhoneConsumer.execute() escapes blank ["关注"] spinner on post.detail 461 without swallowing error, and refuses on auth modal', async (t) => {
  const dir = mkTempDir(t);
  const contractPath = path.join(dir, 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify({ version: '9.48.0' }));
  const store = new Store(path.join(dir, 'queue.db'));
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: REDMI_SERIAL, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });

  async function runPostDetailFail(uiSequence) {
    const shellCalls = [];
    let uiIdx = 0;
    const fakeAdb = {
      serial: REDMI_SERIAL,
      ui: async () => uiSequence[Math.min(uiIdx++, uiSequence.length - 1)],
      shell: async (...args) => { shellCalls.push(args); return ''; },
      wait: async () => {},
      logIncident: () => {},
      crashTail: async () => '',
    };
    const consumer = new PhoneConsumer({
      store,
      gateway: { drain: async () => {} },
      deviceId: REDMI,
      python: 'python',
      contractPath,
      verifiedOperations: ['post.detail'],
      transportFactory: () => fakeAdb,
      runtimeFactory: () => ({ ensure: async () => ({ pid: 123, endpoint: '127.0.0.1:27043' }), close: async () => {} }),
      navFactory: () => ({ openNote: async () => {} }),
      capture: async () => {
        throw Object.assign(new Error('XHS_ACCOUNT_RESTRICTED'), {
          code: 'XHS_ACCOUNT_RESTRICTED',
          scope: 'platform',
          diagnostics: { http_status: 461, biz_code: 300011 },
        });
      },
    });
    const claim = {
      device_id: REDMI,
      lease: { device_id: REDMI, token: 't', generation: 1 },
      target: { post_id: 'a'.repeat(24) },
      payload: { operation: 'post.detail', params: {}, limits: { max_pages: 1 } },
      checkpoint: {},
    };
    const context = {
      claim,
      resume: { binding: 'b1', seen_ids: [] },
      guard: () => {},
      input: (fn) => fn(),
      commit: () => {},
      waitForDecision: async () => 'continue',
      signal: new AbortController().signal,
    };
    let caught = null;
    try { await consumer.execute(context); } catch (err) { caught = err; }
    return { caught, shellCalls };
  }

  // Case 1: 461/300011 leaves blank ["关注"] spinner -> Back pressed, original error preserved with diagnostics
  const rBlank = await runPostDetailFail([BLANK_SPINNER, HEALTHY_FEED]);
  assert.ok(rBlank.caught, 'original error must NEVER be swallowed');
  assert.equal(rBlank.caught.code, 'XHS_ACCOUNT_RESTRICTED');
  assert.deepEqual(rBlank.caught.diagnostics.ui_labels, ['关注']);
  assert.ok(rBlank.shellCalls.some((c) => c.join(' ') === 'input keyevent 4'), 'must press Back off dead spinner');

  // Case 2: 461/300011 shows real 安全限制 modal -> ZERO Back presses, original error preserved
  const rAuth = await runPostDetailFail([[{ package: 'com.xingin.xhs', text: '安全限制' }]]);
  assert.equal(rAuth.caught.code, 'XHS_ACCOUNT_RESTRICTED');
  assert.equal(rAuth.shellCalls.length, 0, 'Red-Line #1: must NEVER press Back on restricted screen');
});

// ============================================================================
// FIX 2: phone.escape_stuck_screen playbook, Tier-0, Tier-1, pre-canary escape
// ============================================================================

test('Fix 2a: phone.escape_stuck_screen Back -> feed, 2x Back -> Home, noop on healthy feed, and Red-Line #1 hard-refusal', async (t) => {
  assert.equal(SHELL.pressBack, 'input keyevent 4');
  assert.doesNotThrow(() => assertAdb(REDMI_SERIAL, ['shell', SHELL.pressBack]));
  assert.ok(Object.hasOwn(PLAYBOOKS, 'phone.escape_stuck_screen'));

  const dir = mkTempDir(t);
  let now = Date.parse('2026-12-26T16:00:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: REDMI_SERIAL, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const brain = openEpisodes({ runtime: dir, now: () => now });
  t.after(() => brain.close());

  function makeExec({ uiSeq, focusWindow = '  mCurrentFocus=Window{1f u0 com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity}', inspectImpl = null }) {
    const adbCalls = [];
    let uiIdx = 0;
    const exec = new PlaybookExecutor({
      runtime: dir,
      env: {},
      db: store.db,
      now: () => now,
      sleep: async () => {},
      brain: () => brain,
      episodeBase: () => ({}),
      onTrip: () => {},
      api: async (route, body) => (route === '/v1/device-leases'
        ? { ok: true, body: { lease: { device_id: body.device_id, token: 'l1', generation: 1 } } }
        : { ok: true, body: {} }),
      adb: async (args) => {
        adbCalls.push(args);
        if (args.includes(SHELL.topWindowRead)) return focusWindow;
        return '';
      },
      screen: () => ({
        ui: async () => uiSeq[Math.min(uiIdx++, uiSeq.length - 1)],
      }),
      ...(inspectImpl ? { inspect: inspectImpl } : {}),
    });
    return { exec, adbCalls };
  }

  // 1) 1x Back recovers healthy feed
  const c1 = makeExec({ uiSeq: [BLANK_SPINNER, HEALTHY_FEED] });
  const r1 = await c1.exec.execute('phone.escape_stuck_screen', { device_id: REDMI }, { code: 'STUCK_LOADING_SCREEN', by: 'rule' });
  assert.equal(r1.ok, true);
  assert.equal(r1.escaped, true);
  assert.equal(r1.method, 'back');
  assert.equal(r1.presses, 1);
  assert.equal(c1.adbCalls.filter((a) => a.includes(SHELL.pressBack)).length, 1);
  assert.equal(c1.adbCalls.filter((a) => a.includes(SHELL.pressHome)).length, 0);

  // 2) 2x Back STILL blank -> falls back to KEYCODE_HOME
  now += 5 * MIN;
  const c2 = makeExec({ uiSeq: [BLANK_SPINNER, BLANK_SPINNER, BLANK_SPINNER] });
  const r2 = await c2.exec.execute('phone.escape_stuck_screen', { device_id: REDMI }, { code: 'STUCK_LOADING_SCREEN', by: 'rule' });
  assert.equal(r2.ok, true);
  assert.equal(r2.escaped, true);
  assert.equal(r2.method, 'home');
  assert.equal(c2.adbCalls.filter((a) => a.includes(SHELL.pressBack)).length, 2);
  assert.equal(c2.adbCalls.filter((a) => a.includes(SHELL.pressHome)).length, 1);

  // 3) Already healthy feed -> noop (0 Back/Home presses)
  now += 5 * MIN;
  const c3 = makeExec({
    uiSeq: [HEALTHY_FEED],
    focusWindow: '  mCurrentFocus=Window{1f u0 com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2}',
  });
  const r3 = await c3.exec.execute('phone.escape_stuck_screen', { device_id: REDMI }, { code: 'STUCK_LOADING_SCREEN', by: 'rule' });
  assert.equal(r3.ok, true);
  assert.equal(r3.already_clear, true);
  assert.equal(r3.status, 'noop');
  assert.equal(c3.adbCalls.filter((a) => a.includes(SHELL.pressBack) || a.includes(SHELL.pressHome)).length, 0);

  // 4) Red-Line #1 hard-refuses auth/captcha/restricted screen (UI nodes)
  now += 2 * HOUR;
  const c4 = makeExec({ uiSeq: [[{ package: 'com.xingin.xhs', text: '安全验证' }]] });
  const r4 = await c4.exec.execute('phone.escape_stuck_screen', { device_id: REDMI }, { code: 'STUCK_LOADING_SCREEN', by: 'rule' });
  assert.equal(r4.ok, false);
  assert.equal(r4.status, 'blocked');
  assert.equal(r4.code, 'RED_LINE_AUTH_SCREEN');
  assert.equal(r4.red_line, true);
  assert.equal(c4.adbCalls.filter((a) => a.includes(SHELL.pressBack) || a.includes(SHELL.pressHome)).length, 0);

  // 5) Empty nodes + Vision says login_wall -> Red-Line #1 hard-refusal!
  now += 2 * HOUR;
  const c5 = makeExec({
    uiSeq: [[]],
    inspectImpl: async () => ({ status: 'ok', screen_class: 'login_wall', subject: 'own_account', confidence: 0.96 }),
  });
  const r5 = await c5.exec.execute('phone.escape_stuck_screen', { device_id: REDMI }, { code: 'CAPTURE_FAILED', by: 'qwen4' });
  assert.equal(r5.ok, false);
  assert.equal(r5.status, 'blocked');
  assert.equal(r5.code, 'RED_LINE_AUTH_SCREEN');
  assert.equal(c5.adbCalls.filter((a) => a.includes(SHELL.pressBack) || a.includes(SHELL.pressHome)).length, 0);
});

test('Fix 2b: Tier-0 auto-triggers phone.escape_stuck_screen, Tier-1 exposes tool with Vision guard, and canary escapes spinner first', async (t) => {
  const dir = mkTempDir(t);
  let now = Date.parse('2026-12-26T17:00:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: REDMI_SERIAL, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const brain = openEpisodes({ runtime: dir, now: () => now });
  t.after(() => brain.close());

  const adbCalls = [];
  const callOrder = [];
  let uiStep = 0;
  let uiSeq = [BLANK_SPINNER, HEALTHY_FEED];

  const healer = new PlaybookExecutor({
    runtime: dir,
    env: {},
    db: store.db,
    now: () => now,
    sleep: async () => {},
    brain: () => brain,
    episodeBase: () => ({}),
    onTrip: () => {},
    api: async (route, body) => {
      if (route === '/v1/device-leases') return { ok: true, body: { lease: { device_id: body.device_id, token: 'l2', generation: 1 } } };
      if (/\/recover$/.test(route) && body.canary_verified) {
        store.clearPlatformFault(REDMI, { platform: body.platform, setReady: true, clearQuarantine: true, reason: body.reason, confirmation: 'operator', by: body.by });
        return { ok: true, body: { recovered: true } };
      }
      return { ok: true, body: {} };
    },
    adb: async (args) => {
      adbCalls.push(args);
      if (args.includes(SHELL.pressBack)) callOrder.push('back');
      if (args.includes(SHELL.topWindowRead)) return '  mCurrentFocus=Window{1f u0 com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity}';
      return '';
    },
    screen: () => ({ ui: async () => uiSeq[Math.min(uiStep++, uiSeq.length - 1)] }),
    canaryProbe: async () => {
      callOrder.push('canary');
      return { ok: true, api_ok: true, http_status: 200 };
    },
  });

  // 1) health_snapshot captures foreground_activity & Tier-0 auto-triggers phone.escape_stuck_screen
  const snap = buildHealthSnapshot({
    db: store.db,
    runtime: dir,
    env: {},
    foregroundActivity: () => 'com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity',
  }, now);
  const redmiSnap = snap.devices.find((d) => d.id === REDMI);
  assert.equal(redmiSnap.display.foreground_activity, 'com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity');

  const tier0Calls = [];
  const tier0Ctx = {
    db: store.db,
    healer,
    brain: () => brain,
    now: () => now,
    steps: { holdCollectors: async () => {}, cleanSession: async () => {}, followPower: async () => {}, careForWifi: async () => {}, savePower: async () => {}, coverFor: async () => {} },
    playbook: async (tool, args, meta) => {
      const r = await healer.execute(tool, args, meta);
      tier0Calls.push({ tool, args, result: r });
      return r;
    },
  };
  await runTier0(tier0Ctx, snap, [], now);
  assert.equal(tier0Calls.length, 1);
  assert.equal(tier0Calls[0].tool, 'phone.escape_stuck_screen');
  assert.equal(tier0Calls[0].result.ok, true);
  assert.equal(tier0Calls[0].result.method, 'back');

  // 2) Tier-1 Qwen4 Brain tool list exposes phone__escape_stuck_screen and checkAction enforces Vision Red-Line #1
  const anomaly = { device_id: REDMI, error_code: 'CAPTURE_TIMEOUT', evidence: [] };
  const offered = toolsFor(tier0Ctx, anomaly, now);
  assert.ok(offered.some((item) => item.function.name === 'phone__escape_stuck_screen'), 'Tier-1 must expose phone.escape_stuck_screen');
  assert.throws(
    () => checkAction(tier0Ctx, { action: { tool: 'phone.escape_stuck_screen', args: { device_id: REDMI } }, code: 'CAPTURE_TIMEOUT' }, { ...anomaly, vision: { screen_class: 'login_wall', subject: 'own_account' } }, offered, now),
    { code: 'RED_LINE_AUTH_SCREEN' },
  );

  // 3) phone.canary_probe_and_restore escapes stuck <3-label spinner BEFORE running canary read
  now += 2 * HOUR;
  uiStep = 0;
  uiSeq = [BLANK_SPINNER, HEALTHY_FEED];
  callOrder.length = 0;
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'XHS_ACCOUNT_RESTRICTED' }), REDMI);
  const rCanary = await healer.execute('phone.canary_probe_and_restore', { device_id: REDMI, platform: 'xiaohongshu' }, { code: 'XHS_ACCOUNT_RESTRICTED', by: 'rule' });
  assert.equal(rCanary.ok, true);
  assert.equal(rCanary.restored, true);
  assert.deepEqual(callOrder, ['back', 'canary'], 'canary_probe_and_restore must escape stuck spinner BEFORE running canary');

  // 4) Tier-0 also triggers from recent device.incident (XHS_ACCOUNT_RESTRICTED + <3 non-auth ui_labels),
  //    and NEVER triggers when incident ui_labels contain auth/risk text or when phone is busy!
  now += 2 * HOUR;
  uiStep = 0;
  uiSeq = [BLANK_SPINNER, HEALTHY_FEED];
  const snapNoFg = buildHealthSnapshot({ db: store.db, runtime: dir, env: {} }, now);
  const authEvents = [{ type: 'device.incident', device_id: REDMI, code: 'XHS_ACCOUNT_RESTRICTED', ui_labels: ['安全限制'], at: now - 1000 }];
  const beforeCount = tier0Calls.length;
  await runTier0(tier0Ctx, snapNoFg, authEvents, now);
  assert.equal(tier0Calls.length, beforeCount, 'must NOT trigger escape_stuck_screen when incident shows real auth/risk text');

  const blankEvents = [{ type: 'device.incident', device_id: REDMI, code: 'XHS_ACCOUNT_RESTRICTED', ui_labels: ['关注'], at: now - 1000 }];
  await runTier0(tier0Ctx, snapNoFg, blankEvents, now);
  assert.equal(tier0Calls.length, beforeCount + 1, 'must trigger escape_stuck_screen on blank non-auth XHS_ACCOUNT_RESTRICTED incident');
  assert.equal(tier0Calls.at(-1).tool, 'phone.escape_stuck_screen');
  assert.equal(tier0Calls.at(-1).result.ok, true);
});

// ============================================================================
// FIX 3: service/post_control_probe.js manualProbeRecover vs passive probe
// ============================================================================

test('Fix 3: manualProbeRecover(confirmed:true) escapes blank ["关注"] spinner via 1x Back; passive probe & auth screen remain 0-tap', async (t) => {
  const dir = mkTempDir(t);
  const contractPath = path.join(dir, 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify({ version: '9.48.0' }));
  const store = new Store(path.join(dir, 'queue.db'));
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: REDMI_SERIAL, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });

  const setFault = (code = 'XHS_ACCOUNT_RESTRICTED') => {
    store.db.prepare("UPDATE devices SET faults=?, health='unavailable' WHERE id=?").run(JSON.stringify({ xiaohongshu: code }), REDMI);
  };

  // 1) confirmed:true on degenerate ["关注"] spinner -> presses Back 1x -> feed appears -> 200 recovered!
  setFault();
  let dumpCount = 0;
  const gatewayExecs = [];
  const probe1 = new PostControlProbe({
    store,
    backDelayMs: 5,
    gateway: {
      execute: async (_lease, cmd) => { gatewayExecs.push(cmd.args); return { stdout: '' }; },
      drain: async () => {},
      forgetReleased: () => {},
    },
    androidProbe: async () => ({ nodes: dumpCount++ === 0 ? BLANK_SPINNER : HEALTHY_FEED }),
  });
  const resRecover = await probe1.manualProbeRecover(REDMI, { platform: 'xiaohongshu', confirmed: true });
  assert.equal(resRecover.status, 200);
  assert.equal(resRecover.body.ok, true);
  assert.equal(resRecover.body.recovered, true);
  assert.equal(dumpCount, 2, 'must re-dump UI after pressing Back');
  assert.equal(gatewayExecs.filter((a) => a.join(' ') === 'shell input keyevent 4').length, 1, 'must press KEYCODE_BACK exactly once');
  assert.deepEqual(store.devices().find((d) => d.id === REDMI).faults, {});

  // 2) confirmed:true on real auth/captcha screen -> NEVER presses Back, returns 409 SCREEN_STILL_BLOCKED
  setFault();
  const authExecs = [];
  const probeAuth = new PostControlProbe({
    store,
    backDelayMs: 5,
    gateway: {
      execute: async (_lease, cmd) => { authExecs.push(cmd.args); return { stdout: '' }; },
      drain: async () => {},
      forgetReleased: () => {},
    },
    androidProbe: async () => ({ nodes: [{ package: 'com.xingin.xhs', text: '安全验证' }] }),
  });
  const resAuth = await probeAuth.manualProbeRecover(REDMI, { platform: 'xiaohongshu', confirmed: true });
  assert.equal(resAuth.status, 409);
  assert.equal(resAuth.body.error.code, 'SCREEN_STILL_BLOCKED');
  assert.equal(authExecs.length, 0, 'must NEVER press Back on auth/captcha screen');

  // 3) confirmed:false (probe-only) on degenerate ["关注"] -> 0-tap read-only
  const probeOnlyExecs = [];
  const probeOnly = new PostControlProbe({
    store,
    backDelayMs: 5,
    gateway: {
      execute: async (_lease, cmd) => { probeOnlyExecs.push(cmd.args); return { stdout: '' }; },
      drain: async () => {},
      forgetReleased: () => {},
    },
    androidProbe: async () => ({ nodes: BLANK_SPINNER }),
  });
  const resOnly = await probeOnly.manualProbeRecover(REDMI, { platform: 'xiaohongshu', confirmed: false });
  assert.equal(resOnly.status, 200);
  assert.equal(resOnly.body.recovered, false);
  assert.equal(probeOnlyExecs.length, 0, 'confirmed:false must stay strictly 0-tap');

  // 4) Passive lease_release probe (schedulePostControl) on degenerate ["关注"] -> strictly 0-tap read-only
  setFault('VERIFICATION_REQUIRED');
  const passiveExecs = [];
  const probePassive = new PostControlProbe({
    store,
    backDelayMs: 5,
    gateway: {
      execute: async (_lease, cmd) => { passiveExecs.push(cmd.args); return { stdout: '' }; },
      drain: async () => {},
      forgetReleased: () => {},
    },
    androidProbe: async () => ({ nodes: BLANK_SPINNER }),
  });
  const ev = await probePassive.schedulePostControl(REDMI, { trigger: 'lease_release', hadUserInput: true });
  assert.equal(ev.action_taken, 'probe_failed');
  assert.equal(passiveExecs.length, 0, 'passive lease_release probe must remain 100% 0-tap read-only');

  // 5) Degenerate dump with duplicate/punctuation labels (meaningfulUiLabels < 3) still escapes on confirmed:true
  setFault();
  let dupStep = 0;
  const dupExecs = [];
  const probeDup = new PostControlProbe({
    store,
    backDelayMs: 5,
    gateway: {
      execute: async (_lease, cmd) => { dupExecs.push(cmd.args); return { stdout: '' }; },
      drain: async () => {},
      forgetReleased: () => {},
    },
    androidProbe: async () => ({
      nodes: dupStep++ === 0
        ? [
          { package: 'com.xingin.xhs', text: '关注' },
          { package: 'com.xingin.xhs', text: '关注' },
          { package: 'com.xingin.xhs', text: '...' },
        ]
        : HEALTHY_FEED,
    }),
  });
  const resDup = await probeDup.manualProbeRecover(REDMI, { platform: 'xiaohongshu', confirmed: true });
  assert.equal(resDup.status, 200);
  assert.equal(resDup.body.recovered, true);
  assert.equal(dupExecs.filter((a) => a.join(' ') === 'shell input keyevent 4').length, 1);
});

// ============================================================================
// QA REMEDIATION TESTS: MIUI root input, device_telemetry foreground_activity,
// 15s noop storm prevention, and consumer XHS/Home-feed boundary guards
// ============================================================================

test('QA Fix 1: MIUI CRAWLER_ROOT_INPUT_SERIALS uses su -c keyevent, and non-root falls back on INJECT_EVENTS', async (t) => {
  assert.equal(SHELL.pressBackRoot, "su -c 'input keyevent 4'");
  assert.equal(SHELL.pressHomeRoot, "su -c 'input keyevent KEYCODE_HOME'");
  assert.doesNotThrow(() => assertAdb(REDMI_SERIAL, ['shell', SHELL.pressBackRoot]));
  assert.doesNotThrow(() => assertAdb(REDMI_SERIAL, ['shell', SHELL.pressHomeRoot]));

  const dir = mkTempDir(t);
  let now = Date.parse('2026-12-26T18:00:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: REDMI_SERIAL, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const brain = openEpisodes({ runtime: dir, now: () => now });
  t.after(() => brain.close());

  // 1) Configured in CRAWLER_ROOT_INPUT_SERIALS -> directly calls su -c 'input keyevent 4' & su -c 'input keyevent KEYCODE_HOME'
  const rootCalls = [];
  const rootExec = new PlaybookExecutor({
    runtime: dir,
    env: { CRAWLER_ROOT_INPUT_SERIALS: `${REDMI_SERIAL},other123` },
    db: store.db,
    now: () => now,
    sleep: async () => {},
    brain: () => brain,
    episodeBase: () => ({}),
    onTrip: () => {},
    api: async (route, body) => (route === '/v1/device-leases'
      ? { ok: true, body: { lease: { device_id: body.device_id, token: 'l-root', generation: 1 } } }
      : { ok: true, body: {} }),
    adb: async (args) => {
      rootCalls.push(args);
      if (args.includes(SHELL.topWindowRead)) return '  mCurrentFocus=Window{1f u0 com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity}';
      return '';
    },
    screen: () => ({ ui: async () => BLANK_SPINNER }),
  });
  const rRoot = await rootExec.execute('phone.escape_stuck_screen', { device_id: REDMI }, { code: 'STUCK_LOADING_SCREEN', by: 'rule' });
  assert.equal(rRoot.ok, true);
  assert.equal(rRoot.method, 'home');
  assert.equal(rootCalls.filter((a) => a.includes(SHELL.pressBackRoot)).length, 2, 'must use pressBackRoot directly for CRAWLER_ROOT_INPUT_SERIALS');
  assert.equal(rootCalls.filter((a) => a.includes(SHELL.pressHomeRoot)).length, 1, 'must use pressHomeRoot directly for CRAWLER_ROOT_INPUT_SERIALS');
  assert.equal(rootCalls.filter((a) => a.includes(SHELL.pressBack) || a.includes(SHELL.pressHome)).length, 0);

  // 2) Not in CRAWLER_ROOT_INPUT_SERIALS -> tries non-root first, falls back to pressBackRoot on INJECT_EVENTS SecurityException
  now += 2 * HOUR;
  const fbCalls = [];
  let fbStep = 0;
  const fbExec = new PlaybookExecutor({
    runtime: dir,
    env: { CRAWLER_ROOT_INPUT_SERIALS: '' },
    db: store.db,
    now: () => now,
    sleep: async () => {},
    brain: () => brain,
    episodeBase: () => ({}),
    onTrip: () => {},
    api: async (route, body) => (route === '/v1/device-leases'
      ? { ok: true, body: { lease: { device_id: body.device_id, token: 'l-fb', generation: 1 } } }
      : { ok: true, body: {} }),
    adb: async (args) => {
      fbCalls.push(args);
      if (args.includes(SHELL.topWindowRead)) return '  mCurrentFocus=Window{1f u0 com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity}';
      if (args.includes(SHELL.pressBack)) {
        const err = new Error('java.lang.SecurityException: Injecting input events requires the caller to have INJECT_EVENTS permission');
        err.code = 255;
        throw err;
      }
      return '';
    },
    screen: () => ({ ui: async () => (fbStep++ === 0 ? BLANK_SPINNER : HEALTHY_FEED) }),
  });
  const rFb = await fbExec.execute('phone.escape_stuck_screen', { device_id: REDMI }, { code: 'STUCK_LOADING_SCREEN', by: 'rule' });
  assert.equal(rFb.ok, true);
  assert.equal(rFb.method, 'back');
  assert.equal(fbCalls.filter((a) => a.includes(SHELL.pressBack)).length, 1);
  assert.equal(fbCalls.filter((a) => a.includes(SHELL.pressBackRoot)).length, 1, 'must fall back to pressBackRoot on INJECT_EVENTS');
});

test('QA Fix 2: device_telemetry parseProbe extracts Redmi NoteDetailActivity & OPPO IndexActivityV2 into health_snapshot', (t) => {
  const redmiWin = '  mCurrentFocus=Window{a1b2 u0 com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity}';
  const oppoWin = '  mCurrentFocus=Window{c3d4 u0 com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2}';
  assert.equal(foregroundActivity(redmiWin), 'com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity');
  assert.equal(foregroundActivity(oppoWin), 'com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2');

  const mkProbe = (win) => [
    '  level: 75\n  temperature: 300\n  status: 2\n  USB powered: true',
    '', '1000 0', 'Filesystem 1K-blocks Used Available\n/data 100 50 50', 'MemTotal: 100\nMemAvailable: 50', '86400000',
    'battery/input_suspend=0', 'Wi-Fi is enabled', '0', '100',
    `${win}\nmWakefulness=Awake\n  mKeyguardShowing=false`, '%CPU PID ARGS',
  ].join('\n=====\n');

  const redmiParsed = parseProbe(mkProbe(redmiWin));
  const oppoParsed = parseProbe(mkProbe(oppoWin));
  assert.equal(redmiParsed.display.foreground_activity, 'com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity');
  assert.equal(oppoParsed.display.foreground_activity, 'com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2');

  // Verify buildHealthSnapshot reads display.foreground_activity directly from device-telemetry.json without any stub callback
  const dir = mkTempDir(t);
  const now = Date.parse('2026-12-26T18:30:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: REDMI_SERIAL, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  fs.mkdirSync(path.join(dir, 'watcher'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'watcher', 'device-telemetry.json'), JSON.stringify({
    version: 1,
    collected_at: new Date(now).toISOString(),
    devices: { [REDMI_SERIAL]: { collected_at: new Date(now).toISOString(), connection: 'device', ...redmiParsed } },
  }));
  const snap = buildHealthSnapshot({ db: store.db, runtime: dir, env: {} }, now);
  assert.equal(snap.devices.find((d) => d.id === REDMI).display.foreground_activity, 'com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity');
});

test('QA Fix 3: runTier0 enforces 10m cooldown + watermark so 3 consecutive 15s ticks after noop trigger escape_stuck_screen at most ONCE', async (t) => {
  const dir = mkTempDir(t);
  let now = Date.parse('2026-12-26T19:00:00+08:00');
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: REDMI_SERIAL, capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const brain = openEpisodes({ runtime: dir, now: () => now });
  t.after(() => brain.close());

  // Record a historical <3-label non-auth incident in events AND a probe_failed(UI_DUMP_UNAVAILABLE) event
  store.event(null, 'device.incident', { device_id: REDMI, kind: 'platform_signal', code: 'XHS_ACCOUNT_RESTRICTED', ui_labels: ['关注'] });
  store.event(null, 'device.post_control_probe', { device_id: REDMI, action_taken: 'probe_failed', note: 'UI_DUMP_UNAVAILABLE', ui_labels: [] });

  let escapeInvocations = 0;
  const healer = new PlaybookExecutor({
    runtime: dir,
    env: {},
    db: store.db,
    now: () => now,
    sleep: async () => {},
    brain: () => brain,
    episodeBase: () => ({}),
    onTrip: () => {},
    api: async (route, body) => (route === '/v1/device-leases'
      ? { ok: true, body: { lease: { device_id: body.device_id, token: 'l-noop', generation: 1 } } }
      : { ok: true, body: {} }),
    adb: async (args) => (args.includes(SHELL.topWindowRead)
      ? '  mCurrentFocus=Window{1f u0 com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2}'
      : ''),
    // Already healthy feed -> phone.escape_stuck_screen returns { ok: true, already_clear: true, noop: true }
    screen: () => ({ ui: async () => HEALTHY_FEED }),
  });

  const tier0Ctx = {
    db: store.db,
    healer,
    brain: () => brain,
    state: {},
    now: () => now,
    steps: { holdCollectors: async () => {}, cleanSession: async () => {}, followPower: async () => {}, careForWifi: async () => {}, savePower: async () => {}, coverFor: async () => {} },
    playbook: async (tool, args, meta) => {
      if (tool === 'phone.escape_stuck_screen') escapeInvocations++;
      return healer.execute(tool, args, meta);
    },
  };

  // Even with stale NoteDetailActivity in snapshot AND the historical event in DB:
  // 3 consecutive 15-second ticks must invoke phone.escape_stuck_screen AT MOST ONCE!
  const snapStaleNote = {
    devices: [{
      id: REDMI,
      kind: 'android',
      network: { wifi_enabled: true },
      power: { status: 'charging' },
      display: { foreground_activity: 'com.xingin.xhs/com.xingin.matrix.notedetail.NoteDetailActivity' },
      pacing: { brake_until: null },
    }],
  };
  await runTier0(tier0Ctx, snapStaleNote, [], now);
  now += 15000;
  await runTier0(tier0Ctx, snapStaleNote, [], now);
  now += 15000;
  await runTier0(tier0Ctx, snapStaleNote, [], now);
  assert.equal(escapeInvocations, 1, 'must NOT storm every 15s after noop');

  // Even after 11 minutes when NoteDetailActivity is cleared, the old already-handled incident
  // and UI_DUMP_UNAVAILABLE probe_failed must NOT re-trigger!
  now += 11 * MIN;
  const snapClean = {
    devices: [{
      id: REDMI,
      kind: 'android',
      network: { wifi_enabled: true },
      power: { status: 'charging' },
      display: { foreground_activity: 'com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2' },
      pacing: { brake_until: null },
    }],
  };
  await runTier0(tier0Ctx, snapClean, [], now);
  assert.equal(escapeInvocations, 1, 'old incident watermark + UI_DUMP_UNAVAILABLE filter must prevent re-trigger after cooldown');
});

test('QA Fix 5: escapeStuckDetailScreen skips non-XHS foreground and skips XHS Home feed', async () => {
  const calls1 = [];
  const rNonXhs = await escapeStuckDetailScreen({
    ui: async () => [{ package: 'com.miui.home', text: '小红书' }],
    shell: async (...args) => { calls1.push(args); return ''; },
  }, 'post.detail', { waitMs: 5 });
  assert.equal(rNonXhs.escaped, false);
  assert.equal(rNonXhs.reason, 'not_xhs_foreground');
  assert.equal(calls1.length, 0);

  const calls2 = [];
  const rHomeFeed = await escapeStuckDetailScreen({
    ui: async () => [
      { package: 'com.xingin.xhs', text: '首页' },
      { package: 'com.xingin.xhs', text: '发现' },
      { package: 'com.xingin.xhs', text: '我' },
    ],
    shell: async (...args) => { calls2.push(args); return ''; },
  }, 'post.detail', { waitMs: 5 });
  assert.equal(rHomeFeed.escaped, false);
  assert.equal(rHomeFeed.reason, 'screen_healthy');
  assert.equal(calls2.length, 0);
});

