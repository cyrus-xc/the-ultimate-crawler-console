'use strict';
// Tracks repeated consecutive platform-signal failures on (platform, op, device_kind, target)
// and enforces 6h poison-target quarantines stored in runtime/brain/poison-targets.json.
const fs = require('node:fs');
const path = require('node:path');
const { PLATFORM_SIGNALS, ACCOUNT_CODES } = require('./auth_risk');

const HOUR = 3600000;
const DEFAULT_QUARANTINE_HOURS = 6;
const POISON_SIGNAL_CODES = new Set([...PLATFORM_SIGNALS, ...ACCOUNT_CODES]);
const _fileCache = new Map();

function targetKey(target) {
  if (typeof target === 'string') return target.trim() || null;
  if (!target || typeof target !== 'object') return null;
  const val = target.user_id ?? target.post_id ?? target.keyword ?? target.place_id ?? target.url ?? null;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function poisonKey({ platform, op = '*', deviceKind = '*', target }) {
  const t = targetKey(target);
  if (!platform || !t) return null;
  return `${platform}:${op || '*'}:${deviceKind || '*'}:${t}`;
}

function defaultPoisonFile(store) {
  if (store?.poisonTargetsFile !== undefined) return store.poisonTargetsFile;
  const name = store?.db?.name;
  if (!name || name === ':memory:') return null;
  return path.join(path.dirname(name), 'brain', 'poison-targets.json');
}

function loadRawPoisonMap(file) {
  if (!file) return {};
  try {
    const st = fs.statSync(file);
    const cached = _fileCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.entries;
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = raw?.targets && typeof raw.targets === 'object' ? raw.targets : {};
    _fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, entries });
    return entries;
  } catch {
    _fileCache.delete(file);
    return {};
  }
}

function readPoisonTargets(file, now = Date.now()) {
  const entries = loadRawPoisonMap(file);
  const active = {};
  for (const [k, e] of Object.entries(entries)) {
    if (e && Number(e.expires_at) > now) active[k] = e;
  }
  return active;
}

function isTargetQuarantined(file, platform, targetObj, now = Date.now(), { op = '*', deviceKind = '*' } = {}) {
  const t = targetKey(targetObj);
  if (!file || !platform || !t) return null;
  const entries = loadRawPoisonMap(file);
  const candidates = [
    `${platform}:${op}:${deviceKind}:${t}`,
    `${platform}:*:${deviceKind}:${t}`,
    `${platform}:${op}:*:${t}`,
    `${platform}:*:*:${t}`,
    `${platform}:${t}`,
  ];
  for (const key of candidates) {
    const e = entries[key];
    if (e && Number(e.expires_at) > now) return e;
  }
  return null;
}

function countConsecutivePlatformFailures(db, platform, target, { op = null, deviceKind = null, since = 0, limit = 12 } = {}) {
  if (!db || !platform || !target) return { count: 0, lastCode: null, lastAt: null };
  const clauses = [
    "json_extract(r.payload, '$.platform') = ?",
    `coalesce(
      json_extract(u.target, '$.user_id'),
      json_extract(u.target, '$.post_id'),
      json_extract(u.target, '$.keyword'),
      json_extract(u.target, '$.place_id'),
      json_extract(u.target, '$.url')
    ) = ?`,
    'a.finished IS NOT NULL',
    'a.finished >= ?',
  ];
  const bind = [platform, target, since];
  if (op && op !== '*') {
    clauses.push("json_extract(r.payload, '$.operation') = ?");
    bind.push(op);
  }
  if (deviceKind && deviceKind !== '*') {
    clauses.push('d.kind = ?');
    bind.push(deviceKind);
  }
  bind.push(limit);
  const rows = db.prepare(`
    SELECT a.state, a.error, a.finished
    FROM attempts a
    JOIN units u ON u.id = a.unit_id
    JOIN requests r ON r.id = u.request_id
    JOIN devices d ON d.id = a.device_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY a.finished DESC, a.rowid DESC
    LIMIT ?
  `).all(...bind);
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
      json_extract(r.payload, '$.operation') AS op,
      d.kind AS device_kind,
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
    JOIN devices d ON d.id = a.device_id
    WHERE a.state = 'failed' AND a.finished IS NOT NULL AND a.finished >= ?
    ORDER BY a.finished DESC
    LIMIT 60
  `).all(since);
  const out = [];
  for (const p of pairs) {
    if (!p.platform || !p.op || !p.device_kind || !p.target) continue;
    const stats = countConsecutivePlatformFailures(db, p.platform, p.target, { op: p.op, deviceKind: p.device_kind, since });
    if (stats.count >= minConsecutive) {
      out.push({
        platform: p.platform,
        op: p.op,
        device_kind: p.device_kind,
        target: p.target,
        key: poisonKey({ platform: p.platform, op: p.op, deviceKind: p.device_kind, target: p.target }),
        count: stats.count,
        code: stats.lastCode,
        lastAt: stats.lastAt,
      });
    }
  }
  return out;
}

module.exports = {
  DEFAULT_QUARANTINE_HOURS,
  POISON_SIGNAL_CODES,
  targetKey,
  poisonKey,
  defaultPoisonFile,
  readPoisonTargets,
  isTargetQuarantined,
  countConsecutivePlatformFailures,
  findPoisonTargets,
};
