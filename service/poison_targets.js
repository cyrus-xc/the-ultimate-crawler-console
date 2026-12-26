'use strict';
// Tracks repeated consecutive platform-signal failures on the exact same (platform, target)
// and enforces 6h poison-target quarantines stored in runtime/brain/poison-targets.json.
const fs = require('node:fs');
const path = require('node:path');
const { PLATFORM_SIGNALS, ACCOUNT_CODES } = require('./auth_risk');

const HOUR = 3600000;
const DEFAULT_QUARANTINE_HOURS = 6;
const POISON_SIGNAL_CODES = new Set([...PLATFORM_SIGNALS, ...ACCOUNT_CODES]);

function targetKey(target) {
  if (typeof target === 'string') return target.trim() || null;
  if (!target || typeof target !== 'object') return null;
  const val = target.user_id ?? target.post_id ?? target.keyword ?? target.place_id ?? target.url ?? null;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function defaultPoisonFile(store) {
  if (store?.poisonTargetsFile !== undefined) return store.poisonTargetsFile;
  const name = store?.db?.name;
  if (!name || name === ':memory:') return null;
  return path.join(path.dirname(name), 'brain', 'poison-targets.json');
}

function readPoisonTargets(file, now = Date.now()) {
  if (!file) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = raw?.targets || {};
    return Object.fromEntries(Object.entries(entries).filter(([, e]) => e && Number(e.expires_at) > now));
  } catch {
    return {};
  }
}

function isTargetQuarantined(file, platform, targetObj, now = Date.now()) {
  const t = targetKey(targetObj);
  if (!file || !platform || !t) return null;
  const entries = readPoisonTargets(file, now);
  return entries[`${platform}:${t}`] || null;
}

function countConsecutivePlatformFailures(db, platform, target, { since = 0, limit = 12 } = {}) {
  if (!db || !platform || !target) return { count: 0, lastCode: null, lastAt: null };
  const rows = db.prepare(`
    SELECT a.state, a.error, a.finished
    FROM attempts a
    JOIN units u ON u.id = a.unit_id
    JOIN requests r ON r.id = u.request_id
    WHERE json_extract(r.payload, '$.platform') = ?
      AND coalesce(
        json_extract(u.target, '$.user_id'),
        json_extract(u.target, '$.post_id'),
        json_extract(u.target, '$.keyword'),
        json_extract(u.target, '$.place_id'),
        json_extract(u.target, '$.url')
      ) = ?
      AND a.finished IS NOT NULL
      AND a.finished >= ?
    ORDER BY a.finished DESC, a.rowid DESC
    LIMIT ?
  `).all(platform, target, since, limit);
  let count = 0;
  let lastCode = null;
  let lastAt = null;
  for (const r of rows) {
    if (r.state === 'succeeded') break;
    if (r.state !== 'failed') continue;
    let code = null;
    try { code = JSON.parse(r.error || '{}')?.code || null; } catch {}
    if (!code || !POISON_SIGNAL_CODES.has(code)) break;
    count++;
    if (!lastCode) {
      lastCode = code;
      lastAt = r.finished;
    }
  }
  return { count, lastCode, lastAt };
}

function findPoisonTargets(db, now = Date.now(), { minConsecutive = 2, windowMs = DEFAULT_QUARANTINE_HOURS * HOUR } = {}) {
  if (!db) return [];
  const since = now - windowMs;
  const pairs = db.prepare(`
    SELECT DISTINCT
      json_extract(r.payload, '$.platform') AS platform,
      coalesce(
        json_extract(u.target, '$.user_id'),
        json_extract(u.target, '$.post_id'),
        json_extract(u.target, '$.keyword'),
        json_extract(u.target, '$.place_id'),
        json_extract(u.target, '$.url')
      ) AS target
    FROM attempts a
    JOIN units u ON u.id = a.unit_id
    JOIN requests r ON r.id = u.request_id
    WHERE a.state = 'failed' AND a.finished IS NOT NULL AND a.finished >= ?
    ORDER BY a.finished DESC
    LIMIT 60
  `).all(since);
  const out = [];
  for (const p of pairs) {
    if (!p.platform || !p.target) continue;
    const stats = countConsecutivePlatformFailures(db, p.platform, p.target, { since });
    if (stats.count >= minConsecutive) {
      out.push({ platform: p.platform, target: p.target, count: stats.count, code: stats.lastCode, lastAt: stats.lastAt });
    }
  }
  return out;
}

module.exports = {
  DEFAULT_QUARANTINE_HOURS,
  POISON_SIGNAL_CODES,
  targetKey,
  defaultPoisonFile,
  readPoisonTargets,
  isTargetQuarantined,
  countConsecutivePlatformFailures,
  findPoisonTargets,
};
