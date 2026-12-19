'use strict';
// Focused regression suite for:
//  1. Immediate auto-approve for follow (FOLLOW_AUTO_APPROVE kill-switch, DM/Post stay proposed, OPPO 500k+ & guards preserved)
//  2. Strict zero-exception Quiet Hours (23:00-08:30 CST) + overnight-held.json dedup + single daytime wake-up at 08:30 CST
//  3. 2-channel optional FEISHU_INFRA_CHAT_ID routing (never falls back to FEISHU_CHAT_ID) & no @All by default
//  4. 1-per-device captcha/auth dedup across watcher (alerts + incidents) and checkup (fault: + account:)
//  5. Merged audit finding (audit:health) & P1/infra demotions (expired follows, Resolved, QUEUE_DEADLINE, auto-fix, fix drafts, dayRest, model online/switched)
//  6. Unified daily-summary-latest.json snapshot schema & standalone watcher summary disabled by default
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const { DeviceModes } = require('../service/device_modes');
const { WebActivity, loadPlan } = require('../service/web_activity');
const { Watcher } = require('../tools/watcher/watcher');
const { Checkup, gather, auditFindings, isCoveredByWatcherAlert } = require('../tools/watcher/checkup');
const policy = require('../tools/watcher/feishu_policy');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REDMI = 'android:7e9c701e';
const OPPO = 'android:c7dee0b3';
const XHS_WEB = 'web:xhs:default';
const DY_WEB = 'web:douyin:default';
const BILI_WEB = 'web:bili:default';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFeishuFetch({ llmReply = '{"screen":"","cause":"unknown","why":"no facts explain it"}', repairOk = true } = {}) {
  const calls = [];
  const messages = [];
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    calls.push({ url, body });
    if (url.includes('tenant_access_token')) {
      return { ok: true, json: async () => ({ tenant_access_token: 'tok-test' }) };
    }
    if (url.includes('/im/v1/messages')) {
      messages.push({ chat_id: body.receive_id, text: JSON.parse(body.content || '{}').text || '' });
      return { ok: true, json: async () => ({ code: 0 }) };
    }
    if (url.includes('chat/completions')) {
      const userText = body?.messages?.[1]?.content || '';
      if (userText.includes('"findings"')) {
        const parsed = JSON.parse(userText);
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ findings: (parsed.findings || []).map(f => ({ id: f.id, tell: false, why: 'kept for daily summary' })) }) } }],
          }),
        };
      }
      return { ok: true, json: async () => ({ choices: [{ message: { content: llmReply } }] }) };
    }
    if (url.endsWith('/v1/models')) {
      return { ok: true, json: async () => ({ served_model: 'qwen3.8-flash' }) };
    }
    if (url.includes('repair-connection')) {
      return { ok: repairOk, json: async () => ({ health: repairOk ? 'ready' : 'unavailable' }) };
    }
    if (url.includes('/recover')) {
      return { ok: repairOk, json: async () => ({ recovered: repairOk, device: { health: repairOk ? 'ready' : 'unavailable' } }) };
    }
    return { ok: true, json: async () => ({ code: 0 }) };
  };
  return { calls, messages, fetchImpl };
}

test('1. Auto-follow approves immediately with decided_by=auto, kill-switch restores proposed, DM & Post strictly stay proposed, OPPO 500k+ & guards preserved', async (t) => {
  let now = Date.parse('2026-12-19T20:30:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: XHS_WEB, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.modes = new DeviceModes(store);
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  const adapter = { textInput: true, activity: async () => ({ state: 'followed' }) };
  const wa = new WebActivity(store, new Map([[XHS_WEB, adapter], [REDMI, adapter], [OPPO, adapter]]), {
    pacer,
    plan: loadPlan(),
    phoneActivity: true,
    random: () => 0.5,
  });
  t.after(() => wa.close());

  // Default ON: follow is immediately approved with decided=now, decided_by='auto', auto_at=null
  const uid1 = '5a8abefce8ac2b469601e001';
  const f1 = wa.propose('follow', XHS_WEB, { user_id: uid1, nickname: 'kol1' });
  assert.equal(f1.state, 'approved');
  assert.equal(f1.decided, now);
  assert.equal(f1.decided_by, 'auto');
  assert.equal(f1.auto_at, null);

  // Event activity.decided emitted with { activity_id, approved: true, by: 'auto' }
  const decidedEv = store.db.prepare("SELECT payload FROM events WHERE type='activity.decided' ORDER BY seq DESC LIMIT 1").get();
  assert.ok(decidedEv, 'activity.decided event emitted');
  assert.deepEqual(JSON.parse(decidedEv.payload), { activity_id: f1.id, approved: true, by: 'auto' });

  // Duplicate / one-account-per-creator guard preserved
  assert.equal(wa.propose('follow', REDMI, { user_id: uid1, nickname: 'kol1' }).id, f1.id, 'one-account-per-creator guard preserved');

  // OPPO fan_follow_min: 500000 guard preserved (rejects <500k when followers provided, allows >=500k)
  assert.throws(
    () => wa.propose('follow', OPPO, { user_id: '5a8abefce8ac2b469601e002', nickname: 'small', followers: 120000 }),
    { code: 'FOLLOW_MIN_FOLLOWERS_NOT_MET' },
    'OPPO must reject followers < 500000'
  );
  const fOppo = wa.propose('follow', OPPO, { user_id: '5a8abefce8ac2b469601e003', nickname: 'big', followers: 550000 });
  assert.equal(fOppo.state, 'approved');
  assert.equal(fOppo.decided_by, 'auto');

  // STRICT: DM and Post MUST remain 'proposed' and NEVER auto-approve!
  const dm = wa.propose('dm', REDMI, { user_id: uid1, nickname: 'kol1', message: 'Hello there' });
  assert.equal(dm.state, 'proposed', 'DM must stay proposed');
  assert.equal(dm.decided, null);
  assert.equal(dm.decided_by, null);
  assert.equal(dm.auto_at, null);

  const post = wa.propose('post', REDMI, { title: 'Test post', content: 'Body', images: ['/tmp/a.jpg'] });
  assert.equal(post.state, 'proposed', 'Post must stay proposed');
  assert.equal(post.decided, null);
  assert.equal(post.decided_by, null);
  assert.equal(post.auto_at, null);

  // FOLLOW_TTL (48h) still expires unexecuted auto-approved follows
  now += 49 * HOUR;
  wa.due(XHS_WEB, now);
  assert.equal(wa.get(f1.id).state, 'expired');

  // Kill-switch FOLLOW_AUTO_APPROVE=0 (or autoApproveFollow: false) restores 'proposed' + 2h auto_at
  const prevEnv = process.env.FOLLOW_AUTO_APPROVE;
  process.env.FOLLOW_AUTO_APPROVE = '0';
  try {
    const waOff = new WebActivity(store, new Map([[XHS_WEB, adapter]]), { pacer, plan: loadPlan(), random: () => 0.5 });
    t.after(() => waOff.close());
    const fOff = waOff.propose('follow', XHS_WEB, { user_id: '5a8abefce8ac2b469601e004', nickname: 'manual' });
    assert.equal(fOff.state, 'proposed');
    assert.equal(fOff.decided, null);
    assert.equal(fOff.decided_by, null);
    assert.equal(fOff.auto_at, now + 2 * HOUR);
  } finally {
    if (prevEnv === undefined) delete process.env.FOLLOW_AUTO_APPROVE;
    else process.env.FOLLOW_AUTO_APPROVE = prevEnv;
  }
});

test('2. Strict zero-exception Quiet Hours (23:00-08:30 CST) buffers to overnight-held.json and wakes once at 08:30 CST if still active', async (t) => {
  // Pure policy boundary checks in CST (UTC+8)
  assert.equal(policy.isQuietHours(Date.parse('2026-12-19T22:59:00+08:00'), {}), false, '22:59 CST is daytime');
  assert.equal(policy.isQuietHours(Date.parse('2026-12-19T23:00:00+08:00'), {}), true, '23:00 CST starts quiet hours');
  assert.equal(policy.isQuietHours(Date.parse('2026-12-20T03:00:00+08:00'), {}), true, '03:00 CST is quiet');
  assert.equal(policy.isQuietHours(Date.parse('2026-12-20T08:29:00+08:00'), {}), true, '08:29 CST is still quiet');
  assert.equal(policy.isQuietHours(Date.parse('2026-12-20T08:30:00+08:00'), {}), false, '08:30 CST ends quiet hours');
  assert.equal(policy.isQuietHours(Date.parse('2026-12-20T03:00:00+08:00'), { FEISHU_QUIET_HOURS: 'off' }), false, 'off disables quiet hours');

  // End-to-end Watcher: P0 Douyin captcha at 03:00 CST -> 0 Feishu push, 1 deduped overnight-held.json entry,
  // then at 08:30 CST -> 1 daytime P0 push (no repeat at 08:35 CST!)
  const dir = tmpDir(t, 'qh-watcher-');
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  let now = Date.parse('2026-12-20T03:00:00+08:00');
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });
  store.register({ id: BILI_WEB, kind: 'web', capabilities: [{ platform: 'bili', operation: 'profile.posts' }] });

  const { messages, fetchImpl } = makeFeishuFetch();
  const env = { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'main-chat' };
  const w = new Watcher({ runtime, env, now: () => now, fetchImpl });
  t.after(() => w.db.close());

  // Both Douyin and Bili fault at 03:00 CST
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ douyin: 'VERIFICATION_REQUIRED' }), DY_WEB);
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ bili: 'LOGIN_REQUIRED' }), BILI_WEB);

  await w.cycle();
  now += 5 * MIN;
  await w.cycle();
  assert.equal(messages.length, 0, 'ZERO Feishu pushes during 03:00 CST quiet hours');

  const held = JSON.parse(fs.readFileSync(path.join(runtime, 'watcher', 'overnight-held.json'), 'utf8'));
  assert.equal(held.schema, 'overnight_held_v1');
  assert.equal(held.items.length, 2, 'each overnight P0 fault recorded once (deduped across 5m cycles)');
  assert.ok(held.items.every(i => i.tier === 'action' && i.reported_at === null && i.count === 1));
  assert.ok(held.items.every(i => !/[가-힣]/.test(i.text)), 'held text strictly English');

  // Bili clears overnight before 08:30 CST; Douyin remains faulted at 08:30 CST
  store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(BILI_WEB);
  now = Date.parse('2026-12-20T08:30:00+08:00');
  await w.cycle();
  assert.equal(messages.length, 1, 'exactly 1 daytime alert at 08:30 CST for still-active Douyin fault (cleared Bili stays quiet)');
  assert.equal(messages[0].chat_id, 'main-chat');
  assert.match(messages[0].text, /Douyin web.*VERIFICATION_REQUIRED/s);
  assert.ok(!messages[0].text.includes('<at user_id="all">'), 'no @All by default');

  // Next cycle at 08:35 CST: state.alerts prevents double-posting
  now += 5 * MIN;
  await w.cycle();
  assert.equal(messages.length, 1, 'no double-post at 08:35 CST');
});

test('3. 2-channel routing: FEISHU_INFRA_CHAT_ID unset drops P1 cleanly without falling back to FEISHU_CHAT_ID; @All gated by FEISHU_ALLOW_AT_ALL=1', async (t) => {
  assert.equal(policy.resolveChatId('action', { FEISHU_CHAT_ID: 'main' }), 'main');
  assert.equal(policy.resolveChatId('infra', { FEISHU_CHAT_ID: 'main' }), null, 'NEVER fall back to FEISHU_CHAT_ID');
  assert.equal(policy.resolveChatId('infra', { FEISHU_CHAT_ID: 'main', FEISHU_INFRA_CHAT_ID: 'infra' }), 'infra');
  assert.equal(policy.formatFeishuText('Alert', { all: true }, {}), 'Alert', 'no @All by default');
  assert.equal(policy.formatFeishuText('Alert', { all: true }, { FEISHU_ALLOW_AT_ALL: '1' }), '<at user_id="all">All</at>\nAlert');

  // Real Watcher with FEISHU_INFRA_CHAT_ID UNSET
  const dir = tmpDir(t, 'infra-drop-');
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const now = Date.parse('2026-12-19T14:00:00+08:00'); // daytime
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });

  const { messages, fetchImpl } = makeFeishuFetch();
  const w = new Watcher({
    runtime,
    env: { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'main-chat' },
    now: () => now,
    fetchImpl,
  });
  t.after(() => w.db.close());

  const okInfra = await w.feishu('Crawler auto-fix succeeded on Douyin web', { tier: 'infra' });
  assert.equal(okInfra, true, 'returns cleanly without retry storm');
  assert.equal(messages.length, 0, 'P1 infra notice MUST NOT fall back to main-chat');
  assert.match(fs.readFileSync(path.join(runtime, 'watcher', 'journal.md'), 'utf8'), /Crawler auto-fix succeeded/);

  // Same Watcher with FEISHU_INFRA_CHAT_ID SET routes P1 strictly to infra-chat and P0 strictly to main-chat
  w.settings.FEISHU_INFRA_CHAT_ID = 'infra-chat';
  await w.feishu('Fix draft by Qwen 3.8, not live', { tier: 'infra' });
  await w.feishu('Douyin verification needed', { tier: 'action', all: true });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].chat_id, 'infra-chat');
  assert.equal(messages[1].chat_id, 'main-chat');
  assert.ok(!messages[1].text.includes('<at user_id="all">'), '@All still off unless FEISHU_ALLOW_AT_ALL=1');

  w.settings.FEISHU_ALLOW_AT_ALL = '1';
  await w.feishu('Critical canary revert', { tier: 'action', all: true });
  assert.equal(messages.length, 3);
  assert.match(messages[2].text, /^<at user_id="all">All<\/at>\nCritical canary revert$/);
});

test('4. 1-per-device captcha/auth dedup across watcher (alerts + incidents) AND checkup (fault: + account:)', async (t) => {
  const dir = tmpDir(t, 'dedup-4x-');
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  let now = Date.parse('2026-12-19T14:00:00+08:00');
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });
  store.db.prepare("INSERT OR REPLACE INTO accounts(id,platform,device_id,auth_state,created_at,updated_at) VALUES ('acct:douyin','douyin',?,'valid',1,1)").run(DY_WEB);

  const { messages, fetchImpl } = makeFeishuFetch();
  const w = new Watcher({
    runtime,
    env: { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'main-chat' },
    now: () => now,
    fetchImpl,
  });
  t.after(() => w.db.close());
  w.state.model = { up: true, served: 'qwen3.8-flash' };
  w.checkup = new Checkup(w, { units: async () => [], readAudit: () => null });

  // Simulate Douyin hitting VERIFICATION_REQUIRED -> sets devices.faults AND accounts.auth_state='verification_required' AND failed attempt!
  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'dy-v1', platform: 'douyin', operation: 'profile.posts', effort: 'full', targets: [{ user_id: 'MS4wLjABAAAA1' }] });
  const claim = store.claim({ deviceIds: [DY_WEB] });
  now += 5000;
  store.fail(claim, { code: 'VERIFICATION_REQUIRED', scope: 'platform' });

  // Verify checkup.gather() itself deduplicates fault:<device>:<platform> + account:<id> into 1 finding per device
  const gathered = gather(store.db, { now, from: now - 3 * HOUR, units: [] });
  const dyAuthFindings = gathered.findings.filter(f => f.device === DY_WEB && ['device_auth_fault', 'account_auth', 'web_down'].includes(f.kind));
  assert.equal(dyAuthFindings.length, 1, 'checkup.gather emits 1 finding per device, not fault: + account: + web_down');
  assert.equal(dyAuthFindings[0].kind, 'device_auth_fault');

  // Full watcher.cycle() runs incidents + alerts + checkup together -> MUST send EXACTLY ONE P0 alert total!
  await w.cycle();
  assert.equal(messages.length, 1, 'EXACTLY 1 consolidated P0 Feishu alert (no 4x interruption + person-needed + fault + account spam!)');
  assert.equal(messages[0].chat_id, 'main-chat');
  assert.match(messages[0].text, /Crawler watcher alert \(person needed\): Douyin web/);
  assert.match(messages[0].text, /DEVICE_FAULT:VERIFICATION_REQUIRED/);
  assert.match(messages[0].text, /Meaning:/);
  assert.match(messages[0].text, /Facts \(code\):/);
  assert.ok(!messages[0].text.includes('<at user_id="all">'));
  assert.ok(!/[가-힣]/.test(messages[0].text), 'Feishu message strictly English');

  // incidents.jsonl still recorded full evidence
  const incLines = fs.readFileSync(path.join(runtime, 'watcher', 'incidents.jsonl'), 'utf8').trim().split('\n');
  assert.equal(incLines.length, 1);
  assert.equal(JSON.parse(incLines[0]).code, 'VERIFICATION_REQUIRED');

  // Confirm isCoveredByWatcherAlert suppresses duplicate on next 3h checkup cycle too
  assert.equal(isCoveredByWatcherAlert(dyAuthFindings[0], w), true);
  now += 3 * HOUR;
  await w.checkup.cycle(now);
  assert.equal(messages.length, 1, 'checkup never sends a duplicate auth alert while watcher.state.alerts covers that device');
});

test('5. Merged audit:health finding + QUEUE_DEADLINE demoted to infra tier', async (t) => {
  const dir = tmpDir(t, 'audit-qd-');
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const now = Date.parse('2026-12-19T14:00:00+08:00');
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => store.close());

  // Merged audit finding when BOTH ok:false alerts AND qwen stalled are true (including real auditor.py qwen_v2_upgrade_stalled:... alert format)
  const af = auditFindings({
    checked_at: new Date(now - HOUR).toISOString(),
    ok: false,
    alerts: ['cloud_media_health_error', 'qwen_v2_upgrade_stalled:pending=1465,prev=7@2026-12-19T03:00:00Z'],
    qwen_and_crawler: { qwen: { stalled: true, pending_v2_upgrade: 1465, pending_v2_upgrade_prev: 7 } },
  }, now);
  assert.equal(af.length, 1, 'audit:not_ok + audit:qwen_stalled merged into 1 single finding');
  assert.equal(af[0].key, 'audit:health');
  assert.equal(af[0].kind, 'audit_issue');
  assert.match(af[0].what, /cloud_media_health_error/);
  assert.match(af[0].what, /pending_v2_upgrade 1465/);
  assert.ok(!/qwen_v2_upgrade_stalled/.test(af[0].what), 'real qwen_v2_upgrade_stalled string must not repeat Qwen stall text');

  // When qwen_v2_upgrade_stalled is the SOLE alert, kind is qwen_analyzer_stalled with zero ok:false duplication
  const afQwenOnly = auditFindings({
    checked_at: new Date(now - HOUR).toISOString(),
    ok: false,
    alerts: ['qwen_v2_upgrade_stalled:pending=1465,prev=7@2026-12-19T03:00:00Z'],
    qwen_and_crawler: { qwen: { stalled: true, pending_v2_upgrade: 1465, pending_v2_upgrade_prev: 7 } },
  }, now);
  assert.equal(afQwenOnly.length, 1);
  assert.equal(afQwenOnly[0].key, 'audit:health');
  assert.equal(afQwenOnly[0].kind, 'qwen_analyzer_stalled');
  assert.ok(!/ok:false/.test(afQwenOnly[0].what), 'sole qwen stall should not emit redundant ok:false wrapper');
  assert.match(afQwenOnly[0].what, /pending_v2_upgrade 1465/);

  // QUEUE_DEADLINE repeated (6 in 6h) demoted to tier:'infra' -> 0 push to FEISHU_CHAT_ID when FEISHU_INFRA_CHAT_ID unset!
  for (let i = 0; i < 6; i++) {
    store.db.prepare('INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`q${i}`, 'p', `qk${i}`, `qh${i}`, JSON.stringify({ platform: 'xiaohongshu', operation: 'profile.posts', priority: 'normal' }), 'failed', now - 2 * HOUR, now - HOUR, now - 2 * HOUR);
    store.db.prepare('INSERT INTO units(id,request_id,target,state,error) VALUES (?,?,?,?,?)')
      .run(`qu${i}`, `q${i}`, '{}', 'failed', JSON.stringify({ code: 'QUEUE_DEADLINE' }));
  }

  const { messages, fetchImpl } = makeFeishuFetch();
  const w = new Watcher({
    runtime,
    env: { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'main-chat' },
    now: () => now,
    fetchImpl,
  });
  t.after(() => w.db.close());
  w.state.model = { up: false };
  w.checkup = new Checkup(w, { units: async () => [], readAudit: () => null });
  await w.checkup.cycle(now);

  assert.equal(messages.length, 0, 'QUEUE_DEADLINE must NOT push to main FEISHU_CHAT_ID when FEISHU_INFRA_CHAT_ID is unset');
  assert.match(fs.readFileSync(path.join(runtime, 'watcher', 'journal.md'), 'utf8'), /QUEUE_DEADLINE/);
  const snap = JSON.parse(fs.readFileSync(path.join(runtime, 'watcher', 'daily-summary-latest.json'), 'utf8'));
  assert.ok(snap.notes_24h.some(n => /QUEUE_DEADLINE/.test(n)), 'QUEUE_DEADLINE recorded in daily-summary-latest.json notes_24h');
});

test('6. Unified daily-summary-latest.json emits exact agreed schema on checkup & daily rollover', async (t) => {
  const dir = tmpDir(t, 'daily-snap-');
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const now = Date.parse('2026-12-19T09:00:00+08:00');
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => store.close());

  for (const [id, kind, serial, plat] of [
    [REDMI, 'android', '7e9c701e', 'xiaohongshu'],
    [XHS_WEB, 'web', null, 'xiaohongshu'],
    [DY_WEB, 'web', null, 'douyin'],
    [BILI_WEB, 'web', null, 'bili'],
  ]) {
    store.register({ id, kind, serial, capabilities: [{ platform: plat, operation: 'profile.posts' }] });
  }
  store.db.exec('CREATE TABLE IF NOT EXISTS activities(id INTEGER PRIMARY KEY,kind TEXT,device_id TEXT,payload TEXT,state TEXT,note TEXT,created INTEGER,auto_at INTEGER,decided INTEGER,decided_by TEXT,done_at INTEGER,result TEXT)');
  store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,decided,decided_by,done_at) VALUES ('follow',?,'{}','done',?,?, 'auto',?)").run(XHS_WEB, now - 3 * HOUR, now - 3 * HOUR, now - 2 * HOUR);
  store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,decided,decided_by,done_at) VALUES ('follow',?,'{}','failed',?,?, 'auto',?)").run(REDMI, now - 3 * HOUR, now - 3 * HOUR, now - HOUR);
  store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,decided,decided_by) VALUES ('follow',?,'{}','approved',?,?,'auto')").run(XHS_WEB, now - HOUR, now - HOUR);

  const addOk = (devId, plat, n) => {
    for (let i = 0; i < n; i++) {
      store.submit({ schema_version: 'crawler.request.v1', idempotency_key: `${devId}-${i}`, platform: plat, operation: 'profile.posts', targets: [{ user_id: `u${i}` }] });
      const c = store.claim({ deviceIds: [devId] });
      store.commit(c, { done: true });
    }
  };
  addOk(XHS_WEB, 'xiaohongshu', 13);
  addOk(DY_WEB, 'douyin', 5);
  addOk(BILI_WEB, 'bili', 2);

  // One active fault on DY_WEB (duplicated in both devices.faults and accounts)
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ douyin: 'VERIFICATION_REQUIRED' }), DY_WEB);
  store.db.prepare("INSERT OR REPLACE INTO accounts(id,platform,device_id,auth_state,created_at,updated_at) VALUES ('acct:dy','douyin',?,'verification_required',1,1)").run(DY_WEB);

  const { fetchImpl } = makeFeishuFetch();
  const w = new Watcher({
    runtime,
    env: { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'main-chat' },
    now: () => now,
    fetchImpl,
  });
  t.after(() => w.db.close());
  w.append('digests.jsonl', JSON.stringify({ agent: 'crawler', at: now - 2 * HOUR, device: REDMI, self_fix: 'OBSERVER_DETACHED', ok: true, action: 'reconnect' }) + '\n');
  w.append('digests.jsonl', JSON.stringify({ agent: 'crawler', at: now - HOUR, device: DY_WEB, self_fix: 'DOUYIN_READ_FAILED', ok: true, action: 'recover_web' }) + '\n');
  policy.recordOvernightHeld(w.overnightHeldFile, { key: 'alert:dy', source: 'crawler-watcher', tier: 'action', text: 'Douyin captcha held at 03:00' }, now - 6 * HOUR);

  w.checkup = new Checkup(w, { units: async () => [], readAudit: () => null });
  w.state.alerts[DY_WEB] = 'DEVICE_FAULT:VERIFICATION_REQUIRED'; // already alerted -> checkup suppresses duplicate
  await w.checkup.cycle(now);

  const snap = JSON.parse(fs.readFileSync(path.join(runtime, 'watcher', 'daily-summary-latest.json'), 'utf8'));
  assert.equal(snap.schema, 'crawler_daily_summary_v1');
  assert.equal(snap.generated_at, new Date(now).toISOString());
  assert.equal(snap.window_hours, 24);
  assert.equal(snap.reads_24h.total, 20);
  assert.equal(snap.reads_24h.succeeded, 20);
  assert.equal(snap.reads_24h.by_platform.xiaohongshu.total, 13);
  assert.equal(snap.reads_24h.by_platform.douyin.total, 5);
  assert.equal(snap.reads_24h.by_platform.bili.total, 2);
  assert.equal(snap.reads_24h.by_device[XHS_WEB].total, 13);
  assert.equal(snap.platform_share.actual_24h_pct.xiaohongshu, 65);
  assert.equal(snap.platform_share.actual_24h_pct.douyin, 25);
  assert.equal(snap.platform_share.actual_24h_pct.bili, 10);
  assert.equal(snap.auto_follows_24h.completed, 1);
  assert.equal(snap.auto_follows_24h.failed, 1);
  assert.equal(snap.auto_follows_24h.expired, 0);
  assert.equal(snap.auto_follows_24h.pending_approved, 1);
  assert.equal(snap.auto_fixes_24h.total, 2);
  assert.equal(snap.auto_fixes_24h.phone, 1);
  assert.equal(snap.auto_fixes_24h.web, 1);
  assert.equal(snap.active_device_faults.length, 1, 'active_device_faults deduplicated 1 per device');
  assert.equal(snap.active_device_faults[0].device_id, DY_WEB);
  assert.equal(snap.overnight_held_count, 1);
  assert.equal(snap.overnight_held_file, 'overnight-held.json');

  // Verify reported_at written by morning-digest is preserved and drops overnight_held_count to 0
  const heldPath = path.join(runtime, 'watcher', 'overnight-held.json');
  const heldDoc = JSON.parse(fs.readFileSync(heldPath, 'utf8'));
  heldDoc.items[0].reported_at = new Date(now + 30 * MIN).toISOString();
  fs.writeFileSync(heldPath, JSON.stringify(heldDoc, null, 2));
  const snap2 = w.writeDailySummarySnapshot(now + 35 * MIN);
  assert.equal(snap2.overnight_held_count, 0, 'reported overnight items no longer count as unreported');
  // Recording a new overnight event preserves the reported_at on the prior item
  policy.recordOvernightHeld(heldPath, { key: 'alert:dy', source: 'crawler-watcher', tier: 'action', text: 'New overnight alert' }, now + 15 * HOUR);
  const heldAfter = JSON.parse(fs.readFileSync(heldPath, 'utf8'));
  assert.equal(heldAfter.items.length, 2, 'prior reported item preserved; new unreported item added cleanly');
  assert.ok(heldAfter.items[0].reported_at !== null && heldAfter.items[1].reported_at === null);
});

test('7. Android phone captcha (devices.faults + accounts.auth_state + attempt + checkup) also consolidates into strictly 1 P0 English alert', async (t) => {
  const dir = tmpDir(t, 'dedup-android-');
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  let now = Date.parse('2026-12-19T14:00:00+08:00');
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  t.after(() => store.close());
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.db.prepare("INSERT OR REPLACE INTO accounts(id,platform,device_id,auth_state,created_at,updated_at) VALUES ('acct:oppo','xiaohongshu',?,'valid',1,1)").run(OPPO);

  const { messages, fetchImpl } = makeFeishuFetch();
  const w = new Watcher({
    runtime,
    env: { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'main-chat' },
    now: () => now,
    fetchImpl,
  });
  t.after(() => w.db.close());
  w.state.model = { up: true, served: 'qwen3.8-flash' };
  w.checkup = new Checkup(w, { units: async () => [], readAudit: () => null });

  store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'oppo-v1', platform: 'xiaohongshu', operation: 'profile.posts', effort: 'full', targets: [{ user_id: '5a8abefce8ac2b469601e009' }] });
  const claim = store.claim({ deviceIds: [OPPO] });
  now += 5000;
  store.fail(claim, { code: 'LOGIN_OR_VERIFICATION_REQUIRED', scope: 'platform' });

  await w.cycle();
  assert.equal(messages.length, 1, 'Android captcha must emit strictly 1 consolidated P0 Feishu alert');
  assert.match(messages[0].text, /Crawler watcher alert \(person needed\): OPPO/);
  assert.match(messages[0].text, /DEVICE_FAULT:LOGIN_OR_VERIFICATION_REQUIRED/);
  assert.match(messages[0].text, /Meaning:/);
  assert.ok(!messages[0].text.includes('<at user_id="all">'));
  assert.ok(!/[가-힣]/.test(messages[0].text), 'strictly English');

  // Quarantined Android phone with active VERIFICATION_REQUIRED fault ALSO stays strictly 1 consolidated alert (no watcher+incident+checkup duplicate)
  const dir2 = tmpDir(t, 'dedup-android-quar-');
  const runtime2 = path.join(dir2, 'runtime');
  fs.mkdirSync(runtime2, { recursive: true });
  const store2 = new Store(path.join(runtime2, 'queue.db'), { now: () => now });
  t.after(() => store2.close());
  store2.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const f2 = makeFeishuFetch();
  const w2 = new Watcher({
    runtime: runtime2,
    env: { FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec', FEISHU_CHAT_ID: 'main-chat' },
    now: () => now,
    fetchImpl: f2.fetchImpl,
  });
  t.after(() => w2.db.close());
  w2.state.model = { up: true, served: 'qwen3.8-flash' };
  w2.checkup = new Checkup(w2, { units: async () => [], readAudit: () => null });
  store2.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'redmi-q1', platform: 'xiaohongshu', operation: 'profile.posts', effort: 'full', targets: [{ user_id: '5a8abefce8ac2b469601e010' }] });
  const c2 = store2.claim({ deviceIds: [REDMI] });
  now += 5000;
  store2.fail(c2, { code: 'VERIFICATION_REQUIRED', scope: 'platform' });
  store2.db.prepare('UPDATE devices SET quarantined=1 WHERE id=?').run(REDMI);
  await w2.cycle();
  assert.equal(f2.messages.length, 1, 'quarantined Android phone with auth fault must still emit strictly 1 consolidated P0 alert');
  assert.match(f2.messages[0].text, /Crawler watcher alert \(person needed\): Redmi/);
  assert.match(f2.messages[0].text, /DEVICE_FAULT:VERIFICATION_REQUIRED/);
  assert.equal(w2.state.alerts[REDMI], 'DEVICE_FAULT:VERIFICATION_REQUIRED');
});
