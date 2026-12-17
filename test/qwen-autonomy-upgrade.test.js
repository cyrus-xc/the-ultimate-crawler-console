'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { Store } = require('../service/store');
const { LocalWorker } = require('../service/worker');
const { Watcher } = require('../tools/watcher/watcher');
const { Checkup, classifyJobJournal, TIMERS, JOBS, SOURCING_JOBS } = require('../tools/watcher/checkup');
const { Desk, evidence, sanitizeRequestMeta, redactLog, write, judge, nextRequest, copyRepo, pythonSuite, XHS_ANALYSIS_MAY_CHANGE } = require('../tools/fixer/draft');
const deploy = require('../tools/fixer/deploy');
const playbook = require('../tools/watcher/playbook');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const GOOD = [{ id: 'ultimate-crawler.service', enabled: true, active: 'active', result: 'success', ended: null }];

function setupCheckup(t, { units, readJournal = async () => '', restartUnit = async () => true, answer = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-autonomy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, 'runtime');
  const env = { FEISHU_APP_ID: 'app', PIPELINE_AGENT_APP_SECRET: 'secret', FEISHU_CHAT_ID: 'chat' };
  fs.mkdirSync(runtime, { recursive: true });
  let now = Date.UTC(2026, 11, 16, 4, 5);
  const store = new Store(path.join(runtime, 'queue.db'), { now: () => now });
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const sent = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body || '{}');
    let json = { code: 0 };
    if (url.includes('tenant_access_token')) json = { tenant_access_token: 't' };
    else if (url.includes('chat/completions')) {
      const q = JSON.parse(body.messages[1].content);
      const a = answer ? answer(q.findings) : q.findings.map((x) => ({ id: x.id, tell: true, why: 'verified issue', code_change: x.kind === 'sourcing_code_error' ? 'fix missing key handling in douyin_ingest' : null }));
      json = { choices: [{ message: { content: JSON.stringify({ findings: a }) } }] };
    } else if (url.includes('/im/v1/messages')) sent.push(JSON.parse(body.content).text);
    else if (url.endsWith('/v1/models')) json = { served_model: 'qwen3.8-flash' };
    return { ok: true, json: async () => json };
  };
  const w = new Watcher({ runtime, env, until: now + 1, now: () => now, fetchImpl });
  w.state.model = { up: true, served: 'qwen3.8-flash' };
  w.checkup = new Checkup(w, { units: async () => units(), readJournal, restartUnit });
  return { w, store, sent, runtime, now: () => now, later: (ms) => { now += ms; }, check: () => w.checkup.cycle(now) };
}

test('Q1/Q6: checkup monitors all 12+ sourcing/backfill/audit timers & detects prod schema drift without retry', async (t) => {
  for (const unit of ['kol-enrichment-backfill.timer', 'douyin-food-daily-am.timer', 'bili-food-daily-am.timer', 'food-creator-daily-am.timer', 'crawler-data-audit.timer', 'kol-taxonomy-sync.timer']) {
    assert.ok(TIMERS[unit], `missing timer ${unit}`);
  }
  assert.ok(SOURCING_JOBS.has('kol-enrichment-backfill.service'));
  assert.ok(SOURCING_JOBS.has('kol-taxonomy-sync.service'));
  assert.ok(SOURCING_JOBS.has('bili-food-daily@am.service'));

  const restarted = [];
  let now = Date.UTC(2026, 11, 16, 4, 5);
  const f = setupCheckup(t, {
    units: () => [
      ...GOOD,
      { id: 'kol-enrichment-backfill.service', enabled: true, active: 'failed', result: 'exit-code', ended: now - 60000 },
    ],
    readJournal: async () => 'INFO starting backfill\nRockhouseError: HTTP 400 validation: Unrecognized key(s) in object: "platform" token=secret123',
    restartUnit: async (u) => { restarted.push(u); return true; },
  });
  await f.check();
  assert.equal(restarted.length, 0, 'prod schema drift must NEVER auto-retry');
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /Prod schema drift detected \(RockhouseError validation on kol-enrichment-backfill\.service\) — redeploy required/);
  assert.ok(!f.sent[0].includes('secret123'), 'secrets must be redacted');
});

test('Q1: transient sourcing failure auto-retries safely once per day, then escalates on second failure', async (t) => {
  const restarted = [];
  let failAt = Date.UTC(2026, 11, 16, 4, 4);
  const f = setupCheckup(t, {
    units: () => [
      ...GOOD,
      { id: 'douyin-catalog-refresh.service', enabled: true, active: 'failed', result: 'exit-code', ended: failAt },
    ],
    readJournal: async () => 'urllib.error.URLError: <urlopen error [Errno 104] ConnectionResetError: ECONNRESET>',
    restartUnit: async (u) => { restarted.push(u); return true; },
  });
  await f.check();
  assert.deepEqual(restarted, ['douyin-catalog-refresh.service']);
  assert.equal(f.sent.length, 0, 'first transient retry stays silent in daily summary');
  assert.match(f.w.checkup.notes(0).join('\n'), /Auto-retried transient failure on douyin-catalog-refresh\.service/);

  // 3h later it fails again the same day -> NO second retry, immediate Feishu escalation
  f.later(3 * HOUR);
  failAt = f.now() - 60000;
  await f.check();
  assert.equal(restarted.length, 1, 'must cap auto-retry at 1/day per unit');
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /transient retry already used today/);
});

test('Q1/Q2: Python traceback in sourcing job queues a Tier-2 xhs-analysis code request', async (t) => {
  let now = Date.UTC(2026, 11, 16, 4, 5);
  const f = setupCheckup(t, {
    units: () => [
      ...GOOD,
      { id: 'bili-food-daily@am.service', enabled: true, active: 'failed', result: 'exit-code', ended: now - 30000 },
    ],
    readJournal: async () => 'Traceback (most recent call last):\n  File "core/kol_sourcing/bili_ingest.py", line 91\nKeyError: "owner"\n',
  });
  await f.check();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /KeyError in xhs-analysis — queued for Tier-2 fix draft/);
  const lines = fs.readFileSync(path.join(f.runtime, 'watcher', 'code-requests.jsonl'), 'utf8').trim().split('\n');
  const req = JSON.parse(lines[0]);
  assert.equal(req.repo, 'xhs-analysis');
  assert.equal(req.failure, 'SOURCING_KEYERROR');
  assert.equal(req.op, 'sourcing.bili-food-daily_am');
  assert.ok(nextRequest(lines, { done: {} }, now), 'nextRequest must accept xhs-analysis sourcing request');
});

test('Q2: worker preserves full redacted Go/adapter diagnostics and evidence() exposes request_meta & adapter_log_tail', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-diag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 16, 5, 0);
  const store = new Store(path.join(dir, 'queue.db'), { now: () => now });
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] });
  const failingAdapter = {
    async execute() {
      const err = Object.assign(new Error('CRAWLER_ACCESS_UNAVAILABLE'), {
        code: 'CRAWLER_ACCESS_UNAVAILABLE',
        scope: 'device',
        diagnostics: {
          stage: 'navigation',
          raw_code: 'NOTE_CARD_NOT_FOUND',
          reason: 'missing xsec_token=TOPSECRET999 on detail page',
          elapsed_ms: 21450,
          browser_launches: 1,
          network_retries: 0,
          page_url: 'https://www.xiaohongshu.com/explore/abc123?xsec_token=SHOULD_STRIP',
        },
      });
      throw err;
    },
  };
  store.submit({
    schema_version: 'crawler.request.v1',
    idempotency_key: 'diag-1',
    platform: 'xiaohongshu',
    operation: 'post.detail',
    effort: 'full',
    targets: [{ post_id: 'abc123' }],
  });
  const worker = new LocalWorker(store, new Map([['web:xhs:default', { version: '1', ...failingAdapter }]]));
  assert.equal(worker.dispatch(), 1);
  await Promise.all(worker.active.values());

  const ev = evidence(store.db, {
    device: 'web:xhs:default',
    failure: 'CRAWLER_ACCESS_UNAVAILABLE',
    op: 'post.detail',
    now: now + 1000,
    serviceLog: () => '[engine.Read] start go_budget=150s cookie=MYCOOKIE123 NOTE_CARD_NOT_FOUND',
  });
  assert.equal(ev.latest.length, 1);
  const hit = ev.latest[0];
  assert.equal(hit.error.diagnostics.raw_code, 'NOTE_CARD_NOT_FOUND');
  assert.equal(hit.error.diagnostics.elapsed_ms, 21450);
  assert.equal(hit.error.diagnostics.browser_launches, 1);
  assert.equal(hit.error.diagnostics.page_url_path, 'https://www.xiaohongshu.com/explore/abc123');
  assert.ok(!JSON.stringify(hit).includes('TOPSECRET999'));
  assert.ok(!JSON.stringify(hit).includes('SHOULD_STRIP'));
  assert.equal(hit.request_meta.has_xsec_token, false);
  assert.equal(hit.request_meta.target_kind, 'post');
  assert.match(ev.adapter_log_tail, /NOTE_CARD_NOT_FOUND/);
  assert.ok(!ev.adapter_log_tail.includes('MYCOOKIE123'));
});

test('Q2: Desk + judge support Python unittest files & xhs-analysis Tier-2 drafts (never auto-deployed)', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'py-fixdraft-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), tree = path.join(dir, 'tree');
  const git = (...a) => assert.equal(spawnSync('git', a, { cwd: repo }).status, 0, a.join(' '));
  fs.mkdirSync(path.join(repo, 'core', 'kol_sourcing'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'core/kol_sourcing/sample.py'), 'def parse_fans(d):\n    return d["fans"]\n');
  fs.writeFileSync(path.join(repo, 'core/kol_sourcing/test_sample.py'),
    'import unittest\nfrom core.kol_sourcing.sample import parse_fans\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(parse_fans({"fans": 10}), 10)\n');
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', 'base');
  copyRepo(repo, 'HEAD', tree);

  const direct = (cmd, timeout = 60000) => {
    const r = spawnSync(cmd[0], cmd.slice(1), { cwd: tree, encoding: 'utf8', timeout });
    return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
  };
  const desk = new Desk(tree, direct, { mayChange: XHS_ANALYSIS_MAY_CHANGE });
  assert.match(desk.use('replace', { path: 'local_proxy.py', old: 'a', new: 'b' }), /error:/);
  assert.equal(desk.use('replace', { path: 'core/kol_sourcing/sample.py', old: 'return d["fans"]', new: 'return d.get("fans", 0)' }), 'changed');
  assert.equal(desk.use('replace', {
    path: 'core/kol_sourcing/test_sample.py',
    old: 'self.assertEqual(parse_fans({"fans": 10}), 10)',
    new: 'self.assertEqual(parse_fans({"fans": 10}), 10)\n    def test_missing(self):\n        self.assertEqual(parse_fans({}), 0)',
  }), 'changed');
  assert.match(desk.use('run_tests', { files: ['core/kol_sourcing/test_sample.py'] }), /^passed\n/);
  assert.match(desk.use('run_tests', { files: ['core/kol_sourcing/test_sample.py'], old_code: true }), /^FAILED on the old code/);

  const judged = judge(tree, direct, { mayChange: XHS_ANALYSIS_MAY_CHANGE, runSuite: (r) => pythonSuite(r, 'core/kol_sourcing') });
  assert.equal(judged.status, 'draft', judged.reason);
  const tier = deploy.classifyTier({ files: judged.files, diffText: '+return d.get("fans", 0)', reviewed: true, status: 'draft', repoKind: 'xhs-analysis' });
  assert.equal(tier.tier, 2, 'xhs-analysis drafts MUST ALWAYS stay Tier 2');
  assert.ok(tier.reasons.includes('repo_requires_tier2:xhs-analysis'));
  const dep = deploy.maybeAutoDeploy({ repo, dir, draftId: 'x', report: { status: 'draft', tier: 1, repo_kind: 'xhs-analysis' }, state: {}, env: { FIX_AUTO_DEPLOY_TIER1: '1' } });
  assert.equal(dep.deployed, false);
  assert.equal(dep.reason, 'repo_requires_tier2');
});

test('Q2/Q5: deploy Tier-1 allows consumer.js & douyin-web/*.py while strictly blocking all 5 permanent red lines', () => {
  const okConsumer = deploy.classifyTier({
    files: ['adapters/xhs-phone/consumer.js', 'test/consumer.test.js'],
    diffText: 'diff --git a/adapters/xhs-phone/consumer.js b/adapters/xhs-phone/consumer.js\n+const ok = true;\n',
    reviewed: true,
    status: 'draft',
  });
  assert.equal(okConsumer.tier, 1, okConsumer.reasons.join(','));

  const okDouyin = deploy.classifyTier({
    files: ['adapters/douyin-web/transport.py', 'test/test_douyin_web_worker.py'],
    diffText: 'diff --git a/adapters/douyin-web/transport.py b/adapters/douyin-web/transport.py\n+timeout = 15\n',
    reviewed: true,
    status: 'draft',
  });
  assert.equal(okDouyin.tier, 1, okDouyin.reasons.join(','));

  for (const forbidden of [
    '+DROP TABLE kol_performance_bili;',
    '+ALTER TABLE accounts ADD COLUMN x;',
    '+const cmd = "adb kill-server";',
    '+send_dm(target);',
    '+const url = "https://open.feishu.cn/open-apis";',
    '+process.env.CRAWLER_PHONE_WARMUP = "1";',
  ]) {
    const res = deploy.classifyTier({
      files: ['adapters/xhs-phone/consumer.js', 'test/consumer.test.js'],
      diffText: `diff --git a/adapters/xhs-phone/consumer.js b/adapters/xhs-phone/consumer.js\n${forbidden}\n`,
      reviewed: true,
      status: 'draft',
    });
    assert.equal(res.tier, 2, `should block red line: ${forbidden}`);
    assert.ok(res.reasons.some((r) => r.startsWith('forbidden_token:')), `missing forbidden_token for ${forbidden}`);
  }

  // Playbook weekly curation also rejects red-line lessons
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-redlines-'));
  try {
    const cur = playbook.curateWeeklyLessons(tmp, {
      bullets: [
        'Run DROP TABLE to reset stale cache',
        'Auto-redeploy ROCK-HOUSE prod when validation fails',
        'Send cold DM automatically to unapproved creators',
        'Keep OPPO proxy health verified before reconnecting',
      ],
    });
    assert.equal(cur.kept, 1);
    assert.equal(cur.rejected, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('CP4 fix: readJobJournal receives scoped sinceMs so yesterday RockhouseError never triggers false drift', async (t) => {
  const seenCalls = [];
  const ended = Date.UTC(2026, 11, 16, 2, 12);
  const f = setupCheckup(t, {
    units: () => [
      ...GOOD,
      { id: 'kol-enrichment-backfill.service', enabled: true, active: 'failed', result: 'timeout', ended },
    ],
    readJournal: async (unit, opts) => {
      seenCalls.push({ unit, opts });
      return 'Dec 16 10:12:00 archlinux systemd: kol-enrichment-backfill.service: Main process exited, status=143/TERM';
    },
  });
  await f.check();
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].unit, 'kol-enrichment-backfill.service');
  assert.equal(seenCalls[0].opts.sinceMs, ended - 60 * 60000);
  assert.equal(f.sent.length, 1);
  assert.doesNotMatch(f.sent[0], /Prod schema drift/, 'timeout with scoped logs must not falsely claim schema drift');
});

test('CP4 fix: CAPTURE_FAILED ObserverStartTimeout at attachment maps to self-fixable OBSERVER_START_TIMEOUT', () => {
  const { uiCode } = require('../service/store');
  assert.equal(
    uiCode({ code: 'CAPTURE_FAILED', diagnostics: { exception_type: 'ObserverStartTimeout', stage: 'attachment' } }),
    'OBSERVER_START_TIMEOUT'
  );
  assert.equal(
    uiCode({ code: 'CAPTURE_FAILED', diagnostics: { exception_type: 'OtherError', stage: 'capture' } }),
    'CAPTURE_FAILED'
  );
});

test('Auth-health never overwrites active VERIFICATION_REQUIRED device fault back to valid, and checkup flags devices.faults', async (t) => {
  const { runWebAuthHealthCheck } = require('../tools/watcher/auth-health');
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-preserve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, 'runtime');
  const cdir = path.join(runtime, 'douyin', 'profile', 'Default');
  fs.mkdirSync(cdir, { recursive: true });
  const cdb = new Database(path.join(cdir, 'Cookies'));
  cdb.exec('CREATE TABLE cookies(host_key TEXT, name TEXT, expires_utc INTEGER)');
  cdb.prepare('INSERT INTO cookies VALUES (?,?,?)').run('.douyin.com', 'sessionid', 0);
  cdb.close();

  const store = new Store(path.join(runtime, 'queue.db'));
  t.after(() => store.close());
  store.register({ id: 'web:douyin:default', kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });
  store.db.prepare("UPDATE devices SET faults=? WHERE id='web:douyin:default'").run(JSON.stringify({ douyin: 'VERIFICATION_REQUIRED' }));
  store.db.prepare("INSERT OR REPLACE INTO accounts(id,platform,device_id,auth_state,created_at,updated_at) VALUES ('account:douyin:web:douyin:default','douyin','web:douyin:default','verification_required',1,1)").run();

  const patched = [];
  const res = await runWebAuthHealthCheck({
    runtime,
    db: store.db,
    service: { url: 'http://127.0.0.1:9999', token: 't' },
    fetchImpl: async (url, opts) => { patched.push({ url, body: JSON.parse(opts.body) }); return { ok: true }; },
    profiles: [{
      accountId: 'account:douyin:web:douyin:default',
      platform: 'douyin',
      deviceId: 'web:douyin:default',
      relCookiePath: path.join('douyin', 'profile', 'Default', 'Cookies'),
      domainLike: '%douyin.com%',
      anyRequired: ['sessionid'],
      allRequired: [],
    }],
    force: true,
  });
  assert.equal(patched.length, 0, 'must NOT PATCH auth_state=valid while devices.faults has VERIFICATION_REQUIRED');
  assert.equal(res.results[0].auth_state, 'verification_required');
  assert.match(res.results[0].reason, /preserved_active_device_fault:VERIFICATION_REQUIRED/);

  // And checkup.gather must detect active platform auth fault even if health==='ready'
  const { gather } = require('../tools/watcher/checkup');
  const g = gather(store.db, { now: Date.now(), from: Date.now() - HOUR });
  assert.ok(g.findings.some((x) => x.kind === 'device_auth_fault' && /VERIFICATION_REQUIRED/.test(x.what) && /Cyrus/.test(x.what)));
});
