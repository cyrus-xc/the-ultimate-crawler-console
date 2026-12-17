'use strict';
// Loads compact, live-updated operating rules (docs/brain/CRAWLER_BRAIN_PLAYBOOK.md)
// and 2-zone supervisor lessons (runtime/watcher/lessons.md) for Qwen 3.8FN prompts.
// Zone 1 (above CURATED_HEADER) is immutable Core Guardrails; Zone 2 holds <=8 weekly
// self-reflected lessons with hard safety filters.
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PLAYBOOK = path.join(REPO_ROOT, 'docs', 'brain', 'CRAWLER_BRAIN_PLAYBOOK.md');
const CURATED_HEADER = '## Weekly Auto-Curated Lessons';
const MAX_PLAYBOOK_CHARS = 5800;
const MAX_LESSONS_CHARS = 3200;
const MAX_CURATED_BULLETS = 8;
const FORBIDDEN_LESSON_RE = /(?:bypass\s+(?:captcha|login|verification)|disable\s+(?:cap|caps|brake|brakes|pacing)|adb\s+kill-server|confirmed\s*:\s*true|ask\s+for\s+wechat|ignore\s+login|aggressive\s+(?:page\s+)?timeout|shorter\s+wait|reduce\s+wait|add\s+retry|retry\s+logic|exponential\s+backoff|drop\s+table|alter\s+table|truncate\s+table|prod\s+deploy|auto[- ]?redeploy|cold\s+dm|unsolicited\s+dm|external\s+email)/i;
const CONTRADICTORY_LESSON_RE = /(?:XHS_NOTE_IDS_ALTERED[^\n]{0,120}(?:data\s+integrity|payload\s+(?:bug|corrupt|inspect)|captured\s+payload)|CRAWLER_TIMEOUT[^\n]{0,120}manual\s+verification)/i;
const PERMANENT_TAG_BULLET_RE = /^- \[\d{4}-\d{2}-\d{2}\]\s+\[[a-z0-9_-]+\]/i;

function readTrimmed(file, maxChars) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return '';
    return raw.length > maxChars ? raw.slice(0, maxChars).trimEnd() + '\n...(truncated)' : raw;
  } catch {
    return '';
  }
}

function loadContext({ runtime = null, playbookPath = DEFAULT_PLAYBOOK, maxPlaybook = MAX_PLAYBOOK_CHARS, maxLessons = MAX_LESSONS_CHARS } = {}) {
  const parts = [];
  const pb = readTrimmed(playbookPath, maxPlaybook);
  if (pb) parts.push('[Operating Playbook]\n' + pb);
  if (runtime) {
    const lessonsFile = path.join(runtime, 'watcher', 'lessons.md');
    try {
      const raw = fs.readFileSync(lessonsFile, 'utf8').trim();
      if (raw) {
        const tail = raw.length > maxLessons ? '...(earlier lessons omitted)\n' + raw.slice(-maxLessons).trimStart() : raw;
        parts.push('[Supervisor Lessons]\n' + tail);
      }
    } catch { /* optional */ }
  }
  return parts.join('\n\n');
}

function appendLesson(runtime, { at = new Date().toISOString(), scope = 'general', rule, evidence = '' }) {
  if (!runtime || !rule) return false;
  const dir = path.join(runtime, 'watcher');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'lessons.md');
  const line = `- [${String(at).slice(0, 16)}] (${scope}) ${String(rule).trim()}${evidence ? ` — ${String(evidence).trim()}` : ''}`;
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch { existing = ''; }
  const idx = existing.indexOf(CURATED_HEADER);
  if (idx >= 0) {
    // Insert permanently into Zone 1 (above CURATED_HEADER) so weekly curation never wipes it
    const before = existing.slice(0, idx).trimEnd();
    const after = existing.slice(idx);
    const next = `${before}\n${line}\n\n${after}`;
    fs.writeFileSync(file + '.tmp', next, { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  } else {
    fs.appendFileSync(file, line + '\n', { mode: 0o600 });
  }
  return true;
}

function curateWeeklyLessons(runtime, { bullets = [], at = new Date().toISOString() } = {}) {
  if (!runtime) return { kept: 0, rejected: 0 };
  const dir = path.join(runtime, 'watcher');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'lessons.md');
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
  const next = `${core}\n\n${curatedSection}\n`;
  fs.writeFileSync(file + '.tmp', next, { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return { kept: safe.length, rejected };
}

module.exports = {
  loadContext,
  appendLesson,
  curateWeeklyLessons,
  CURATED_HEADER,
  DEFAULT_PLAYBOOK,
  MAX_PLAYBOOK_CHARS,
  MAX_LESSONS_CHARS,
};
