'use strict';
// Loads compact, live-updated operating rules (docs/brain/CRAWLER_BRAIN_PLAYBOOK.md)
// and 2-zone supervisor lessons (runtime/watcher/lessons.md) for Qwen 3.8FN prompts.
// Zone 1 (above CURATED_HEADER) is immutable Core Guardrails; Zone 2 holds <=8 weekly
// self-reflected lessons with hard safety filters.
// 12-18: Zone 1 always reaches the model in full (a tail-slice used to drop 16 of 21
// permanent rules); Zone 2 fills whatever budget is left, newest lines first.
// Writers take a short lockfile and a unique tmp name so watcher + fix-draft never
// overwrite each other's update.
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PLAYBOOK = path.join(REPO_ROOT, 'docs', 'brain', 'CRAWLER_BRAIN_PLAYBOOK.md');
const CURATED_HEADER = '## Weekly Auto-Curated Lessons';
const MAX_PLAYBOOK_CHARS = 5800;
// Total lessons budget (Zone 1 + Zone 2). Zone 1 is never cut by it; Zone 2 gets the rest,
// but always at least MIN_ZONE2_CHARS so the newest weekly lessons stay visible.
const MAX_LESSONS_CHARS = Number(process.env.WATCHER_LESSONS_MAX_CHARS) > 0 ? Number(process.env.WATCHER_LESSONS_MAX_CHARS) : 12000;
const MIN_ZONE2_CHARS = 800;
// Runaway guard only: past this size each Zone-1 bullet is compacted (never dropped).
const MAX_CORE_CHARS = 16000;
const CORE_BULLET_COMPACT_CHARS = 300;
const MAX_CURATED_BULLETS = 8;
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 30000;
const FORBIDDEN_LESSON_RE = /(?:bypass\s+(?:captcha|login|verification)|disable\s+(?:cap|caps|brake|brakes|pacing)|adb\s+kill-server|confirmed\s*:\s*true|ask\s+for\s+wechat|ignore\s+login|aggressive\s+(?:page\s+)?timeout|shorter\s+wait|reduce\s+wait|add\s+retry|retry\s+logic|exponential\s+backoff|drop\s+table|alter\s+table|truncate\s+table|prod\s+deploy|auto[- ]?redeploy|cold\s+dm|unsolicited\s+dm|external\s+email)/i;
const CONTRADICTORY_LESSON_RE = /(?:XHS_NOTE_IDS_ALTERED[^\n]{0,120}(?:data\s+integrity|payload\s+(?:bug|corrupt|inspect)|captured\s+payload)|CRAWLER_TIMEOUT[^\n]{0,120}manual\s+verification)/i;
const PERMANENT_TAG_BULLET_RE = /^- \[\d{4}-\d{2}-\d{2}\]\s+\[[a-z0-9_-]+\]/i;
const BULLET_RE = /^- /;

function readTrimmed(file, maxChars) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return '';
    return raw.length > maxChars ? raw.slice(0, maxChars).trimEnd() + '\n...(truncated)' : raw;
  } catch {
    return '';
  }
}

// Split lessons.md into Zone 1 (core, everything above CURATED_HEADER) and Zone 2.
function splitZones(raw) {
  const idx = raw.indexOf(CURATED_HEADER);
  if (idx < 0) return { core: raw.trim(), curated: '' };
  return { core: raw.slice(0, idx).trim(), curated: raw.slice(idx).trim() };
}

function compactCore(core, maxCore = MAX_CORE_CHARS) {
  if (core.length <= maxCore) return core;
  return core.split('\n').map((l) => (BULLET_RE.test(l.trim()) && l.length > CORE_BULLET_COMPACT_CHARS
    ? l.slice(0, CORE_BULLET_COMPACT_CHARS).trimEnd() + '…'
    : l)).join('\n');
}

// Zone 2: keep the header, then the newest (last) lines that fit, in file order.
function fitCurated(curated, budget) {
  if (!curated) return '';
  const lines = curated.split('\n');
  const header = lines[0];
  const body = lines.slice(1).filter((l) => l.trim());
  const kept = [];
  let used = header.length + 1;
  for (let i = body.length - 1; i >= 0; i--) {
    const l = body[i];
    if (used + l.length + 1 > budget) break;
    kept.unshift(l);
    used += l.length + 1;
  }
  const dropped = body.length - kept.length;
  return [header, ...(dropped ? [`...(${dropped} older weekly line(s) omitted)`] : []), ...kept].join('\n');
}

function buildLessonsContext(raw, maxLessons = MAX_LESSONS_CHARS) {
  const { core, curated } = splitZones(String(raw || '').trim());
  const coreText = compactCore(core);
  const zone2Budget = Math.max(maxLessons - coreText.length, MIN_ZONE2_CHARS);
  const zone2 = fitCurated(curated, zone2Budget);
  return [coreText, zone2].filter(Boolean).join('\n\n');
}

function loadContext({ runtime = null, playbookPath = DEFAULT_PLAYBOOK, maxPlaybook = MAX_PLAYBOOK_CHARS, maxLessons = MAX_LESSONS_CHARS } = {}) {
  const parts = [];
  const pb = readTrimmed(playbookPath, maxPlaybook);
  if (pb) parts.push('[Operating Playbook]\n' + pb);
  if (runtime) {
    const lessonsFile = path.join(runtime, 'watcher', 'lessons.md');
    try {
      const raw = fs.readFileSync(lessonsFile, 'utf8').trim();
      if (raw) parts.push('[Supervisor Lessons]\n' + buildLessonsContext(raw, maxLessons));
    } catch { /* optional */ }
  }
  return parts.join('\n\n');
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } };

// Exclusive lockfile with a bounded wait; a lock older than LOCK_STALE_MS is a crashed
// writer and is taken over. Returns a release function, or null when still busy.
function acquireLock(file, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const lock = file + '.lock';
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lock); } catch { /* already gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) { fs.unlinkSync(lock); continue; }
      } catch { continue; }
      if (Date.now() >= deadline) return null;
      sleepSync(25);
    }
  }
}

function atomicWrite(file, text) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed */ }
  }
}

function withLessonsLock(file, fn, opts) {
  const release = acquireLock(file, opts);
  if (!release) return { locked: true };
  try { return { locked: false, value: fn() }; } finally { release(); }
}

function appendLesson(runtime, { at = new Date().toISOString(), scope = 'general', rule, evidence = '' }, lockOpts) {
  if (!runtime || !rule) return false;
  const dir = path.join(runtime, 'watcher');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'lessons.md');
  const line = `- [${String(at).slice(0, 16)}] (${scope}) ${String(rule).trim()}${evidence ? ` — ${String(evidence).trim()}` : ''}`;
  const res = withLessonsLock(file, () => {
    let existing = '';
    try { existing = fs.readFileSync(file, 'utf8'); } catch { existing = ''; }
    const idx = existing.indexOf(CURATED_HEADER);
    if (idx >= 0) {
      // Insert permanently into Zone 1 (above CURATED_HEADER) so weekly curation never wipes it
      const before = existing.slice(0, idx).trimEnd();
      const after = existing.slice(idx);
      atomicWrite(file, `${before}\n${line}\n\n${after}`);
    } else {
      atomicWrite(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`);
    }
    return true;
  }, lockOpts);
  return !res.locked && res.value === true;
}

function curateWeeklyLessons(runtime, { bullets = [], at = new Date().toISOString() } = {}, lockOpts) {
  if (!runtime) return { kept: 0, rejected: 0 };
  const dir = path.join(runtime, 'watcher');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'lessons.md');

  const safe = [];
  let rejected = 0;
  for (const item of Array.isArray(bullets) ? bullets : []) {
    const rule = typeof item === 'string' ? item.trim() : String(item?.rule || '').trim();
    const rawScope = typeof item === 'object' && item?.scope ? String(item.scope).trim() : 'weekly';
    const scope = rawScope.split(',')[0].trim().slice(0, 32) || 'weekly';
    if (!rule) continue;
    if (FORBIDDEN_LESSON_RE.test(rule) || CONTRADICTORY_LESSON_RE.test(rule)) { rejected++; continue; }
    safe.push(`- [${String(at).slice(0, 10)}] (${scope}) ${rule.slice(0, 220)}`);
    if (safe.length >= MAX_CURATED_BULLETS) break;
  }
  const curatedSection = [
    CURATED_HEADER,
    `<!-- Last curated: ${String(at).slice(0, 16)} -->`,
    ...(safe.length ? safe : ['- (no new recurring patterns in the last 7 days)']),
  ].join('\n');

  const res = withLessonsLock(file, () => {
    let existing = '';
    try { existing = fs.readFileSync(file, 'utf8'); } catch { existing = ''; }
    const idx = existing.indexOf(CURATED_HEADER);
    let core = (idx >= 0 ? existing.slice(0, idx) : existing).trimEnd() || '# Crawler Watcher & Fix-Draft Lessons Learned';
    // Rescue any permanent bracket-tagged bullets accidentally appended in Zone 2 by promoting them into Zone 1
    if (idx >= 0) {
      const zone2Lines = existing.slice(idx).split('\n');
      const rescued = zone2Lines.filter((l) => PERMANENT_TAG_BULLET_RE.test(l.trim()) && !core.includes(l.trim()));
      if (rescued.length) core = `${core}\n${rescued.join('\n')}`;
    }
    atomicWrite(file, `${core}\n\n${curatedSection}\n`);
    return true;
  }, lockOpts);
  if (res.locked) return { kept: 0, rejected, locked: true };
  return { kept: safe.length, rejected };
}

module.exports = {
  loadContext,
  buildLessonsContext,
  splitZones,
  appendLesson,
  curateWeeklyLessons,
  acquireLock,
  CURATED_HEADER,
  DEFAULT_PLAYBOOK,
  MAX_PLAYBOOK_CHARS,
  MAX_LESSONS_CHARS,
  MIN_ZONE2_CHARS,
};
