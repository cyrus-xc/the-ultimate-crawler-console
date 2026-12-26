'use strict';
// Lean fleet role policy (active vs hot_standby) and device platform helpers.
const fs = require('node:fs'), path = require('node:path');
const { heldUntil } = require('./charge_hold');
const { shouldParkAll, shouldShedNonCampaign } = require('../tools/brain/phone_power_fsm');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, OFFSET = 8 * HOUR;
const localDay = (now) => Math.floor((now + OFFSET) / DAY) * DAY - OFFSET;
const ROLES = Object.freeze(['active', 'hot_standby']);
const DEFAULT_ROLE = 'active', UNLISTED = 'unlisted';
const DEFAULT_STANDBY_IDLE_PRIORITIES = Object.freeze([]);
const DEFAULT_STANDBY_PROMOTED_PRIORITIES = Object.freeze(['campaign', 'normal', 'background']);
const standbyPromoteAwayMs = 10 * MIN, standbyDemoteDwellMs = 30 * MIN;

const parseJson = (t, fb) => { if (typeof t !== 'string') return t && typeof t === 'object' ? t : fb; try { return JSON.parse(t) ?? fb; } catch { return fb; } };
const normalizeRole = (raw) => { const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''; return ROLES.includes(s) ? s : DEFAULT_ROLE; };
function inferPlatform(deviceId) {
  const id = String(deviceId || '');
  if (id.startsWith('android:') || id.startsWith('web:xhs:')) return 'xiaohongshu';
  if (id.startsWith('web:douyin:')) return 'douyin';
  if (id.startsWith('web:bili:') || id.startsWith('headless:bili')) return 'bili';
  if (id.startsWith('web:youtube:') || id.startsWith('headless:youtube')) return 'youtube';
  return null;
}
function devicePlatforms(row) {
  const caps = parseJson(row?.capabilities, []), set = new Set();
  if (Array.isArray(caps)) for (const c of caps) if (c && typeof c.platform === 'string' && c.platform.trim()) set.add(c.platform.trim());
  if (!set.size) { const inf = inferPlatform(row?.id); if (inf) set.add(inf); }
  return [...set];
}
const sectionForKind = (profile, kind) => (!profile || typeof profile !== 'object') ? {} : kind === 'android' ? (profile.android || {}) : kind === 'headless' ? (profile.headless || {}) : (profile.web || {});
function configuredRole(profile, kind, deviceId) {
  const sec = sectionForKind(profile, kind), dev = sec?.devices?.[deviceId];
  const standby = Array.isArray(sec?.hot_standby) && sec.hot_standby.includes(deviceId);
  const named = (map) => !Object.keys(map || {}).length || !!map[deviceId];
  if (kind === 'android' && !((named(sec?.devices) || standby) && named(sec?.sleep))) return UNLISTED;
  if (dev && typeof dev.role === 'string' && dev.role.trim()) return normalizeRole(dev.role);
  if (standby) return 'hot_standby';
  return normalizeRole(sec?.fleet_roles?.default_role ?? profile?.fleet_roles?.default_role);
}
function configuredRoleConfig(profile, kind, deviceId) {
  const g = profile?.fleet_roles || {}, sec = sectionForKind(profile, kind), sc = sec?.fleet_roles || {}, dev = sec?.devices?.[deviceId] || {}, st = dev.standby && typeof dev.standby === 'object' ? dev.standby : {};
  const list = (v, def) => Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : [...def];
  const rawMin = dev.standby_min_healthy_peers ?? st.min_healthy_peers ?? sc.standby_min_healthy_peers ?? g.standby_min_healthy_peers;
  const rawMatch = dev.standby_match_kind ?? st.match_kind ?? sc.standby_match_kind ?? g.standby_match_kind;
  const rawPeers = dev.standby_peer_ids ?? st.peer_ids;
  const prom = list(dev.standby_promoted_priorities ?? st.promoted_priorities ?? sc.standby_promoted_priorities ?? g.standby_promoted_priorities, DEFAULT_STANDBY_PROMOTED_PRIORITIES);
  return {
    role: configuredRole(profile, kind, deviceId),
    standby_allow_idle_priorities: list(dev.standby_allow_idle_priorities ?? st.allow_idle_priorities ?? sc.standby_allow_idle_priorities ?? g.standby_allow_idle_priorities, DEFAULT_STANDBY_IDLE_PRIORITIES),
    standby_promoted_priorities: prom.length ? prom : [...DEFAULT_STANDBY_PROMOTED_PRIORITIES],
    standby_min_healthy_peers: Number.isInteger(Number(rawMin)) && Number(rawMin) > 0 ? Number(rawMin) : null,
    standby_match_kind: rawMatch === undefined ? true : Boolean(rawMatch),
    standby_peer_ids: Array.isArray(rawPeers) && rawPeers.length ? rawPeers.filter((x) => typeof x === 'string') : null,
  };
}
function readEntries(file, field, now) {
  if (!file) return {};
  try {
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'))?.[field];
    return entries && typeof entries === 'object' ? Object.fromEntries(Object.entries(entries).filter(([, e]) => e && Number(e.expires_at) > now)) : {};
  } catch { return {}; }
}
const readStandbyDirective = (file, now = Date.now()) => readEntries(file, 'promoted', now);
const readPowerField = (standbyFile, field, now) => (standbyFile ? readEntries(path.join(path.dirname(standbyFile), 'power-state.json'), field, now) : {});
const readPowerBattery = (standbyFile, now = Date.now()) => readPowerField(standbyFile, 'battery', now);
const hasTable = (db, name) => { try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); } catch { return false; } };
const chargeHoldOf = (db, id) => { try { return db.prepare('SELECT started,ended FROM device_charge_hold WHERE device_id=?').get(id) || null; } catch { return null; } };
function* eventsBack(db, id, size = 200) {
  const page = db.prepare("SELECT seq,type,created,json_extract(payload,'$.present') present,json_extract(payload,'$.usb_blip') usb_blip FROM events WHERE json_extract(payload,'$.device_id')=? AND seq<? ORDER BY seq DESC LIMIT ?");
  for (let before = Number.MAX_SAFE_INTEGER; ;) {
    const rows = page.all(id, before, size); yield* rows; if (rows.length < size) return; before = rows.at(-1).seq;
  }
}
function walkPresence(db, row, now) {
  if (heldUntil(db, row.id, now)) return false;
  const hold = chargeHoldOf(db, row.id);
  let there = row.health !== 'disconnected', end = now, found = false;
  for (const e of eventsBack(db, row.id)) {
    if (there && end - e.created >= standbyDemoteDwellMs) return false;
    if (there && e.usb_blip) return true;
    if (e.type !== 'device.presence' || Boolean(e.present) !== there) continue;
    const inHold = !there && hold?.ended && e.created >= hold.started && e.created <= hold.ended;
    if (!there && end - (inHold ? hold.ended : e.created) >= standbyPromoteAwayMs) return true;
    there = !there; end = e.created; found = true;
  }
  return row.health === 'disconnected' && !found;
}
const walked = new WeakMap();
function settledAway(db, row, now) {
  if (!['ready', 'disconnected'].includes(row.health)) return false;
  if (!walked.has(db)) walked.set(db, new Map());
  const seen = walked.get(db).get(row.id);
  if (seen && seen.health === row.health && now >= seen.at && now - seen.at < 30000) return seen.away;
  const away = walkPresence(db, row, now);
  walked.get(db).set(row.id, { health: row.health, at: now, away });
  return away;
}
function stoppedReason(db, row, sharedPlatforms, now) {
  if (!row) return 'unavailable';
  if (row.quarantined) return 'quarantined';
  const faults = parseJson(row.faults, {});
  if (sharedPlatforms.some((p) => Boolean(faults?.[p])) || (!sharedPlatforms.length && Object.keys(faults || {}).length > 0)) return 'faulted';
  if (row.health !== 'ready' && (row.health !== 'disconnected' || settledAway(db, row, now))) return 'unavailable';
  if (hasTable(db, 'device_pacing')) {
    const p = db.prepare('SELECT brake_until, stopped_day FROM device_pacing WHERE device_id=?').get(row.id);
    if (p) { if (Number(p.brake_until) > now) return 'braked'; if (p.stopped_day === localDay(now)) return 'stopped_day'; }
  }
  if (hasTable(db, 'device_modes')) {
    const m = db.prepare('SELECT mode, until FROM device_modes WHERE device_id=?').get(row.id);
    if (m && m.mode === 'off' && (m.until === null || Number(m.until) > now)) return 'mode_off';
  }
  return null;
}
function evaluateStandbyPromotion({ db, profile, deviceId, kind, roleConfig, now, standbyFile = null, sharedExits = () => [], asleep = () => false }) {
  const empty = { promoted: false, reason: null, for_device_id: null, source: null, healthy_active_peers: [], degraded_active_peers: [] };
  if (!db) return empty;
  const all = db.prepare('SELECT id, kind, health, quarantined, faults, capabilities FROM devices ORDER BY id').all();
  const selfRow = all.find((d) => d.id === deviceId), selfPlats = devicePlatforms(selfRow || { id: deviceId });
  const exits = sharedExits(), dirs = readStandbyDirective(standbyFile, now), bat = readPowerBattery(standbyFile, now), cover = readPowerField(standbyFile, 'cover', now);
  const nearlyEmpty = (id) => shouldShedNonCampaign(bat[id]) || shouldShedNonCampaign(cover[id]);
  const sameExit = (a, b) => a !== b && exits.some((g) => g.includes(a) && g.includes(b));
  const waits = (d) => configuredRole(profile, d.kind, d.id) === 'hot_standby' && !dirs[d.id] && !configuredRoleConfig(profile, d.kind, d.id).standby_allow_idle_priorities.length;
  const exitTaken = (id, chosen) => chosen.some((o) => sameExit(id, o)) || all.some((d) => sameExit(id, d.id) && !waits(d) && !shouldParkAll(bat[d.id]) && !stoppedReason(db, d, devicePlatforms(d), now));
  const canCover = (r, chosen = []) => r.health === 'ready' && !asleep(r.id) && !stoppedReason(db, r, devicePlatforms(r), now) && !shouldShedNonCampaign(bat[r.id]) && !exitTaken(r.id, chosen);
  if (selfRow && !canCover(selfRow)) return empty;
  if (dirs[deviceId]) { const e = dirs[deviceId]; return { promoted: true, reason: `directive:${e.reason || 'STANDBY_PROMOTED'}`, for_device_id: e.for_device_id || null, source: 'directive', healthy_active_peers: [], degraded_active_peers: e.for_device_id ? [{ id: e.for_device_id, reason: e.reason || 'directive' }] : [] }; }
  const samePlat = all.filter((d) => d.id !== deviceId && selfPlats.some((p) => devicePlatforms(d).includes(p)));
  const activeAll = samePlat.filter((d) => configuredRole(profile, d.kind, d.id) === 'active');
  const activePeers = roleConfig.standby_peer_ids ? samePlat.filter((d) => roleConfig.standby_peer_ids.includes(d.id))
    : (roleConfig.standby_match_kind && activeAll.some((d) => d.kind === kind) ? activeAll.filter((d) => d.kind === kind) : activeAll);
  const healthy = [], degraded = [];
  for (const peer of activePeers) {
    const why = stoppedReason(db, peer, devicePlatforms(peer).filter((p) => selfPlats.includes(p)), now) || (settledAway(db, peer, now) ? 'unavailable' : (nearlyEmpty(peer.id) ? 'low_battery' : null));
    if (why) degraded.push({ id: peer.id, reason: why }); else healthy.push(peer.id);
  }
  const needed = roleConfig.standby_min_healthy_peers !== null ? Math.max(0, roleConfig.standby_min_healthy_peers - healthy.length) : degraded.length;
  if (needed <= 0) return { ...empty, healthy_active_peers: healthy, degraded_active_peers: degraded };
  const eligible = [];
  for (const d of all) {
    if (configuredRole(profile, d.kind, d.id) !== 'hot_standby' || dirs[d.id]) continue;
    if (roleConfig.standby_match_kind && d.kind !== kind && activeAll.some((a) => a.kind === kind)) continue;
    if (selfPlats.some((p) => devicePlatforms(d).includes(p)) && canCover(d, eligible)) eligible.push(d.id);
  }
  const dirCount = Object.keys(dirs).filter((sid) => { const r = all.find((d) => d.id === sid); return r && canCover(r) && devicePlatforms(r).some((p) => selfPlats.includes(p)); }).length;
  const rank = eligible.indexOf(deviceId);
  if (rank >= 0 && rank < Math.max(0, needed - dirCount)) {
    const target = degraded[rank] || degraded[0] || null;
    return { promoted: true, reason: target ? `peer_${target.reason}:${target.id}` : 'insufficient_active_capacity', for_device_id: target?.id || null, source: 'auto_failover', healthy_active_peers: healthy, degraded_active_peers: degraded };
  }
  return { ...empty, healthy_active_peers: healthy, degraded_active_peers: degraded };
}
function resolveRoleStatus({ db, profile, deviceId, kind, now = Date.now(), standbyFile = null, sharedExits = undefined, asleep = undefined }) {
  const cfg = configuredRoleConfig(profile, kind, deviceId);
  if (cfg.role === 'hot_standby') {
    const promo = evaluateStandbyPromotion({ db, profile, deviceId, kind, roleConfig: cfg, now, standbyFile, sharedExits, asleep });
    return { role: 'hot_standby', effective_role: promo.promoted ? 'active' : 'hot_standby', warm_in_progress: null, ramp_factor: promo.promoted ? 1 : 0, standby_promoted: promo.promoted, promoted_reason: promo.reason, promoted_for: promo.for_device_id, standby_allow_idle_priorities: cfg.standby_allow_idle_priorities, standby_promoted_priorities: cfg.standby_promoted_priorities };
  }
  return { role: cfg.role, effective_role: cfg.role, warm_in_progress: null, ramp_factor: cfg.role === UNLISTED ? 0 : 1, standby_promoted: false, promoted_reason: null, promoted_for: null, standby_allow_idle_priorities: [], standby_promoted_priorities: cfg.standby_promoted_priorities };
}
function listConfiguredStandbys(profile, kind = 'android') {
  const sec = sectionForKind(profile, kind), out = new Set(Array.isArray(sec?.hot_standby) ? sec.hot_standby.filter((x) => typeof x === 'string') : []);
  if (sec?.devices && typeof sec.devices === 'object') for (const [id, dev] of Object.entries(sec.devices)) if (normalizeRole(dev?.role) === 'hot_standby') out.add(id);
  return [...out];
}
const defaultStandbyFile = (store) => (!store?.db?.name || store.db.name === ':memory:') ? null : path.join(path.dirname(store.db.name), 'brain', 'standby.json');

module.exports = { ROLES, DEFAULT_ROLE, UNLISTED, DEFAULT_STANDBY_IDLE_PRIORITIES, DEFAULT_STANDBY_PROMOTED_PRIORITIES, normalizeRole, inferPlatform, devicePlatforms, configuredRole, configuredRoleConfig, readStandbyDirective, readPowerBattery, evaluateStandbyPromotion, resolveRoleStatus, listConfiguredStandbys, defaultStandbyFile, settledAway, standbyPromoteAwayMs, standbyDemoteDwellMs };
