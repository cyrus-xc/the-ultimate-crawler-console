'use strict';
// Fleet role policy & 2-hour warm-in ramp calculations for multi-phone/web pacing.
// Pure/read-only leaf module so service/pacer.js, server.js, behavior_planner.js,
// and self_heal.js share one canonical source of truth for device roles.
const fs = require('node:fs');
const path = require('node:path');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const OFFSET = 8 * HOUR;
const localDay = (now) => Math.floor((now + OFFSET) / DAY) * DAY - OFFSET;

const ROLES = Object.freeze(['active', 'hot_standby', 'warm_in']);
const DEFAULT_ROLE = 'active';
const DEFAULT_WARM_IN_HOURS = 2;
const DEFAULT_WARM_IN_START_FACTOR = 0.25;
const DEFAULT_WARM_IN_EXCLUDE_OPS = Object.freeze(['search.posts']);
const DEFAULT_STANDBY_IDLE_PRIORITIES = Object.freeze([]);
const DEFAULT_STANDBY_PROMOTED_PRIORITIES = Object.freeze(['campaign', 'normal', 'background']);
const DEFAULT_STEPPED_CURVE = Object.freeze([
  [0, 0.25],
  [0.25, 0.5],
  [0.5, 0.75],
  [0.75, 0.9],
  [1, 1],
]);

const round4 = (n) => Math.round(n * 10000) / 10000;

function parseJson(text, fallback) {
  if (typeof text !== 'string') return text && typeof text === 'object' ? text : fallback;
  try {
    return JSON.parse(text) ?? fallback;
  } catch {
    return fallback;
  }
}

function normalizeRole(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return ROLES.includes(s) ? s : DEFAULT_ROLE;
}

function parseTimestamp(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function inferPlatform(deviceId) {
  const id = String(deviceId || '');
  if (id.startsWith('android:') || id.startsWith('web:xhs:')) return 'xiaohongshu';
  if (id.startsWith('web:douyin:')) return 'douyin';
  if (id.startsWith('web:bili:') || id.startsWith('headless:bili')) return 'bili';
  if (id.startsWith('web:youtube:') || id.startsWith('headless:youtube')) return 'youtube';
  return null;
}

function devicePlatforms(row) {
  const caps = parseJson(row?.capabilities, []);
  const set = new Set();
  if (Array.isArray(caps)) {
    for (const c of caps) {
      if (c && typeof c.platform === 'string' && c.platform.trim()) set.add(c.platform.trim());
    }
  }
  if (!set.size) {
    const inferred = inferPlatform(row?.id);
    if (inferred) set.add(inferred);
  }
  return [...set];
}

function sectionForKind(profile, kind) {
  if (!profile || typeof profile !== 'object') return {};
  if (kind === 'android') return profile.android || {};
  if (kind === 'headless') return profile.headless || {};
  return profile.web || {};
}

function configuredRole(profile, kind, deviceId) {
  const sec = sectionForKind(profile, kind);
  const dev = sec?.devices?.[deviceId];
  if (dev && typeof dev.role === 'string' && dev.role.trim()) return normalizeRole(dev.role);
  if (Array.isArray(sec?.hot_standby) && sec.hot_standby.includes(deviceId)) return 'hot_standby';
  const defRole = sec?.fleet_roles?.default_role ?? profile?.fleet_roles?.default_role;
  return normalizeRole(defRole);
}

function configuredRoleConfig(profile, kind, deviceId) {
  const globalCfg = profile?.fleet_roles || {};
  const sec = sectionForKind(profile, kind);
  const secCfg = sec?.fleet_roles || {};
  const dev = sec?.devices?.[deviceId] || {};
  const warmObj = dev.warm_in && typeof dev.warm_in === 'object' ? dev.warm_in : {};
  const standbyObj = dev.standby && typeof dev.standby === 'object' ? dev.standby : {};

  const role = configuredRole(profile, kind, deviceId);
  const rawHours = dev.warm_in_ramp_hours ?? warmObj.ramp_hours ?? secCfg.warm_in_ramp_hours ?? globalCfg.warm_in_ramp_hours;
  const warmInRampHours = Number.isFinite(Number(rawHours)) && Number(rawHours) > 0 ? Number(rawHours) : DEFAULT_WARM_IN_HOURS;

  const rawStart = dev.warm_in_start_factor ?? warmObj.start_factor ?? secCfg.warm_in_start_factor ?? globalCfg.warm_in_start_factor;
  const warmInStartFactor = Number.isFinite(Number(rawStart))
    ? Math.max(0.05, Math.min(1, Number(rawStart)))
    : DEFAULT_WARM_IN_START_FACTOR;

  const rawCurve = dev.warm_in_curve ?? warmObj.curve ?? secCfg.warm_in_curve ?? globalCfg.warm_in_curve;
  const warmInCurve = rawCurve === 'stepped' ? 'stepped' : 'linear';
  const warmInSteps = Array.isArray(dev.warm_in_steps ?? warmObj.steps) ? (dev.warm_in_steps ?? warmObj.steps) : null;

  const rawExclude = dev.warm_in_exclude_ops ?? warmObj.exclude_ops ?? secCfg.warm_in_exclude_ops ?? globalCfg.warm_in_exclude_ops;
  const warmInExcludeOps = Array.isArray(rawExclude)
    ? rawExclude.filter((x) => typeof x === 'string' && x.trim())
    : [...DEFAULT_WARM_IN_EXCLUDE_OPS];

  const warmInStartedAt = parseTimestamp(dev.warm_in_started_at ?? warmObj.started_at);

  const rawIdlePrio = dev.standby_allow_idle_priorities ?? standbyObj.allow_idle_priorities ?? secCfg.standby_allow_idle_priorities ?? globalCfg.standby_allow_idle_priorities;
  const standbyAllowIdlePriorities = Array.isArray(rawIdlePrio)
    ? rawIdlePrio.filter((x) => typeof x === 'string' && x.trim())
    : [...DEFAULT_STANDBY_IDLE_PRIORITIES];

  const rawPromPrio = dev.standby_promoted_priorities ?? standbyObj.promoted_priorities ?? secCfg.standby_promoted_priorities ?? globalCfg.standby_promoted_priorities;
  const standbyPromotedPriorities = Array.isArray(rawPromPrio) && rawPromPrio.length
    ? rawPromPrio.filter((x) => typeof x === 'string' && x.trim())
    : [...DEFAULT_STANDBY_PROMOTED_PRIORITIES];

  const rawMinHealthy = dev.standby_min_healthy_peers ?? standbyObj.min_healthy_peers ?? secCfg.standby_min_healthy_peers ?? globalCfg.standby_min_healthy_peers;
  const standbyMinHealthyPeers = Number.isInteger(Number(rawMinHealthy)) && Number(rawMinHealthy) > 0 ? Number(rawMinHealthy) : null;

  const rawMatchKind = dev.standby_match_kind ?? standbyObj.match_kind ?? secCfg.standby_match_kind ?? globalCfg.standby_match_kind;
  const standbyMatchKind = rawMatchKind === undefined ? true : Boolean(rawMatchKind);

  const rawPeers = dev.standby_peer_ids ?? standbyObj.peer_ids;
  const standbyPeerIds = Array.isArray(rawPeers) && rawPeers.length ? rawPeers.filter((x) => typeof x === 'string') : null;

  return {
    role,
    warm_in_started_at: warmInStartedAt,
    warm_in_ramp_hours: warmInRampHours,
    warm_in_start_factor: warmInStartFactor,
    warm_in_curve: warmInCurve,
    warm_in_steps: warmInSteps,
    warm_in_exclude_ops: warmInExcludeOps,
    standby_allow_idle_priorities: standbyAllowIdlePriorities,
    standby_promoted_priorities: standbyPromotedPriorities,
    standby_min_healthy_peers: standbyMinHealthyPeers,
    standby_match_kind: standbyMatchKind,
    standby_peer_ids: standbyPeerIds,
  };
}

function scaleCap(value, factor, { min = 1 } = {}) {
  if (!Number.isFinite(value) || value <= 0) return value;
  if (!Number.isFinite(factor) || factor >= 1) return value;
  if (factor <= 0) return 0;
  return Math.min(value, Math.max(min, Math.floor(value * factor)));
}

function computeWarmIn({
  startedAt,
  rampHours = DEFAULT_WARM_IN_HOURS,
  startFactor = DEFAULT_WARM_IN_START_FACTOR,
  curve = 'linear',
  steps = null,
  brakeRef = 0,
  brakeUntil = 0,
  now = Date.now(),
} = {}) {
  const rampMs = Math.max(1, Number(rampHours || DEFAULT_WARM_IN_HOURS) * HOUR);
  const startF = Math.max(0.05, Math.min(1, Number.isFinite(Number(startFactor)) ? Number(startFactor) : DEFAULT_WARM_IN_START_FACTOR));
  const parsedStart = parseTimestamp(startedAt);
  const bRef = Number.isFinite(Number(brakeRef)) ? Number(brakeRef) : 0;
  const bUntil = Number.isFinite(Number(brakeUntil)) ? Number(brakeUntil) : 0;
  const brakeAnchor = Math.max(bRef, bUntil);
  const currentlyBraked = bUntil > now;

  if (parsedStart === null) {
    return {
      active: true,
      completed: false,
      progress: 0,
      ramp_factor: round4(startF),
      effective_start: null,
      elapsed_ms: 0,
      remaining_ms: rampMs,
      brake_reset: false,
    };
  }

  // A platform brake occurring after warm-in started resets the 2h ramp anchor to
  // the end of the brake so a newly-braked device never skips ramp-up upon waking.
  const brakeReset = brakeAnchor > parsedStart;
  const effectiveStart = brakeReset ? brakeAnchor : parsedStart;

  if (currentlyBraked || now <= effectiveStart) {
    return {
      active: true,
      completed: false,
      progress: 0,
      ramp_factor: round4(startF),
      effective_start: effectiveStart,
      elapsed_ms: 0,
      remaining_ms: rampMs,
      brake_reset: brakeReset,
    };
  }

  const elapsedMs = Math.max(0, now - effectiveStart);
  const rawProgress = Math.min(1, elapsedMs / rampMs);
  const completed = rawProgress >= 1;

  let factor;
  if (completed) {
    factor = 1;
  } else if (curve === 'stepped') {
    const table = (Array.isArray(steps) && steps.length ? steps : DEFAULT_STEPPED_CURVE)
      .map((s) => (Array.isArray(s) ? [Number(s[0]), Number(s[1])] : [Number(s.at_fraction ?? (Number(s.at_min) * MIN) / rampMs), Number(s.factor)]))
      .filter(([p, f]) => Number.isFinite(p) && Number.isFinite(f))
      .sort((a, b) => a[0] - b[0]);
    factor = startF;
    for (const [p, f] of table) {
      if (rawProgress >= p) factor = Math.max(startF, Math.min(1, f));
    }
  } else {
    factor = startF + rawProgress * (1 - startF);
  }

  return {
    active: !completed,
    completed,
    progress: round4(rawProgress),
    ramp_factor: round4(Math.max(startF, Math.min(1, factor))),
    effective_start: effectiveStart,
    elapsed_ms: elapsedMs,
    remaining_ms: Math.max(0, effectiveStart + rampMs - now),
    brake_reset: brakeReset,
  };
}

function readStandbyDirective(file, now = Date.now()) {
  if (!file) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const promoted = parsed && typeof parsed.promoted === 'object' ? parsed.promoted : {};
    return Object.fromEntries(Object.entries(promoted).filter(([, e]) => e && Number(e.expires_at) > now));
  } catch {
    return {};
  }
}

function hasTable(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch {
    return false;
  }
}

function peerDegradedReason(db, row, sharedPlatforms, now) {
  if (!row) return 'unavailable';
  if (row.quarantined) return 'quarantined';
  const faults = parseJson(row.faults, {});
  if (sharedPlatforms.some((p) => Boolean(faults?.[p])) || (!sharedPlatforms.length && Object.keys(faults || {}).length > 0)) {
    return 'faulted';
  }
  if (row.health !== 'ready') return 'unavailable';
  if (hasTable(db, 'device_pacing')) {
    const p = db.prepare('SELECT brake_until, stopped_day FROM device_pacing WHERE device_id=?').get(row.id);
    if (p) {
      if (Number(p.brake_until) > now) return 'braked';
      if (p.stopped_day === localDay(now)) return 'stopped_day';
    }
  }
  if (hasTable(db, 'device_modes')) {
    const m = db.prepare('SELECT mode, until FROM device_modes WHERE device_id=?').get(row.id);
    if (m && m.mode === 'off' && (m.until === null || Number(m.until) > now)) return 'mode_off';
  }
  return null;
}

function evaluateStandbyPromotion({ db, profile, deviceId, kind, roleConfig, now, standbyFile = null, sharedExits = () => [] }) {
  if (!db) {
    return { promoted: false, reason: null, for_device_id: null, source: null, healthy_active_peers: [], degraded_active_peers: [] };
  }
  const allDevices = db.prepare('SELECT id, kind, health, quarantined, faults, capabilities FROM devices ORDER BY id').all();
  const selfRow = allDevices.find((d) => d.id === deviceId);
  const selfPlats = devicePlatforms(selfRow || { id: deviceId });

  // Two working phones on one exit look like one person with two accounts, so a standby stays put beside its own group.
  const exitGroups = sharedExits();
  const exitTaken = (id) => exitGroups.some((group) => group.includes(id)
    && allDevices.some((d) => d.id !== id && group.includes(d.id) && !peerDegradedReason(db, d, devicePlatforms(d), now)));
  const canCover = (row) => !peerDegradedReason(db, row, devicePlatforms(row), now) && !exitTaken(row.id);

  // A standby that is itself braked, faulted, quarantined, or unavailable cannot cover peers.
  if (selfRow && !canCover(selfRow)) {
    return { promoted: false, reason: null, for_device_id: null, source: null, healthy_active_peers: [], degraded_active_peers: [] };
  }

  // 1. Honor explicit non-expired brain directive (runtime/brain/standby.json).
  const directives = readStandbyDirective(standbyFile, now);
  if (directives[deviceId]) {
    const entry = directives[deviceId];
    return {
      promoted: true,
      reason: `directive:${entry.reason || 'STANDBY_PROMOTED'}`,
      for_device_id: entry.for_device_id || null,
      source: 'directive',
      healthy_active_peers: [],
      degraded_active_peers: entry.for_device_id ? [{ id: entry.for_device_id, reason: entry.reason || 'directive' }] : [],
    };
  }

  // 2. Automatic platform peer-health failover.
  const samePlatPeers = allDevices.filter((d) => {
    if (d.id === deviceId) return false;
    const plats = devicePlatforms(d);
    return selfPlats.some((p) => plats.includes(p));
  });

  const activeAll = samePlatPeers.filter((d) => configuredRole(profile, d.kind, d.id) === 'active');
  let activePeers;
  if (roleConfig.standby_peer_ids) {
    const wanted = new Set(roleConfig.standby_peer_ids);
    activePeers = samePlatPeers.filter((d) => wanted.has(d.id));
  } else if (roleConfig.standby_match_kind) {
    const sameKind = activeAll.filter((d) => d.kind === kind);
    activePeers = sameKind.length ? sameKind : activeAll;
  } else {
    activePeers = activeAll;
  }

  const healthy = [];
  const degraded = [];
  for (const peer of activePeers) {
    const shared = devicePlatforms(peer).filter((p) => selfPlats.includes(p));
    const why = peerDegradedReason(db, peer, shared, now);
    if (why) degraded.push({ id: peer.id, reason: why });
    else healthy.push(peer.id);
  }

  const needed = roleConfig.standby_min_healthy_peers !== null
    ? Math.max(0, roleConfig.standby_min_healthy_peers - healthy.length)
    : degraded.length;

  if (needed <= 0) {
    return { promoted: false, reason: null, for_device_id: null, source: null, healthy_active_peers: healthy, degraded_active_peers: degraded };
  }

  // Rank eligible (healthy, non-directive-promoted) standbys on the same platform/kind so
  // only as many standbys promote as active peers are degraded.
  const eligibleStandbys = allDevices
    .filter((d) => {
      if (configuredRole(profile, d.kind, d.id) !== 'hot_standby') return false;
      if (directives[d.id]) return false;
      if (roleConfig.standby_match_kind && d.kind !== kind && activeAll.some((a) => a.kind === kind)) return false;
      const plats = devicePlatforms(d);
      if (!selfPlats.some((p) => plats.includes(p))) return false;
      return canCover(d);
    })
    .map((d) => d.id)
    .sort();

  const rank = eligibleStandbys.indexOf(deviceId);
  const directiveCount = Object.keys(directives).filter((sid) => {
    const row = allDevices.find((d) => d.id === sid);
    return row && canCover(row) && devicePlatforms(row).some((p) => selfPlats.includes(p));
  }).length;
  const remainingNeeded = Math.max(0, needed - directiveCount);

  if (rank >= 0 && rank < remainingNeeded) {
    const target = degraded[rank] || degraded[0] || null;
    return {
      promoted: true,
      reason: target ? `peer_${target.reason}:${target.id}` : 'insufficient_active_capacity',
      for_device_id: target?.id || null,
      source: 'auto_failover',
      healthy_active_peers: healthy,
      degraded_active_peers: degraded,
    };
  }

  return { promoted: false, reason: null, for_device_id: null, source: null, healthy_active_peers: healthy, degraded_active_peers: degraded };
}

function resolveRoleStatus({ db, profile, deviceId, kind, pacingRow = null, now = Date.now(), standbyFile = null, sharedExits = undefined }) {
  const cfg = configuredRoleConfig(profile, kind, deviceId);

  if (cfg.role === 'warm_in') {
    const startedAt = cfg.warm_in_started_at ?? parseTimestamp(pacingRow?.warm_in_started_at);
    const brakeRef = Math.max(Number(pacingRow?.last_brake_at) || 0, Number(pacingRow?.brake_until) || 0);
    const warm = computeWarmIn({
      startedAt,
      rampHours: cfg.warm_in_ramp_hours,
      startFactor: cfg.warm_in_start_factor,
      curve: cfg.warm_in_curve,
      steps: cfg.warm_in_steps,
      brakeRef,
      brakeUntil: Number(pacingRow?.brake_until) || 0,
      now,
    });
    return {
      role: 'warm_in',
      effective_role: warm.completed ? 'active' : 'warm_in',
      warm_in_progress: warm.progress,
      ramp_factor: warm.ramp_factor,
      standby_promoted: false,
      promoted_reason: null,
      promoted_for: null,
      warm_in_started_at: warm.effective_start,
      warm_in_ramp_hours: cfg.warm_in_ramp_hours,
      warm_in_brake_reset: warm.brake_reset,
      warm_in_exclude_ops: warm.completed ? [] : cfg.warm_in_exclude_ops,
      standby_allow_idle_priorities: [],
      standby_promoted_priorities: cfg.standby_promoted_priorities,
    };
  }

  if (cfg.role === 'hot_standby') {
    const promo = evaluateStandbyPromotion({ db, profile, deviceId, kind, roleConfig: cfg, now, standbyFile, sharedExits });
    return {
      role: 'hot_standby',
      effective_role: promo.promoted ? 'active' : 'hot_standby',
      warm_in_progress: null,
      ramp_factor: promo.promoted ? 1 : 0,
      standby_promoted: promo.promoted,
      promoted_reason: promo.reason,
      promoted_for: promo.for_device_id,
      warm_in_started_at: null,
      warm_in_ramp_hours: null,
      warm_in_brake_reset: false,
      warm_in_exclude_ops: [],
      standby_allow_idle_priorities: cfg.standby_allow_idle_priorities,
      standby_promoted_priorities: cfg.standby_promoted_priorities,
    };
  }

  return {
    role: 'active',
    effective_role: 'active',
    warm_in_progress: null,
    ramp_factor: 1,
    standby_promoted: false,
    promoted_reason: null,
    promoted_for: null,
    warm_in_started_at: null,
    warm_in_ramp_hours: null,
    warm_in_brake_reset: false,
    warm_in_exclude_ops: [],
    standby_allow_idle_priorities: [],
    standby_promoted_priorities: cfg.standby_promoted_priorities,
  };
}

function listConfiguredStandbys(profile, kind = 'android') {
  const sec = sectionForKind(profile, kind);
  const out = new Set(Array.isArray(sec?.hot_standby) ? sec.hot_standby.filter((x) => typeof x === 'string') : []);
  if (sec?.devices && typeof sec.devices === 'object') {
    for (const [id, dev] of Object.entries(sec.devices)) {
      if (normalizeRole(dev?.role) === 'hot_standby') out.add(id);
    }
  }
  return [...out];
}

function defaultStandbyFile(store) {
  const dbName = store?.db?.name;
  if (!dbName || dbName === ':memory:') return null;
  return path.join(path.dirname(dbName), 'brain', 'standby.json');
}

module.exports = {
  ROLES,
  DEFAULT_ROLE,
  DEFAULT_WARM_IN_HOURS,
  DEFAULT_WARM_IN_START_FACTOR,
  DEFAULT_WARM_IN_EXCLUDE_OPS,
  DEFAULT_STANDBY_IDLE_PRIORITIES,
  DEFAULT_STANDBY_PROMOTED_PRIORITIES,
  normalizeRole,
  parseTimestamp,
  inferPlatform,
  devicePlatforms,
  configuredRole,
  configuredRoleConfig,
  scaleCap,
  computeWarmIn,
  readStandbyDirective,
  evaluateStandbyPromotion,
  resolveRoleStatus,
  listConfiguredStandbys,
  defaultStandbyFile,
};

