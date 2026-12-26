'use strict';
// Names, clock helpers, platform mapping, and read-only fleet share telemetry shared by watcher modules.
const { codesOf } = require('../../service/outage_codes');
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, OFFSET = 8 * HOUR;
const localDay = (ms) => Math.floor((ms + OFFSET) / DAY) * DAY - OFFSET;
const stamp = (ms) => new Date(ms + OFFSET).toISOString().slice(0, 16).replace('T', ' ');
const NAMES = { 'fleet:xiaohongshu': 'XHS phones', 'android:7e9c701e': 'Redmi', 'android:c7dee0b3': 'OPPO', 'web:xhs:default': 'web', 'web:douyin:default': 'Douyin web', 'web:bili:default': 'Bilibili web', 'web:youtube:default': 'YouTube web', 'headless:bili': 'Bilibili headless', 'headless:youtube': 'YouTube headless' };
const nameOf = (id) => { if (NAMES[id]) return `${NAMES[id]} (${id})`; const m = String(id || '').match(/^web:xhs:(.+)$/); return m ? `XHS web (${m[1]}) (${id})` : id; };
const BAD_ACCOUNT_AUTH = new Set(['expired', 'verification_required', 'restricted', 'banned']);
const DETECTION = new Set([...codesOf('auth', 'verification', 'restriction', 'risk'), 'UI_BLOCKED_BY_OVERLAY']);

const FLEET_TARGET_SHARE = { xiaohongshu: 63, douyin: 22, bili: 15 };
const DEFAULT_FLEET_IDS = ['android:7e9c701e', 'android:c7dee0b3', 'web:xhs:default', 'web:douyin:default', 'web:bili:default'];
const round1 = (v) => Math.round(v * 10) / 10;

function devicePlatform(deviceId) {
  const id = String(deviceId || '');
  if (id.startsWith('fleet:')) return id.slice(6);
  if (id.startsWith('web:douyin:')) return 'douyin';
  if (id.startsWith('web:bili:') || id.startsWith('headless:bili')) return 'bili';
  if (id.startsWith('web:youtube:') || id.startsWith('headless:youtube')) return 'youtube';
  if (id.startsWith('android:') || id.startsWith('web:xhs:')) return 'xiaohongshu';
  return 'other';
}

function collectFaultedPlatforms(db, deviceIds = DEFAULT_FLEET_IDS) {
  let rows = [];
  try { rows = db.prepare('SELECT id, health, quarantined, faults FROM devices').all(); } catch { return []; }
  const fleet = new Set(deviceIds), byPlat = {};
  for (const r of rows) {
    if (!fleet.has(r.id) && !r.id.startsWith('android:')) continue;
    const plat = devicePlatform(r.id);
    if (!Number.isFinite(FLEET_TARGET_SHARE[plat])) continue;
    let faults = {};
    try { faults = JSON.parse(r.faults || '{}') || {}; } catch { faults = {}; }
    (byPlat[plat] ??= []).push(r.health === 'ready' && !r.quarantined && !faults[plat]);
  }
  return Object.entries(byPlat).filter(([, list]) => list.length && !list.some(Boolean)).map(([p]) => p).sort();
}

function effectiveTargets(excluded) {
  const ex = new Set(excluded || []), healthy = Object.keys(FLEET_TARGET_SHARE).filter((p) => !ex.has(p));
  const sum = healthy.reduce((s, p) => s + FLEET_TARGET_SHARE[p], 0);
  return Object.fromEntries(Object.keys(FLEET_TARGET_SHARE).map((p) => [p, ex.has(p) || !sum ? 0 : (ex.size ? round1(FLEET_TARGET_SHARE[p] / sum * 100) : FLEET_TARGET_SHARE[p])]));
}

function summarizeWindowShare(rows) {
  const counts = { xiaohongshu: 0, douyin: 0, bili: 0, youtube: 0, other: 0 };
  for (const r of rows || []) { const plat = devicePlatform(r.device_id); counts[plat] = (counts[plat] || 0) + Number(r.n || 0); }
  const coreTotal = counts.xiaohongshu + counts.douyin + counts.bili, total = coreTotal + counts.youtube + counts.other;
  const pctOf = (n) => (coreTotal > 0 ? Math.round((n / coreTotal) * 1000) / 10 : null);
  return { total, core_total: coreTotal, counts: { xiaohongshu: counts.xiaohongshu, douyin: counts.douyin, bili: counts.bili, youtube: counts.youtube }, pct: { xiaohongshu: pctOf(counts.xiaohongshu), douyin: pctOf(counts.douyin), bili: pctOf(counts.bili) } };
}

function collectFleetShare(db, now = Date.now(), { deviceIds = DEFAULT_FLEET_IDS } = {}) {
  let rows24 = [], rows7d = [];
  try {
    rows24 = db.prepare('SELECT device_id, count(*) n FROM attempts WHERE started>=? GROUP BY device_id').all(now - DAY);
    rows7d = db.prepare('SELECT device_id, count(*) n FROM attempts WHERE started>=? GROUP BY device_id').all(now - 7 * DAY);
  } catch {}
  const excluded = collectFaultedPlatforms(db, deviceIds);
  return {
    target_pct: { ...FLEET_TARGET_SHARE },
    excluded_platforms: excluded,
    effective_target_pct: effectiveTargets(excluded),
    actual_24h: summarizeWindowShare(rows24),
    actual_7d: summarizeWindowShare(rows7d),
  };
}

module.exports = { MIN, HOUR, DAY, OFFSET, localDay, stamp, NAMES, nameOf, BAD_ACCOUNT_AUTH, DETECTION, FLEET_TARGET_SHARE, devicePlatform, collectFaultedPlatforms, effectiveTargets, collectFleetShare };
