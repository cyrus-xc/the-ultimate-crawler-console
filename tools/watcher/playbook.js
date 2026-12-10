'use strict';
// Loads compact, live-updated operating rules (docs/brain/CRAWLER_BRAIN_PLAYBOOK.md)
// and supervisor lessons (runtime/watcher/lessons.md) for Qwen 3.8FN prompts.
// Fail-soft: returns '' when files do not exist (unit tests stay deterministic).
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PLAYBOOK = path.join(REPO_ROOT, 'docs', 'brain', 'CRAWLER_BRAIN_PLAYBOOK.md');
const MAX_PLAYBOOK_CHARS = 1800;
const MAX_LESSONS_CHARS = 900;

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
  const line = `- [${String(at).slice(0, 16)}] (${scope}) ${String(rule).trim()}${evidence ? ` — ${String(evidence).trim()}` : ''}\n`;
  fs.appendFileSync(file, line, { mode: 0o600 });
  return true;
}

module.exports = { loadContext, appendLesson, DEFAULT_PLAYBOOK };
