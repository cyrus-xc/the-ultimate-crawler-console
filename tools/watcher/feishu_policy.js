'use strict';
// Shared Feishu notification hygiene policy for the crawler watcher, checkup, and guard:
//  - Strict zero-exception Quiet Hours in CST (default 23:00-08:30, FEISHU_QUIET_HOURS="off" disables)
//  - 2-channel tier routing: action -> FEISHU_CHAT_ID, infra -> FEISHU_INFRA_CHAT_ID ONLY (never falls back)
//  - No @All mention by default unless FEISHU_ALLOW_AT_ALL=1
//  - Deduplicated atomic overnight-held.json buffer (schema: overnight_held_v1)
const fs = require('node:fs');
const path = require('node:path');
const { MAX_SKEW_MS, assertWritable, storedNow } = require('../brain/live_guard');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const OFFSET_MS = 8 * HOUR;
const DEFAULT_QUIET_HOURS = '23:00-08:30';
const OVERNIGHT_SCHEMA = 'overnight_held_v1';
const UNREPORTED_RETENTION_MS = 7 * DAY;
const REPORTED_RETENTION_MS = 48 * HOUR;

function parseClockMin(hStr, mStr) {
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h === 24 && m === 0) return 1440;
  if (h >= 0 && h < 24 && m >= 0 && m < 60) return h * 60 + m;
  return null;
}

function parseQuietHours(raw) {
  const s = raw === undefined || raw === null || String(raw).trim() === ''
    ? DEFAULT_QUIET_HOURS
    : String(raw).trim();
  if (/^(?:off|none|0|false|disabled)$/i.test(s)) {
    return { disabled: true, startMin: null, endMin: null, raw: s };
  }
  const m = s.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (m) {
    const startMin = parseClockMin(m[1], m[2]);
    const endMin = parseClockMin(m[3], m[4]);
    if (startMin !== null && endMin !== null) {
      return { disabled: false, startMin, endMin, raw: s };
    }
  }
  // Invalid config fails safe to the default overnight quiet window.
  return { disabled: false, startMin: 23 * 60, endMin: 8 * 60 + 30, raw: DEFAULT_QUIET_HOURS };
}

function isQuietHours(nowMs = Date.now(), env = process.env) {
  const spec = parseQuietHours(env?.FEISHU_QUIET_HOURS);
  if (spec.disabled || spec.startMin === spec.endMin) return false;
  const cst = new Date(Number(nowMs) + OFFSET_MS);
  const minOfDay = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  if (spec.startMin > spec.endMin) {
    return minOfDay >= spec.startMin || minOfDay < spec.endMin;
  }
  return minOfDay >= spec.startMin && minOfDay < spec.endMin;
}

function resolveChatId(tier = 'action', env = process.env) {
  const norm = tier === 'infra' ? 'infra' : 'action';
  if (norm === 'infra') {
    const infraId = String(env?.FEISHU_INFRA_CHAT_ID || '').trim();
    return infraId || null;
  }
  const mainId = String(env?.FEISHU_CHAT_ID || '').trim();
  return mainId || null;
}

function formatFeishuText(text, { all = false } = {}, env = process.env) {
  const allowAll = String(env?.FEISHU_ALLOW_AT_ALL || '').trim() === '1';
  const body = String(text || '');
  return (all && allowAll ? '<at user_id="all">All</at>\n' : '') + body;
}

function defaultHoldKey(source, text) {
  const firstLine = String(text || '').split('\n').map(s => s.trim()).find(Boolean) || 'alert';
  return `${source || 'crawler-watcher'}:${firstLine.slice(0, 80)}`;
}

// The morning digest marks an alert as reported. A mark dated before the alert itself, or in the
// future, came from a test clock (12-22: 2026-12-11T01:35Z on an alert of that morning), so the
// alert was never reported and still counts.
function falselyReported(item, nowMs) {
  if (!item?.reported_at) return false;
  const reported = Date.parse(item.reported_at);
  return !Number.isFinite(reported) || reported < Date.parse(item.first_at) || reported > nowMs + MAX_SKEW_MS;
}

function restoreFalselyReported(items, nowMs) {
  let restored = 0;
  for (const item of items) {
    if (!falselyReported(item, nowMs)) continue;
    item.rejected_reported_at = item.reported_at;
    item.reported_at = null;
    restored++;
  }
  return restored;
}

function writeOvernightHeld(filePath, items, nowMs) {
  assertWritable(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ schema: OVERNIGHT_SCHEMA, updated_at: new Date(nowMs).toISOString(), items }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function healOvernightHeld(filePath, nowMs = Date.now()) {
  const now = storedNow(nowMs);
  const { items } = readOvernightHeld(filePath);
  const restored = restoreFalselyReported(items, now);
  if (restored) writeOvernightHeld(filePath, items, now);
  return restored;
}

function readOvernightHeld(filePath) {
  const empty = { schema: OVERNIGHT_SCHEMA, updated_at: null, items: [], unreported: [] };
  if (!filePath) return empty;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const items = Array.isArray(data?.items) ? data.items : [];
    const unreported = items.filter(i => i && !i.reported_at);
    return {
      schema: data?.schema || OVERNIGHT_SCHEMA,
      updated_at: data?.updated_at || null,
      items,
      unreported,
    };
  } catch {
    return empty;
  }
}

function recordOvernightHeld(filePath, entry, callerNow = Date.now()) {
  const nowMs = storedNow(callerNow);
  const iso = new Date(nowMs).toISOString();
  const normTier = entry?.tier === 'infra' ? 'infra' : 'action';
  const source = String(entry?.source || 'crawler-watcher');
  const text = String(entry?.text || '');
  const holdKey = String(entry?.key || defaultHoldKey(source, text));

  const existing = readOvernightHeld(filePath);
  restoreFalselyReported(existing.items, nowMs);
  const items = existing.items.filter(item => {
    if (!item || typeof item !== 'object') return false;
    const refTs = Date.parse(item.reported_at || item.last_at || item.first_at || '');
    if (!Number.isFinite(refTs)) return true;
    return item.reported_at
      ? (nowMs - refTs) <= REPORTED_RETENTION_MS
      : (nowMs - refTs) <= UNREPORTED_RETENTION_MS;
  });

  let item = items.find(i => !i.reported_at && i.key === holdKey);
  let added = false;
  if (item) {
    item.last_at = iso;
    item.count = (Number(item.count) || 1) + 1;
    item.text = text;
    if (normTier === 'action') item.tier = 'action';
  } else {
    item = {
      key: holdKey,
      source,
      tier: normTier,
      text,
      first_at: iso,
      last_at: iso,
      count: 1,
      reported_at: null,
    };
    items.push(item);
    added = true;
  }

  writeOvernightHeld(filePath, items, nowMs);

  const totalUnreported = items.filter(i => !i.reported_at).length;
  return { added, item, totalUnreported };
}

module.exports = {
  DEFAULT_QUIET_HOURS,
  OVERNIGHT_SCHEMA,
  parseQuietHours,
  isQuietHours,
  resolveChatId,
  formatFeishuText,
  defaultHoldKey,
  readOvernightHeld,
  healOvernightHeld,
  recordOvernightHeld,
};
