'use strict';
// Q2 (Crawler-side): Weekly Protected Self-Reflection & Lessons Curator.
// Runs once every 7 days inside Watcher.cycle(), reads last 7 days of operator,
// checkup, incidents, and fix-draft reports, asks local Qwen 3.8FN to distill
// <=6 concise operational lessons, and updates ONLY the Weekly Auto-Curated
// section of runtime/watcher/lessons.md (Core Guardrails remain immutable).
const fs = require('node:fs');
const path = require('node:path');
const playbook = require('./playbook');

const DAY_MS = 24 * 3600e3;
const REFLECT_EVERY_MS = 7 * DAY_MS;

function readRecentJsonl(file, sinceMs, limit = 30) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if ((obj.at || 0) >= sinceMs) out.push(obj);
      } catch { /* ignore malformed */ }
    }
    return out.slice(-limit);
  } catch {
    return [];
  }
}

function readRecentFixReports(runtime, sinceMs) {
  const dir = path.join(runtime, 'fix-drafts');
  let names = [];
  try { names = fs.readdirSync(dir).sort(); } catch { return []; }
  const out = [];
  for (const name of names.slice(-15)) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, name, 'report.json'), 'utf8'));
      if ((r.at || 0) >= sinceMs) {
        out.push({
          id: name,
          device: r.request?.device || null,
          failure: r.request?.failure || null,
          op: r.request?.op || null,
          status: r.status,
          tier: r.tier ?? null,
          deploy_status: r.deploy_status || null,
          cause: r.cause ? String(r.cause).slice(0, 140) : null,
          missing: r.missing ? String(r.missing).slice(0, 140) : null,
        });
      }
    } catch { /* ignore */ }
  }
  return out;
}

function collectWeeklySummary(runtime, nowMs = Date.now()) {
  const sinceMs = nowMs - 7 * DAY_MS;
  const wdir = path.join(runtime, 'watcher');
  const ops = readRecentJsonl(path.join(wdir, 'operator.jsonl'), sinceMs, 30);
  const checkups = readRecentJsonl(path.join(wdir, 'checkup.jsonl'), sinceMs, 30);
  const incidents = readRecentJsonl(path.join(wdir, 'incidents.jsonl'), sinceMs, 20);
  const drafts = readRecentFixReports(runtime, sinceMs);

  const opCounts = {};
  for (const o of ops) {
    const k = `${o.device || 'unknown'}:${o.facts?.failure || 'UNKNOWN'}:${o.decision?.action || 'none'}`;
    opCounts[k] = (opCounts[k] || 0) + 1;
  }
  const findingCounts = {};
  for (const c of checkups) {
    for (const f of c.findings || []) {
      const k = `${f.device || 'fleet'}:${f.kind || 'unknown'}:${f.code || 'none'}`;
      findingCounts[k] = (findingCounts[k] || 0) + 1;
    }
  }
  return {
    window_days: 7,
    operator_decisions: ops.length,
    operator_breakdown: opCounts,
    checkup_runs: checkups.length,
    checkup_findings: findingCounts,
    incidents: incidents.map((i) => ({
      device: i.device,
      code: i.code,
      meaning: i.facts?.meaning ? String(i.facts.meaning).slice(0, 140) : null,
      cause: i.analysis?.cause || null,
    })),
    fix_drafts: drafts,
  };
}

// The model must always get valid JSON. A string slice (pre 12-18) cut the summary
// mid-object once it passed the budget. Trim structurally instead, least useful first:
// shorten long strings, drop single-count finding/decision keys, then drop the oldest
// incidents/fix drafts; `_trimmed` tells the model what was left out.
const MAX_SUMMARY_CHARS = 3200;

// Idempotent: a shortened string is exactly `max` long, so a second pass changes nothing.
function shortenStrings(node, max) {
  let changed = false;
  const walk = (o) => {
    if (Array.isArray(o)) { o.forEach((v, i) => { if (typeof v === 'string' && v.length > max) { o[i] = v.slice(0, max - 1) + '…'; changed = true; } else if (v && typeof v === 'object') walk(v); }); return; }
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && v.length > max) { o[k] = v.slice(0, max - 1) + '…'; changed = true; } else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(node);
  return changed;
}

function dropSmallestKey(map) {
  const entries = Object.entries(map || {});
  if (!entries.length) return false;
  entries.sort((a, b) => Number(a[1]) - Number(b[1]));
  delete map[entries[0][0]];
  return true;
}

function fitSummaryJson(summary, maxChars = MAX_SUMMARY_CHARS) {
  const s = JSON.parse(JSON.stringify(summary || {}));
  const trimmed = { strings_shortened: false, checkup_keys_dropped: 0, operator_keys_dropped: 0, incidents_dropped: 0, fix_drafts_dropped: 0 };
  const text = () => JSON.stringify(Object.values(trimmed).some(Boolean) ? { ...s, _trimmed: trimmed } : s);
  if (text().length <= maxChars) return text();
  const minCount = (m) => Math.min(...Object.values(m || {}).map(Number));
  const steps = [
    () => { const c = shortenStrings(s, 100); if (c) trimmed.strings_shortened = true; return c; },
    () => { if (s.checkup_findings && Object.keys(s.checkup_findings).length && minCount(s.checkup_findings) <= 1) { dropSmallestKey(s.checkup_findings); trimmed.checkup_keys_dropped++; return true; } return false; },
    () => { if (s.operator_breakdown && Object.keys(s.operator_breakdown).length && minCount(s.operator_breakdown) <= 1) { dropSmallestKey(s.operator_breakdown); trimmed.operator_keys_dropped++; return true; } return false; },
    () => {
      const inc = Array.isArray(s.incidents) ? s.incidents.length : 0, fx = Array.isArray(s.fix_drafts) ? s.fix_drafts.length : 0;
      if (!inc && !fx) return false;
      if (inc >= fx) { s.incidents.shift(); trimmed.incidents_dropped++; } else { s.fix_drafts.shift(); trimmed.fix_drafts_dropped++; }
      return true;
    },
    () => { const c = shortenStrings(s, 48); if (c) trimmed.strings_shortened = true; return c; },
    () => { if (dropSmallestKey(s.checkup_findings)) { trimmed.checkup_keys_dropped++; return true; } return false; },
    () => { if (dropSmallestKey(s.operator_breakdown)) { trimmed.operator_keys_dropped++; return true; } return false; },
  ];
  for (const step of steps) {
    for (let guard = 0; guard < 500 && text().length > maxChars && step(); guard++) { /* keep trimming this way */ }
    if (text().length <= maxChars) return text();
  }
  // Last resort: counts only (always valid JSON).
  return JSON.stringify({
    window_days: s.window_days, operator_decisions: s.operator_decisions, checkup_runs: s.checkup_runs,
    incidents: [], fix_drafts: [], _trimmed: { ...trimmed, counts_only: true },
  });
}

async function runWeeklyReflection({
  runtime,
  ask = null,
  state = {},
  nowMs = Date.now(),
  force = false,
  journal = null,
} = {}) {
  const lastAt = Number(state.lastAt || 0);
  if (!force && lastAt && (nowMs - lastAt) < REFLECT_EVERY_MS) {
    return { reflected: false, reason: 'recent' };
  }
  const summary = collectWeeklySummary(runtime, nowMs);
  const hasActivity = summary.operator_decisions > 0
    || Object.keys(summary.checkup_findings).length > 0
    || summary.incidents.length > 0
    || summary.fix_drafts.length > 0;

  let bullets = [];
  let summaryEn = hasActivity
    ? `7-day crawler reflection: ${summary.operator_decisions} operator decisions, ${summary.incidents.length} incidents, ${summary.fix_drafts.length} fix-draft(s).`
    : '7-day crawler reflection: fleet operated cleanly with zero incidents or fix drafts.';
  let by = 'deterministic';

  if (hasActivity && typeof ask === 'function') {
    const sys = [
      'You are the weekly self-reflection curator for a multi-platform data crawler.',
      'Distill the 7-day operational telemetry into AT MOST 5 concise, concrete RUNTIME TRIAGE heuristics for future Qwen 3.8FN operator and checkup decisions.',
      'Return strict JSON ONLY: {"summary_en": string, "lessons": [{"scope": string, "rule": string}]}',
      'Hard rules:',
      '- Write operational triage rules ONLY (how to interpret failure signals, distinguish root causes, or choose between reconnect/wait/escalate). NEVER write code-change requests or developer TODOs (do not write "Implement...", "Fix file.js...", or "Add validation/retry logic...").',
      '- NEVER suggest aggressive or shorter timeouts, reducing wait delays, adding retry loops or exponential backoff, bypassing CAPTCHAs/logins, disabling pacing/caps/brakes, running adb kill-server, or auto-passing confirmed:true.',
      '- Each rule must be 1 concise English sentence grounded strictly in exact error codes, devices, and meanings present in the evidence. NEVER guess or misattribute a failure to a different device (if device is null, do not invent one).',
      '- Use ONE short error code or subsystem tag in "scope" (e.g. "SEARCH_CONTROL_UNAVAILABLE", "XHS_NOTE_IDS_ALTERED", "web:xhs:default") — NEVER comma-separated or truncated device lists.',
      '- Authoritative Error Semantics (NEVER contradict): XHS_NOTE_IDS_ALTERED is an XHS anti-bot platform trust signal (discard list & rest — NOT a data integrity or payload bug); CRAWLER_TIMEOUT/ECONNRESET/ETIMEDOUT are transient network faults eligible for bounded WEB_SELF_FIX auto-recovery (NOT manual verification); VERIFICATION_REQUIRED/LOGIN_REQUIRED are platform auth/captcha faults requiring human verification & Resume.',
    ].join('\n');
    try {
      const raw = await ask(sys, fitSummaryJson(summary, MAX_SUMMARY_CHARS), { maxTokens: 500, timeoutMs: 120000 });
      const m = raw && String(raw).replace(/```(?:json)?/gi, '').match(/\{[\s\S]*\}/);
      if (m) {
        const parsed = JSON.parse(m[0]);
        if (Array.isArray(parsed.lessons)) {
          bullets = parsed.lessons
            .filter((x) => x && typeof x.rule === 'string' && x.rule.trim())
            .slice(0, 6)
            .map((x) => ({ scope: String(x.scope || 'crawler').slice(0, 30), rule: x.rule.trim().slice(0, 220) }));
          by = 'qwen3.8';
        }
        if (typeof parsed.summary_en === 'string' && parsed.summary_en.trim()) {
          summaryEn = parsed.summary_en.trim().slice(0, 280);
        }
      }
    } catch { /* fail-soft */ }
  }

  if (!bullets.length && hasActivity) {
    const topFindings = Object.entries(summary.checkup_findings).sort((a, b) => b[1] - a[1]).slice(0, 3);
    for (const [k, n] of topFindings) {
      bullets.push({ scope: 'checkup', rule: `Recurring checkup finding ${k} appeared ${n} time(s) in the last 7 days; prioritize root-cause tracking.` });
    }
    for (const d of summary.fix_drafts.slice(0, 2)) {
      bullets.push({ scope: 'fixer', rule: `Fix draft ${d.id} (${d.failure}) finished with status=${d.status}${d.missing ? ` (missing: ${d.missing.slice(0, 80)})` : ''}.` });
    }
  }

  const curated = playbook.curateWeeklyLessons(runtime, { bullets, at: new Date(nowMs).toISOString() });
  const record = {
    schema: 'weekly_reflection_v1',
    at: new Date(nowMs).toISOString(),
    by,
    summary_en: summaryEn,
    kept_lessons: curated.kept,
    rejected_lessons: curated.rejected,
    stats: {
      operator_decisions: summary.operator_decisions,
      incidents: summary.incidents.length,
      fix_drafts: summary.fix_drafts.length,
    },
  };
  const outDir = path.join(runtime, 'watcher');
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const outFile = path.join(outDir, 'weekly-reflection.json');
  fs.writeFileSync(outFile + '.tmp', JSON.stringify(record, null, 2), { mode: 0o600 });
  fs.renameSync(outFile + '.tmp', outFile);

  state.lastAt = nowMs;
  state.by = by;
  state.summary_en = summaryEn;
  if (typeof journal === 'function') {
    journal('weekly self-reflection', `${summaryEn} (curated ${curated.kept} lesson(s), rejected ${curated.rejected}).`);
  }
  return { reflected: true, record };
}

module.exports = {
  REFLECT_EVERY_MS,
  MAX_SUMMARY_CHARS,
  fitSummaryJson,
  collectWeeklySummary,
  runWeeklyReflection,
};

