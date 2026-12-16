'use strict';
// Guarded Tier 1 auto-deploy & canary auto-rollback for crawler fix drafts.
// Only runs when explicitly enabled (FIX_AUTO_DEPLOY_TIER1=1) and every Tier 1
// safety gate holds. Any regression during canary automatically reverts the commit.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { uiCode } = require('../../service/store');

const DAY = 24 * 60 * 60 * 1000;
const OFFSET = 8 * 60 * 60 * 1000;
const MAX_AUTO_DEPLOYS_PER_DAY = 1;
const TIER1_MAX_CODE_FILES = 2;
const TIER1_MAX_DIFF_LINES = 60;
const TIER1_ALLOWED_CODE = /^(?:android\/ui_locator\.js|adapters\/xhs-phone\/(?:projection|consumer)\.js|adapters\/xhs-web\/adapter\.js|adapters\/bili\/adapter\.js|adapters\/youtube\/adapter\.js|adapters\/douyin-web\/(?:adapter\.js|worker\.py|transport\.py)|adapters\/media-web\/adapter\.js)$/;
const FORBIDDEN_DIFF_TOKENS = /\b(?:pacing|daily_cap|hourly_cap|brake|quarantine|confirmed\s*:\s*true|bypass|captcha|child_process|execSync|spawnSync|rmSync|send_dm|send_email|sendMail|CRAWLER_PHONE_WARMUP|CRAWLER_WEB_BROWSE_MINUTES)\b|DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE|adb\s+kill-server|open\.feishu\.cn/i;

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const dayBucket = (ms) => Math.floor((ms + OFFSET) / DAY);

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 << 20 });
  return { ok: r.status === 0, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function parseDiffStats(diffText) {
  let added = 0;
  let removed = 0;
  const codeDiffLines = [];
  let inTestFile = false;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inTestFile = /\sb\/(?:test\/|core\/kol_sourcing\/test_)/.test(line);
      continue;
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
    if (line.startsWith('+')) {
      added++;
      if (!inTestFile) codeDiffLines.push(line.slice(1));
    } else if (line.startsWith('-')) {
      removed++;
    }
  }
  return { added, removed, total: added + removed, addedCodeText: codeDiffLines.join('\n') };
}

function classifyTier({ files = [], diffText = '', reviewed = false, status = null, repoKind = 'ultimate-crawler' } = {}) {
  const reasons = [];
  if (status !== 'draft') return { tier: 2, reasons: ['status_not_draft'] };
  if (repoKind && repoKind !== 'ultimate-crawler') reasons.push(`repo_requires_tier2:${repoKind}`);
  if (!reviewed) reasons.push('not_self_reviewed');
  const codeFiles = files.filter((f) => !/^(?:test\/|core\/kol_sourcing\/test_.*\.py$)/.test(f));
  if (!codeFiles.length) reasons.push('no_code_files');
  if (codeFiles.length > TIER1_MAX_CODE_FILES) reasons.push(`too_many_code_files:${codeFiles.length}`);
  for (const f of codeFiles) {
    if (!TIER1_ALLOWED_CODE.test(f)) reasons.push(`file_requires_tier2:${f}`);
  }
  const stats = parseDiffStats(diffText);
  if (stats.total > TIER1_MAX_DIFF_LINES) reasons.push(`diff_too_large:${stats.total}`);
  const match = stats.addedCodeText.match(FORBIDDEN_DIFF_TOKENS);
  if (match) reasons.push(`forbidden_token:${match[0]}`);
  return { tier: reasons.length === 0 ? 1 : 2, reasons, diff_lines: stats.total };
}

function readCanary(dir) {
  try { return parse(fs.readFileSync(path.join(dir, 'canary.json'), 'utf8')); }
  catch { return null; }
}

function writeCanary(dir, data) {
  const file = path.join(dir, 'canary.json');
  if (!data) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function evaluateCanary(db, canary, now) {
  if (!canary || canary.status !== 'watching') return { action: 'none' };
  const rows = db.prepare(`SELECT a.state, a.error, a.finished FROM attempts a
    JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id
    WHERE a.device_id=? AND json_extract(r.payload,'$.operation')=? AND a.finished>? AND a.finished<=?
    ORDER BY a.rowid`).all(canary.device, canary.op, canary.deployed_at, now)
    .map((r) => {
      const e = parse(r.error);
      return { state: r.state, code: e ? uiCode(e) : null, finished: r.finished };
    });
  const sameFailures = rows.filter((r) => r.state === 'failed' && r.code === canary.failure).length;
  const totalFailures = rows.filter((r) => r.state === 'failed').length;
  const successes = rows.filter((r) => r.state === 'succeeded').length;
  if (sameFailures >= 3 || (rows.length >= 3 && totalFailures / rows.length >= 0.5)) {
    return { action: 'revert', reason: `canary_regression: ${sameFailures} same failures, ${totalFailures}/${rows.length} failed`, observed: rows.length, successes, totalFailures, sameFailures };
  }
  if (successes >= 3 && sameFailures === 0) {
    return { action: 'promote', reason: `canary_verified: ${successes} clean successes`, observed: rows.length, successes, totalFailures, sameFailures };
  }
  if (now - canary.deployed_at >= DAY && sameFailures === 0) {
    return { action: 'promote', reason: 'canary_24h_clean', observed: rows.length, successes, totalFailures, sameFailures };
  }
  return { action: 'wait', observed: rows.length, successes, totalFailures, sameFailures };
}

function checkCanary({ repo, db, dir, now = Date.now(), restart = true }) {
  const canary = readCanary(dir);
  if (!canary || canary.status !== 'watching') return { status: 'idle' };
  const verdict = evaluateCanary(db, canary, now);
  if (verdict.action === 'wait' || verdict.action === 'none') return { status: 'watching', canary, verdict };
  if (verdict.action === 'promote') {
    const promoted = { ...canary, status: 'promoted', resolved_at: now, verdict };
    writeCanary(dir, promoted);
    updateDraftReport(dir, canary.draft_id, { deploy_status: 'promoted', canary: promoted });
    return { status: 'promoted', canary: promoted, verdict };
  }
  // Revert on regression
  const dirty = git(repo, 'status', '--porcelain').stdout.trim();
  if (dirty) {
    const blocked = { ...canary, status: 'revert_blocked_dirty', resolved_at: now, verdict };
    writeCanary(dir, blocked);
    updateDraftReport(dir, canary.draft_id, { deploy_status: 'revert_blocked_dirty', canary: blocked });
    return { status: 'revert_blocked_dirty', canary: blocked, verdict };
  }
  const rev = git(repo, 'revert', '--no-edit', canary.commit);
  if (!rev.ok) {
    git(repo, 'revert', '--abort');
    const failed = { ...canary, status: 'revert_failed', resolved_at: now, verdict, error: rev.stderr.slice(-400) };
    writeCanary(dir, failed);
    updateDraftReport(dir, canary.draft_id, { deploy_status: 'revert_failed', canary: failed });
    return { status: 'revert_failed', canary: failed, verdict };
  }
  const revertCommit = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  let restarted = false;
  if (restart) {
    const r = spawnSync('bash', [path.join(repo, 'tools', 'restart-when-idle.sh'), '--skip-tests'], {
      cwd: repo, encoding: 'utf8', timeout: 15 * 60 * 1000, env: { ...process.env, DEADLINE: '+10m' },
    });
    restarted = r.status === 0;
  }
  const reverted = { ...canary, status: 'canary_reverted', resolved_at: now, revert_commit: revertCommit, restarted, verdict };
  writeCanary(dir, reverted);
  updateDraftReport(dir, canary.draft_id, { deploy_status: 'canary_reverted', canary: reverted });
  return { status: 'canary_reverted', canary: reverted, verdict };
}

function updateDraftReport(dir, draftId, patch) {
  if (!draftId) return;
  const file = path.join(dir, draftId, 'report.json');
  const existing = parse(fs.readFileSync(file, 'utf8'));
  if (!existing) return;
  const next = { ...existing, ...patch };
  fs.writeFileSync(file + '.tmp', JSON.stringify(next, null, 1), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function maybeAutoDeploy({ repo, dir, draftId, report, state, now = Date.now(), env = process.env, runTests = null, restart = true }) {
  if (String(env.FIX_AUTO_DEPLOY_TIER1 || '0') !== '1') return { deployed: false, reason: 'auto_deploy_disabled' };
  if (report?.repo_kind && report.repo_kind !== 'ultimate-crawler') return { deployed: false, reason: 'repo_requires_tier2' };
  if (report?.status !== 'draft' || report?.tier !== 1) return { deployed: false, reason: 'not_tier1_draft' };
  const activeCanary = readCanary(dir);
  if (activeCanary && activeCanary.status === 'watching') return { deployed: false, reason: 'canary_active' };
  const todayCount = Object.values(state?.auto_deploys || {}).filter((d) => dayBucket(d.at) === dayBucket(now)).length;
  if (todayCount >= MAX_AUTO_DEPLOYS_PER_DAY) return { deployed: false, reason: 'daily_auto_deploy_cap' };

  const dirty = git(repo, 'status', '--porcelain').stdout.trim();
  if (dirty) return { deployed: false, reason: 'repo_dirty' };
  const head = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  if (report.base && head !== report.base) return { deployed: false, reason: 'head_moved' };

  const diffFile = path.join(dir, draftId, 'change.diff');
  if (!fs.existsSync(diffFile)) return { deployed: false, reason: 'missing_diff' };
  if (!git(repo, 'apply', '--check', diffFile).ok) return { deployed: false, reason: 'patch_check_failed' };
  if (!git(repo, 'apply', diffFile).ok) {
    git(repo, 'checkout', '--', '.');
    return { deployed: false, reason: 'patch_apply_failed' };
  }

  const testResult = runTests
    ? runTests()
    : (() => {
        const r = spawnSync('node', ['tools/test.cjs'], {
          cwd: repo, encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 64 << 20,
          env: { ...process.env, ENABLE_TIKHUB_NETWORK: '0', ENABLE_LLM_NETWORK: '0' },
        });
        let ok = r.status === 0, out = (r.stdout || '') + (r.stderr || '');
        if (ok && (report.files || []).some((f) => f.endsWith('.py'))) {
          const pyBin = fs.existsSync(path.join(repo, '.venv', 'bin', 'python')) ? path.join(repo, '.venv', 'bin', 'python') : 'python3';
          const pr = spawnSync(pyBin, ['-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_*.py'], {
            cwd: repo, encoding: 'utf8', timeout: 5 * 60 * 1000, maxBuffer: 32 << 20,
            env: { ...process.env, ENABLE_TIKHUB_NETWORK: '0', ENABLE_LLM_NETWORK: '0' },
          });
          ok = pr.status === 0;
          out += '\n' + (pr.stdout || '') + (pr.stderr || '');
        }
        return { ok, out };
      })();
  if (!testResult.ok) {
    git(repo, 'checkout', '--', '.');
    return { deployed: false, reason: 'live_suite_failed' };
  }

  const add = git(repo, 'add', ...(report.files || []));
  if (!add.ok) {
    git(repo, 'checkout', '--', '.');
    return { deployed: false, reason: 'git_add_failed' };
  }
  const msg = `[auto-fix-tier1] ${report.request?.failure || 'fix'} during ${report.request?.op || 'read'}\n\nDraft: ${draftId}\nCause: ${report.cause || ''}\nChange: ${report.change || ''}`;
  const commit = git(repo, 'commit', '-m', msg);
  if (!commit.ok) {
    git(repo, 'reset', '--hard', head);
    return { deployed: false, reason: 'git_commit_failed' };
  }
  const newHead = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  let restarted = false;
  if (restart) {
    const r = spawnSync('bash', [path.join(repo, 'tools', 'restart-when-idle.sh'), '--skip-tests'], {
      cwd: repo, encoding: 'utf8', timeout: 15 * 60 * 1000, env: { ...process.env, DEADLINE: '+15m' },
    });
    restarted = r.status === 0;
  }
  const canary = {
    status: 'watching',
    draft_id: draftId,
    commit: newHead,
    base_commit: head,
    device: report.request?.device || null,
    op: report.request?.op || null,
    failure: report.request?.failure || null,
    deployed_at: now,
    restarted,
  };
  writeCanary(dir, canary);
  updateDraftReport(dir, draftId, { deploy_status: 'auto_deployed', deploy_commit: newHead, canary });
  return { deployed: true, commit: newHead, restarted, canary };
}

module.exports = {
  classifyTier,
  parseDiffStats,
  evaluateCanary,
  checkCanary,
  maybeAutoDeploy,
  readCanary,
  writeCanary,
  TIER1_ALLOWED_CODE,
  TIER1_MAX_CODE_FILES,
  TIER1_MAX_DIFF_LINES,
  MAX_AUTO_DEPLOYS_PER_DAY,
};
