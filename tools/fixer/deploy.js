'use strict';
// How much care the weekly review of a fix draft needs: tier 1 is small and only
// in the read adapters, tier 2 is everything else. It is a label. Nothing here or
// in draft.js applies a diff, commits, or restarts a service, whatever the
// environment says (FIX_AUTO_DEPLOY_TIER1 is no longer read).
const TIER1_MAX_CODE_FILES = 2;
const TIER1_MAX_DIFF_LINES = 60;
const TIER1_ALLOWED_CODE = /^(?:android\/ui_locator\.js|adapters\/xhs-phone\/(?:projection|consumer)\.js|adapters\/xhs-web\/adapter\.js|adapters\/bili\/adapter\.js|adapters\/youtube\/adapter\.js|adapters\/douyin-web\/(?:adapter\.js|worker\.py|transport\.py)|adapters\/media-web\/adapter\.js)$/;
const FORBIDDEN_DIFF_TOKENS = /\b(?:pacing|daily_cap|hourly_cap|brake|quarantine|confirmed\s*:\s*true|bypass|captcha|child_process|execSync|spawnSync|rmSync|send_dm|send_email|sendMail|CRAWLER_PHONE_WARMUP|CRAWLER_WEB_BROWSE_MINUTES)\b|DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE|adb\s+kill-server|open\.feishu\.cn/i;

function parseDiffStats(diffText) {
  let added = 0;
  let removed = 0;
  const codeDiffLines = [];
  let inTestFile = false;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inTestFile = /\sb\/(?:test\/|core\/[\w-]+\/test_)/.test(line);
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
  const codeFiles = files.filter((f) => !/^(?:test\/|core\/[\w-]+\/test_.*\.py$)/.test(f));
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

module.exports = { classifyTier, parseDiffStats, TIER1_ALLOWED_CODE, TIER1_MAX_CODE_FILES, TIER1_MAX_DIFF_LINES };
