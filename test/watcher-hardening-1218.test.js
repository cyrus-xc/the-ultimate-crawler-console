'use strict';
// 12-18 watcher hardening: full Zone-1 lessons in model context, valid-JSON weekly
// reflection payload, faulted-platform share renormalization, pacing.json sleep hours,
// Resolved lines for fault keys, lessons.md lock, and new checkup findings
// (QUEUE_DEADLINE, unified audit, helper units, rulab timer gating).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const playbook = require('../tools/watcher/playbook');
const reflection = require('../tools/watcher/reflection');
const bp = require('../tools/watcher/behavior_planner');
const ck = require('../tools/watcher/checkup');

const HOUR = 3600000;
const REDMI = 'android:7e9c701e', OPPO = 'android:c7dee0b3';
const XHS_WEB = 'web:xhs:default', DY_WEB = 'web:douyin:default', BILI_WEB = 'web:bili:default';

const tmpDir = (t, prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function lessonsFixture(zone1Count = 22) {
  const rules = [];
  for (let i = 1; i <= zone1Count; i++) {
    rules.push(`- [2026-12-${String(10 + (i % 9)).padStart(2, '0')}] [rule-${i}] Permanent guardrail number ${i}: ${'keep the fleet within code-enforced caps and never bypass human verification screens; '.repeat(4).trim()} END-${i}`);
  }
  const zone2 = [
    '## Weekly Auto-Curated Lessons',
    '<!-- Last curated: 2026-12-17T23:19 -->',
    '- [2026-12-17] (XHS_NOTE_IDS_ALTERED) Discard the altered note list and rest the device. W2-1',
    '- [2026-12-17] (VERIFICATION_REQUIRED) Escalate to human verification and resume only after the slider. W2-2',
    '- [2026-12-17] (web:douyin:default) Treat repeated account_auth findings as one persistent condition. W2-3',
    '- [2026-12-17] (CRAWLER_TIMEOUT) Apply bounded WEB_SELF_FIX auto-recovery for transient faults. W2-4',
    '- [2026-12-17] (APP_MAIN_PROCESS_MISMATCH) Reconnect the device when the main process mismatches. W2-5',
  ];
  return ['# Crawler Watcher & Fix-Draft Lessons Learned', '', '> Live-loaded into Qwen prompts.', '', ...rules, '', ...zone2, ''].join('\n');
}

test('loadContext always passes every Zone-1 permanent rule to the model, then the newest Zone-2 lines', (t) => {
  const runtime = tmpDir(t, 'lessons-');
  fs.mkdirSync(path.join(runtime, 'watcher'), { recursive: true });
  const raw = lessonsFixture(22);
  assert.ok(raw.length > 8000, 'fixture is as large as the live lessons.md (~8.6k chars)');
  fs.writeFileSync(path.join(runtime, 'watcher', 'lessons.md'), raw);
  const ctx = playbook.loadContext({ runtime, playbookPath: path.join(runtime, 'missing.md') });
  for (let i = 1; i <= 22; i++) assert.ok(ctx.includes(`END-${i}`), `Zone-1 rule ${i} reaches the model in full`);
  for (let i = 1; i <= 5; i++) assert.ok(ctx.includes(`W2-${i}`), `Zone-2 line ${i} fits the default budget`);
  // The pre-12-18 tail slice (3,200 chars) kept only the last few Zone-1 rules.
  const legacyTail = raw.slice(-3200);
  assert.ok(!legacyTail.includes('END-1 ') && !legacyTail.includes('[rule-1]'), 'old tail-slice dropped the first rules (regression guard)');

  // A tight budget never cuts Zone 1; Zone 2 keeps its header and the newest lines.
  const tight = playbook.loadContext({ runtime, playbookPath: path.join(runtime, 'missing.md'), maxLessons: 3200 });
  for (let i = 1; i <= 22; i++) assert.ok(tight.includes(`END-${i}`), `Zone-1 rule ${i} survives a 3,200-char budget`);
  assert.ok(tight.includes(playbook.CURATED_HEADER));
  assert.ok(tight.includes('W2-5'), 'newest weekly line kept');
});

test('lessons.md writers use a lockfile and unique tmp files: a held lock blocks, a stale one is taken over', (t) => {
  const runtime = tmpDir(t, 'lessons-lock-');
  const dir = path.join(runtime, 'watcher');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'lessons.md');
  fs.writeFileSync(file, lessonsFixture(3));
  const release = playbook.acquireLock(file);
  assert.ok(release, 'lock taken');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(playbook.appendLesson(runtime, { at: '2026-12-18T12:00Z', scope: 'teacher', rule: 'Blocked while locked' }, { waitMs: 40 }), false);
  const cur = playbook.curateWeeklyLessons(runtime, { bullets: [{ scope: 'x', rule: 'blocked curation' }], at: '2026-12-18T12:00Z' }, { waitMs: 40 });
  assert.equal(cur.locked, true);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'nothing written while another writer holds the lock');
  release();

  assert.equal(playbook.appendLesson(runtime, { at: '2026-12-18T12:01Z', scope: 'teacher', rule: 'First rule' }), true);
  assert.equal(playbook.appendLesson(runtime, { at: '2026-12-18T12:02Z', scope: 'teacher', rule: 'Second rule' }), true);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('First rule') && text.includes('Second rule'), 'sequential writers lose nothing');
  assert.ok(text.indexOf('Second rule') < text.indexOf(playbook.CURATED_HEADER), 'still Zone 1');

  // A crashed writer's lock (older than 30 s) does not block forever.
  fs.writeFileSync(file + '.lock', '99999');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file + '.lock', old, old);
  assert.equal(playbook.appendLesson(runtime, { at: '2026-12-18T12:03Z', scope: 'teacher', rule: 'After stale lock' }), true);
  assert.ok(fs.readFileSync(file, 'utf8').includes('After stale lock'));
  const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp') || n.endsWith('.lock'));
  assert.deepEqual(leftovers, [], 'no tmp or lock files left behind');
});

function liveSizedSummary() {
  const drafts = [];
  for (let i = 0; i < 10; i++) {
    drafts.push({ id: `2026-12-1${i}T0${i}-00-00-fix-${i}`, device: i % 2 ? REDMI : XHS_WEB, failure: i % 3 ? 'OBSERVER_DETACHED' : 'CRAWLER_TIMEOUT', op: 'profile.posts', status: 'draft', tier: 2, deploy_status: null,
      cause: `The observer detached while the profile walk was waiting on the note list ${i}; the adapter retried and the page never settled within the budget window.`.slice(0, 140),
      missing: null });
  }
  return {
    window_days: 7,
    operator_decisions: 18,
    operator_breakdown: { [`${REDMI}:OBSERVER_DETACHED:reconnect`]: 7, [`${OPPO}:VERIFICATION_REQUIRED:none`]: 3, [`${XHS_WEB}:CRAWLER_TIMEOUT:web_self_fix`]: 6, [`${DY_WEB}:VERIFICATION_REQUIRED:none`]: 1, [`${BILI_WEB}:RATE_LIMITED:wait`]: 1 },
    checkup_runs: 30,
    checkup_findings: { [`${OPPO}:device_auth_fault:none`]: 4, [`${DY_WEB}:device_auth_fault:none`]: 12, 'fleet:job_failed:none': 1, 'fleet:orchestrator_ingest_broken:none': 1, [`${REDMI}:repeated_failure:OBSERVER_DETACHED`]: 2 },
    incidents: [
      { device: OPPO, code: 'VERIFICATION_REQUIRED', meaning: 'The platform asked for a human verification step before reading on.', cause: 'unknown' },
      { device: REDMI, code: 'XHS_NOTE_IDS_ALTERED', meaning: 'XHS changed the note ids between the list and the detail read.', cause: 'platform trust signal' },
      { device: XHS_WEB, code: 'CRAWLER_TIMEOUT', meaning: 'The web read did not finish in time.', cause: 'transient' },
    ],
    fix_drafts: drafts,
  };
}

test('weekly reflection sends the model valid JSON under budget, trimming structurally instead of slicing', async (t) => {
  const summary = liveSizedSummary();
  const full = JSON.stringify(summary);
  assert.ok(full.length > 4000 && full.length < 4600, `live-sized summary (${full.length} chars, live was 4,194)`);
  const legacy = full.slice(0, 3200);
  assert.throws(() => JSON.parse(legacy), 'pre-12-18 slice handed the model broken JSON');

  const out = reflection.fitSummaryJson(summary, 3200);
  assert.ok(out.length <= 3200, `fits (${out.length})`);
  const parsed = JSON.parse(out);
  assert.ok(parsed._trimmed, 'tells the model what was trimmed');
  assert.ok(Array.isArray(parsed.fix_drafts) && parsed.fix_drafts.length >= 1, 'newest fix drafts kept');
  assert.equal(parsed.fix_drafts.at(-1).id, summary.fix_drafts.at(-1).id, 'oldest dropped first');
  assert.equal(parsed.incidents.length, 3, 'incidents kept while fix drafts are larger');
  assert.equal(reflection.fitSummaryJson({ window_days: 7, incidents: [] }, 3200), JSON.stringify({ window_days: 7, incidents: [] }), 'small summary untouched');
  for (const budget of [200, 900, 1500]) assert.doesNotThrow(() => JSON.parse(reflection.fitSummaryJson(summary, budget)), `valid JSON at ${budget}`);

  // End to end: runWeeklyReflection hands ask() parseable JSON.
  const runtime = tmpDir(t, 'reflect-');
  const wdir = path.join(runtime, 'watcher');
  fs.mkdirSync(wdir, { recursive: true });
  const now = Date.parse('2026-12-18T12:00:00Z');
  const lines = [];
  for (let i = 0; i < 30; i++) lines.push(JSON.stringify({ at: now - i * HOUR, device: REDMI, facts: { failure: `CODE_${i}` }, decision: { action: 'reconnect' } }));
  fs.writeFileSync(path.join(wdir, 'operator.jsonl'), lines.join('\n') + '\n');
  const inc = [];
  for (let i = 0; i < 20; i++) inc.push(JSON.stringify({ at: now - i * HOUR, device: OPPO, code: 'VERIFICATION_REQUIRED', facts: { meaning: 'x'.repeat(200) }, analysis: { cause: 'unknown' } }));
  fs.writeFileSync(path.join(wdir, 'incidents.jsonl'), inc.join('\n') + '\n');
  let userPayload = null;
  await reflection.runWeeklyReflection({ runtime, nowMs: now, force: true, ask: async (_s, u) => { userPayload = u; return '{"summary_en":"ok","lessons":[]}'; } });
  assert.ok(userPayload && userPayload.length <= reflection.MAX_SUMMARY_CHARS);
  assert.doesNotThrow(() => JSON.parse(userPayload));
});

test('a platform whose every device waits for verification leaves the split: XHS 86.7 / Bili 13.3, no false OVER_TARGET', () => {
  const store = new Store(':memory:');
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: XHS_WEB, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });
  store.register({ id: BILI_WEB, kind: 'web', capabilities: [{ platform: 'bili', operation: 'profile.posts' }] });
  const setFault = (id, faults) => store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify(faults), id);
  setFault(DY_WEB, { douyin: 'VERIFICATION_REQUIRED' });
  setFault(OPPO, { xiaohongshu: 'VERIFICATION_REQUIRED' });

  // Redmi still reads XHS, so only Douyin leaves the split.
  assert.deepEqual(bp.collectFaultedPlatforms(store.db), ['douyin']);
  const fleetShare = { excluded_platforms: ['douyin'], actual_24h: { core_total: 300, counts: { xiaohongshu: 224, douyin: 0, bili: 76 }, pct: { xiaohongshu: 74.7, douyin: 0, bili: 25.3 } } };
  const xhs = bp.computeShareStatus('xiaohongshu', fleetShare);
  assert.equal(xhs.target_pct, 80.8);
  assert.notEqual(xhs.status, 'OVER_TARGET', 'XHS is not braked for Douyin being down');
  assert.equal(bp.computeShareStatus('bili', fleetShare).target_pct, 19.2);
  assert.equal(bp.computeShareStatus('douyin', fleetShare), null, 'excluded platform gets no share status');
  // Pre-12-18 semantics at the same numbers: 74.7 vs 65 sat 0.3 pp from the brake; at 75.0 it braked.
  assert.equal(bp.computeShareStatus('xiaohongshu', { actual_24h: { core_total: 300, counts: { xiaohongshu: 225, douyin: 0, bili: 75 }, pct: { xiaohongshu: 75, douyin: 0, bili: 25 } } }).status, 'INDEPENDENT_CEILING');
  assert.notEqual(bp.computeShareStatus('xiaohongshu', { ...fleetShare, actual_24h: { core_total: 300, counts: { xiaohongshu: 225, douyin: 0, bili: 75 }, pct: {} } }).status, 'OVER_TARGET');

  // All XHS devices down too -> XHS also excluded; quarantined counts as down.
  store.db.prepare('UPDATE devices SET quarantined=1 WHERE id=?').run(REDMI);
  setFault(XHS_WEB, { xiaohongshu: 'LOGIN_REQUIRED' });
  assert.deepEqual(bp.collectFaultedPlatforms(store.db), ['douyin', 'xiaohongshu']);
  assert.deepEqual(bp.effectiveTargets(['douyin', 'xiaohongshu']), { xiaohongshu: 0, douyin: 0, bili: 100 });

  // Resume restores the 65/25/10 split automatically.
  store.db.prepare("UPDATE devices SET quarantined=0, faults='{}'").run();
  assert.deepEqual(bp.collectFaultedPlatforms(store.db), []);
  const fs2 = bp.collectFleetShare(store.db, Date.now());
  assert.deepEqual(fs2.excluded_platforms, []);
  assert.deepEqual(fs2.effective_target_pct, { xiaohongshu: 63, douyin: 22, bili: 15 });
  store.close();
});

test('planDailyRhythm: Douyin verification wait renormalizes XHS target and the cap is not moderated; sleep hours come from pacing.json', async (t) => {
  const dir = tmpDir(t, 'rhythm-');
  const now = Date.parse('2026-12-18T20:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: XHS_WEB, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });
  store.register({ id: BILI_WEB, kind: 'web', capabilities: [{ platform: 'bili', operation: 'profile.posts' }] });
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ douyin: 'VERIFICATION_REQUIRED' }), DY_WEB);
  let n = 0;
  const attempt = (dev) => {
    const i = ++n;
    store.db.prepare('INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)').run(`r${i}`, 'p', `k${i}`, `h${i}`, '{}', 'succeeded', now - HOUR, now - HOUR, now - HOUR);
    store.db.prepare('INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)').run(`u${i}`, `r${i}`, '{}', 'succeeded');
    store.db.prepare('INSERT INTO attempts(id,unit_id,device_id,state,started,finished) VALUES (?,?,?,?,?,?)').run(`a${i}`, `u${i}`, dev, 'succeeded', now - HOUR, now - HOUR + 1000);
  };
  for (let i = 0; i < 12; i++) attempt(REDMI);
  for (let i = 0; i < 12; i++) attempt(XHS_WEB);
  for (let i = 0; i < 6; i++) attempt(BILI_WEB);   // XHS 80% / Bili 20%: old rule braked XHS (+15 pp)

  const pacingCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'pacing.json'), 'utf8'));
  const sleepMap = bp.phoneSleepHours(pacingCfg);
  assert.deepEqual(sleepMap[REDMI], [5, 6, 7, 8, 9]);
  assert.deepEqual(sleepMap[OPPO], [23, 0, 1, 2, 3, 4]);
  const custom = bp.phoneSleepHours({ human_v1: { android: { sleep: { [REDMI]: ['01:00', '06:00'], [OPPO]: ['bad'] } } } });
  assert.deepEqual(custom[REDMI], [1, 2, 3, 4, 5], 'pacing.json window wins');
  assert.deepEqual(custom[OPPO], bp.PHONE_SLEEP_HOURS[OPPO], 'invalid window falls back');
  assert.deepEqual(bp.phoneSleepHours(null), bp.PHONE_SLEEP_HOURS);

  const bounds = bp.boundsForDevice(pacingCfg, XHS_WEB, null);
  let payload = null;
  const res = await bp.planDailyRhythm({
    db: store.db, pacingCfg, now, deviceIds: [XHS_WEB, REDMI], outFile: path.join(dir, 'rhythm-plan.json'),
    ask: async (_sys, usr) => {
      payload = JSON.parse(usr);
      return JSON.stringify({
        [XHS_WEB]: { daily_cap: bounds.daily_max, peak_hours: [10, 16], quiet_hours: [4], burst_style: 'medium_casual', gap_multiplier: 1.0, friction_prebrake: false, reason: 'clean' },
        [REDMI]: { daily_cap: 120, peak_hours: [12, 21], quiet_hours: [15], burst_style: 'medium_casual', gap_multiplier: 1.0, friction_prebrake: false, reason: 'clean' },
      });
    },
  });
  assert.deepEqual(payload.fleet_share.excluded_platforms, ['douyin']);
  const xhsDev = payload.devices.find((d) => d.device_id === XHS_WEB);
  assert.equal(xhsDev.share_status.target_pct, 80.8);
  assert.equal(xhsDev.share_status.status, 'INDEPENDENT_CEILING');
  const redmiDev = payload.devices.find((d) => d.device_id === REDMI);
  assert.deepEqual(redmiDev.sleep_hours, sleepMap[REDMI]);
  const xhsPlan = res.planned.find((p) => p.device_id === XHS_WEB);
  assert.equal(xhsPlan.daily_cap, bounds.daily_max, 'no OVER_TARGET moderation while Douyin waits for a human');
  store.close();
});

function mockWatcher(store, sent, asked = []) {
  return {
    db: store.db, state: { model: { up: true, served: 'qwen' } }, modelName: 'Qwen',
    ask: async (_s, u) => { const q = JSON.parse(u); asked.push(q); return JSON.stringify({ findings: q.findings.map((f) => ({ id: f.id, tell: false, why: 'quiet' })) }); },
    feishu: async (msg) => { sent.push(msg); return true; },
    codeAsked: () => false, codeRequest: () => {}, append: () => {}, journal: () => {},
  };
}

test('Resolved line carries live stats for fault:<device>:<platform> keys', async () => {
  let now = Date.parse('2026-12-18T18:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: DY_WEB, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });
  store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ douyin: 'VERIFICATION_REQUIRED' }), DY_WEB);
  const sent = [];
  const checkup = new ck.Checkup(mockWatcher(store, sent), { units: async () => [], readAudit: () => null });
  await checkup.cycle(now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Douyin web \(douyin\) has active fault VERIFICATION_REQUIRED/);
  assert.equal(ck.deviceOfKey(`fault:${DY_WEB}:douyin`), DY_WEB);

  now += 3 * HOUR;
  store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(DY_WEB);
  for (let i = 0; i < 2; i++) {
    store.db.prepare('INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)').run(`r${i}`, 'p', `k${i}`, `h${i}`, JSON.stringify({ platform: 'douyin', operation: 'profile.posts' }), 'succeeded', now - 9000, now - 5000, now - 9000);
    store.db.prepare('INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)').run(`u${i}`, `r${i}`, '{}', 'succeeded');
    store.db.prepare('INSERT INTO attempts(id,unit_id,device_id,state,started,finished) VALUES (?,?,?,?,?,?)').run(`a${i}`, `u${i}`, DY_WEB, 'succeeded', now - 8000, now - 4000);
  }
  await checkup.cycle(now);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /- Resolved \(now ready, 2\/2 reads ok in last 3 h\): previous alert cleared — Douyin web \(douyin\) has active fault/);
  store.close();
});

function insertDeadline(store, i, now, { platform = 'xiaohongshu', op = 'profile.posts', priority = 'normal', updated = now - HOUR } = {}) {
  store.db.prepare('INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`qd${i}`, 'p', `qd-k${i}`, `qd-h${i}`, JSON.stringify({ platform, operation: op, priority }), 'failed', updated - 1800000, updated, updated - 1800000);
  store.db.prepare('INSERT INTO units(id,request_id,target,state,error) VALUES (?,?,?,?,?)').run(`qdu${i}`, `qd${i}`, '{}', 'failed', JSON.stringify({ code: 'QUEUE_DEADLINE' }));
}

test('repeated QUEUE_DEADLINE in 6 h is one lasting must finding per platform; below the threshold or older is ignored', async () => {
  const now = Date.parse('2026-12-18T19:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  for (let i = 0; i < 5; i++) insertDeadline(store, i, now);
  insertDeadline(store, 50, now, { updated: now - 7 * HOUR });
  assert.deepEqual(ck.queueDeadlineFindings(store.db, now), [], '5 in 6 h stays quiet (default threshold 6)');
  insertDeadline(store, 5, now, { op: 'post.detail', priority: 'campaign' });
  const [f] = ck.queueDeadlineFindings(store.db, now);
  assert.equal(f.key, 'queue_deadline:xiaohongshu');
  assert.equal(f.must, true); assert.equal(f.lasting, true);
  assert.equal(f.numbers.queue_deadline_6h, 6);
  assert.match(f.what, /profile\.posts\/normal×5, post\.detail\/campaign×1/);
  assert.equal(ck.queueDeadlineFindings(store.db, now, 7).length, 0, 'threshold is configurable');

  const sent = [];
  const checkup = new ck.Checkup(mockWatcher(store, sent), { units: async () => [], readAudit: () => null });
  await checkup.cycle(now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /6 xiaohongshu read unit\(s\) expired in the queue \(QUEUE_DEADLINE\)/);
  await checkup.cycle(now + 6 * HOUR);
  assert.equal(sent.length, 2, 'cleared once the units age out of the 6 h window');
  assert.match(sent[1], /Resolved: previous alert cleared — 6 xiaohongshu read unit/);
  store.close();
});

test('unified audit: stale file, non-device alerts, stalled analyzer; device faults alone and missing keys stay quiet', async () => {
  const now = Date.parse('2026-12-18T19:00:00+08:00');
  const fresh = new Date(now - 4 * HOUR).toISOString();
  const deviceOnly = { checked_at: fresh, ok: false, alerts: ['device_fault:android:c7dee0b3:xiaohongshu=VERIFICATION_REQUIRED'], qwen_and_crawler: { qwen: { pending_analysis: 0 } } };
  assert.deepEqual(ck.auditFindings(deviceOnly, now), [], 'device faults are findings of their own; no new keys -> nothing');
  assert.deepEqual(ck.auditFindings(null, now), []);
  const stale = ck.auditFindings({ ...deviceOnly, checked_at: new Date(now - 9 * HOUR).toISOString() }, now);
  assert.deepEqual(stale.map((f) => f.key), ['audit:stale']);
  const notOk = ck.auditFindings({ ...deviceOnly, alerts: [...deviceOnly.alerts, 'cloud_media_health_error'] }, now);
  assert.deepEqual(notOk.map((f) => f.key), ['audit:health']);
  assert.match(notOk[0].what, /cloud_media_health_error/);
  const stalled = ck.auditFindings({ ...deviceOnly, qwen_and_crawler: { qwen: { pending_analysis: 0, pending_detail_ready: 2, pending_v2_upgrade: 1483, pending_v2_upgrade_prev: 1483, stalled: false } } }, now);
  assert.deepEqual(stalled.map((f) => f.key), ['audit:health'], 'not decreasing over the audit interval');
  assert.equal(stalled[0].must, true);
  // Merged finding: both ok:false non-device alerts and qwen stalled collapse into 1 single finding.
  const merged = ck.auditFindings({ ...deviceOnly, alerts: [...deviceOnly.alerts, 'cloud_media_health_error', 'qwen_analyzer_stalled'], qwen_and_crawler: { qwen: { pending_v2_upgrade: 1483, pending_v2_upgrade_prev: 1483, stalled: true } } }, now);
  assert.deepEqual(merged.map((f) => f.key), ['audit:health']);
  assert.match(merged[0].what, /cloud_media_health_error/);
  assert.match(merged[0].what, /pending_v2_upgrade 1483/);
  assert.deepEqual(ck.auditFindings({ ...deviceOnly, qwen_and_crawler: { qwen: { pending_v2_upgrade: 1200, pending_v2_upgrade_prev: 1483 } } }, now), [], 'draining backlog is fine');
  assert.deepEqual(ck.auditFindings({ ...deviceOnly, qwen_and_crawler: { qwen: { stalled: true } } }, now).map((f) => f.key), ['audit:health']);
  assert.deepEqual(ck.auditFindings({ ...deviceOnly, qwen_and_crawler: { qwen: { pending_v2_upgrade: 0, pending_v2_upgrade_prev: 0 } } }, now), [], 'empty backlog is not stalled');

  // Through the Checkup with an injected reader: told once, as must.
  const store = new Store(':memory:', { now: () => now });
  const sent = [];
  const checkup = new ck.Checkup(mockWatcher(store, sent), { units: async () => [], readAudit: () => ({ ...deviceOnly, qwen_and_crawler: { qwen: { stalled: true, pending_v2_upgrade: 1483, pending_v2_upgrade_prev: 1483 } } }) });
  await checkup.cycle(now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Qwen KOL analyzer is not working through its backlog: pending_v2_upgrade 1483/);
  // Default reader is off under node --test so the real hpc audit never leaks into fixtures.
  assert.equal(new ck.Checkup(mockWatcher(store, [])).readAudit(), null);
  // readAuditFile parses and stamps mtime; a broken file reads as null.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(deviceOnly));
    fs.writeFileSync(path.join(dir, 'b.json'), '{broken');
    assert.ok(ck.readAuditFile(path.join(dir, 'a.json'))._mtimeMs > 0);
    assert.equal(ck.readAuditFile(path.join(dir, 'b.json')), null);
    assert.equal(ck.readAuditFile(path.join(dir, 'missing.json')), null);
    assert.equal(ck.readAuditFile(null), null, 'unset path = feature off');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  store.close();
});

test('helper units: campaign/cover failures are lasting must findings, quickshell only reaches the daily summary, rulab only while its timer is enabled', async () => {
  const now = Date.parse('2026-12-18T19:00:00+08:00');
  const timer = (id, enabled = true, active = 'active') => ({ id, enabled, unitFileState: enabled ? 'enabled' : 'disabled', loadState: 'loaded', active });
  const job = (id, result) => ({ id, enabled: false, unitFileState: 'static', loadState: 'loaded', active: 'inactive', result, ended: now - 600000 });
  const units = [
    timer('campaign-posts-check.timer'), job('campaign-posts-check.service', 'exit-code'),
    timer('post-cover-sweep.timer'), job('post-cover-sweep.service', 'success'),
    timer('qs-watchdog.timer'), job('qs-watchdog.service', 'exit-code'),
    timer('rulab-fashion-hydrate.timer', false, 'inactive'), job('rulab-fashion-hydrate.service', 'exit-code'),
  ];
  const fds = ck.unitFindings(units, now - 3 * HOUR, now);
  const keys = fds.map((f) => f.key).sort();
  assert.deepEqual(keys, ['aux:campaign-posts-check.service', 'aux:qs-watchdog.service']);
  const camp = fds.find((f) => f.key === 'aux:campaign-posts-check.service');
  assert.equal(camp.must, true); assert.equal(camp.lasting, true);
  const qs = fds.find((f) => f.key === 'aux:qs-watchdog.service');
  assert.equal(qs.summaryOnly, true); assert.equal(qs.must, false);
  // Timer disabled -> its failed job is not reported; stopped-but-enabled timer is.
  assert.deepEqual(ck.unitFindings([timer('campaign-posts-check.timer', false, 'inactive'), job('campaign-posts-check.service', 'exit-code')], now - 3 * HOUR, now), []);
  assert.deepEqual(ck.unitFindings([timer('post-cover-sweep.timer', true, 'inactive')], now - 3 * HOUR, now).map((f) => f.key), ['timer:post-cover-sweep.timer']);
  // Without the readings no battery or heat alert can come (enabled 12-23).
  const readings = 'crawler-device-telemetry';
  assert.deepEqual(ck.unitFindings([timer(readings + '.timer', true, 'inactive')], now - 3 * HOUR, now).map((f) => [f.key, f.must]), [[`timer:${readings}.timer`, true]]);
  assert.deepEqual(ck.unitFindings([timer(readings + '.timer'), job(readings + '.service', 'exit-code')], now - 3 * HOUR, now).map((f) => [f.key, f.must]), [[`aux:${readings}.service`, true]]);
  // rulab while enabled: a failed run is a job_failed finding.
  const rulab = ck.unitFindings([timer('rulab-fashion-hydrate.timer'), { ...job('rulab-fashion-hydrate.service', 'exit-code'), unitFileState: 'static' }], now - 3 * HOUR, now);
  assert.equal(rulab.length, 1);
  assert.match(rulab[0].what, /R\.u\.LAB fashion pool hydrate failed/);

  // Through the Checkup: Feishu gets the campaign check only; quickshell goes to notes, never to the model.
  const store = new Store(':memory:', { now: () => now });
  const sent = [], asked = [];
  const checkup = new ck.Checkup(mockWatcher(store, sent, asked), { units: async () => units, readAudit: () => null });
  await checkup.cycle(now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /the campaign post check failed/);
  assert.ok(!sent[0].includes('quickshell'));
  assert.ok(asked.every((q) => q.findings.every((f) => !/quickshell/.test(f.what))), 'summary-only findings never go to the model');
  assert.ok(checkup.notes(0).some((n) => /quickshell watchdog failed/.test(n)), 'kept for the daily summary');
  store.close();
});
