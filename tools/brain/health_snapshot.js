'use strict';
// One picture of the whole fleet for the brain, the watcher and people: runtime/brain/health-snapshot.json.
// Read only: the queue database, the telemetry and the directive files are looked at and never written, and a table or
// a file that is missing leaves its part empty. No token, cookie, proxy, account or request text gets in: only the
// fields named here are copied, and a text from elsewhere has to look like a code.
const fs = require('node:fs');
const path = require('node:path');
const { readDirective, readPower } = require('./directives');
const { STATES, isFlapping } = require('./phone_power_fsm');
const { assertWritable } = require('./live_guard');
const { has } = require('./playbook_phone');
const { notReady, scopeOf, serves, XHS } = require('./playbook_fleet');
const { isAutonomous, isShadowMode } = require('./qwen_brain');
const { brakedDevices } = require('../watcher/brake_report');
const { queueDeadlineFindings, stuckExternalLeaseFindings } = require('../watcher/checkup');
const { readTelemetry } = require('../../service/device_telemetry_view');
const { devicePlatforms } = require('../../service/fleet_roles');
const { Pacer, loadProfile, applyWebAccountPacing, localDay } = require('../../service/pacer');

const SCHEMA = 'fleet_health_snapshot_v1';
const MIN = 60000;
const DAY = 24 * 60 * MIN;
const quietly = (fn, fallback) => { try { return fn() ?? fallback; } catch { return fallback; } };
const parse = (text) => quietly(() => JSON.parse(text), {});
const iso = (ms) => (ms > 0 && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const codeOf = (text) => /[A-Z][A-Z0-9_]{2,63}/.exec(String(text ?? ''))?.[0] || null;
const pick = (from, keys) => Object.fromEntries(keys.map((key) => [key, from?.[key] ?? null]));

// ---- pacing: the pacer's own answer without its writes. Only the service counts a day or raises a speed ----
function pacingReader({ db, runtime, env }, now) {
  const paced = has(db, 'device_pacing');
  const rowOf = (id) => (paced ? db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(id) : null) || {};
  const repeats = new Map(quietly(() => brakedDevices(db, now), []).map((b) => [b.device_id, b.repeat]));
  const pacer = paced ? quietly(() => {
    let profile = loadProfile(env.CRAWLER_PACING_PROFILE || process.env.CRAWLER_PACING_PROFILE || 'human_v1');
    if (db.prepare("SELECT 1 FROM devices WHERE id GLOB 'web:xhs:*' AND id<>'web:xhs:default'").get()) {
      profile = applyWebAccountPacing(profile, require('../../service/web_adapters').loadXhsWebAccounts({ env }));
    }
    return Object.assign(Object.create(Pacer.prototype), {
      store: { db }, profile, random: () => 0.5, now: () => now, _rhythmCache: { at: 0, data: null },
      rhythmPlanFile: path.join(runtime, 'watcher', 'rhythm-plan.json'), standbyFile: path.join(runtime, 'brain', 'standby.json'),
      row(id) {
        const row = { count: 0, brake_until: 0, stopped_day: null, reason: null, rest_until: 0, break_until: 0, next_at: 0, ...rowOf(id) };
        return row.day === localDay(now) ? row : { ...row, count: 0 };
      },
      pace(id) { return Math.min(this.settings(id).speed?.max ?? 1, rowOf(id).pace || 1); },
    });
  }, null) : null;
  return (id) => {
    const row = rowOf(id);
    const braked = row.brake_until > now;
    const seen = {
      state: braked ? 'brake' : 'ready', reason: braked ? codeOf(row.reason) : null, brake_until: braked ? iso(row.brake_until) : null, repeat: repeats.get(id) ?? null,
      day_used: row.day === localDay(now) ? row.count : 0, day_cap: null, hour_used: 0, hour_cap: null,
    };
    // An older table without the newer columns still says whether the device is braked.
    return !pacer ? seen : quietly(() => {
      const state = pacer.state(id, now);
      const hour = pacer.hourly(id, now);
      return { ...seen, state: state.state, reason: codeOf(state.reason), day_cap: pacer.effectiveDailyCap(id, now).cap ?? null, hour_used: hour.used, hour_cap: hour.cap || null };
    }, seen);
  };
}

// ---- one device ----
// For a phone the power state does not know yet. Events are numbered by time: the last one before `since`, by the index on
// it, is where the walk ends. By `ORDER BY seq` SQLite would sort everything older first (12 ms instead of 0.02).
const dropsSince = (db, id, since) => quietly(() => db.prepare(`SELECT count(*) n FROM events WHERE json_extract(payload,'$.device_id')=@id
  AND seq>coalesce((SELECT seq FROM events WHERE created<=@since ORDER BY created DESC,seq DESC LIMIT 1),0)
  AND type='device.presence' AND json_extract(payload,'$.present')=0`).get({ id, since }).n, 0);
function phoneParts(ctx, d, telemetry, now) {
  const seen = telemetry[d.serial];
  const t = seen && !seen.stale ? seen : {};
  const power = ctx.powerState?.(d.id) || {};
  const flapping = isFlapping(power) || !!readPower(ctx, 'flapping')[d.id];
  return {
    usb: {
      port: t.usb?.port ?? null, disconnects_30m: power.drops_30m ?? dropsSince(ctx.db, d.id, now - 30 * MIN),
      disconnects_24h: power.disconnects_24h ?? dropsSince(ctx.db, d.id, now - DAY), flap_state: flapping ? STATES.USB_FLAPPING : STATES.NORMAL,
    },
    power: {
      ...pick(t.battery, ['level_pct', 'status', 'powered', 'charge_switch_suspended', 'vbus_mv', 'input_settled_ma']),
      ...(t.battery ? {} : { level_pct: power.level_pct ?? null }), discharge_pct_per_h: power.discharge_pct_per_h ?? null, power_state: power.state || STATES.NORMAL,
    },
    display: { ...pick(t.display, ['wakefulness', 'brightness', 'locked']), stays_awake: t.stays_awake ?? null, ...((fg => (fg ? { foreground_activity: fg } : {}))(t.display?.foreground_activity ?? quietly(() => ctx.foregroundActivity?.(d.id, d.serial), null))) },
    network: { ...pick(t.network, ['wifi_enabled', 'rssi']), proxy_ok: ctx.proxyOk?.(d.id) ?? null },
    runtime: { xhs_bg_cpu_pct: t.runtime?.xhs_bg_cpu_pct ?? null },
  };
}

// ---- one platform ----
// By how soon the next read can start.
const SOONEST = ['ready', 'gap', 'break', 'rate_cap', 'hourly_cap', 'rest', 'sleep', 'daily_cap', 'standby', 'brake'];
function tierStatus(platform, { android_ready = 0, web_ready = 0 }, anyReady = web_ready > 0) {
  if (platform !== XHS) return anyReady ? 'HEALTHY' : 'EXHAUSTED';
  if (android_ready) return web_ready ? 'HEALTHY' : 'WEB_EXHAUSTED';
  return web_ready ? 'ANDROID_EXHAUSTED' : 'ALL_EXHAUSTED';
}
// `rows`: { view: the device's entry, out: why it cannot work, or null }. A device at a cap or in a gap is ready: it only waits.
function platformView(platform, rows) {
  const phones = rows.filter((r) => r.view.kind === 'android');
  const web = rows.filter((r) => r.view.kind !== 'android');
  const up = web.filter((r) => !r.out);
  const count = (list, test) => list.filter(test).length;
  const states = up.map((r) => r.view.pacing.state).sort((a, b) => SOONEST.indexOf(a) - SOONEST.indexOf(b));
  const tiers = {
    ...(platform === XHS ? {
      android_ready: count(phones, (r) => !r.out), android_braked: count(phones, (r) => !!r.view.pacing.brake_until),
      android_faulted: count(phones, (r) => r.view.quarantined || Object.keys(r.view.faults).length > 0),
    } : {}),
    web_ready: up.length, web_state: states[0] || web[0]?.out.toLowerCase() || null,
  };
  return { ...tiers, tier_status: tierStatus(platform, tiers, rows.some((r) => !r.out)) };
}

// Two of these read whole tables: the caller may keep the answer for a while (ctx.queue).
function queueFacts(db, now) {
  return {
    waiting_resources: quietly(() => db.prepare("SELECT count(*) n FROM requests WHERE state='waiting_resources'").get().n, 0),
    queue_deadlines_6h: quietly(() => queueDeadlineFindings(db, now, 1).reduce((n, f) => n + f.numbers.queue_deadline_6h, 0), 0),
    // Held by a console for too long, or over for a minute and still there.
    stuck_leases: quietly(() => stuckExternalLeaseFindings(db, now).length + db.prepare('SELECT count(*) n FROM leases WHERE expires<=?').get(now - MIN).n, 0),
  };
}

function directiveView(ctx) {
  const each = (entries, view) => Object.fromEntries(Object.entries(entries).map(([key, e]) => [key, { ...view(e), since: iso(e.since), until: iso(e.expires_at) }]));
  const power = (field) => each(readPower(ctx, field), (e) => pick(e, ['state', 'level_pct']));
  return {
    backpressure: each(readDirective(ctx, 'backpressure', 'platforms'), (e) => ({ scope: scopeOf(e), reason: codeOf(e.reason), pause_min: e.pause_min ?? null, ready_devices: e.ready_devices ?? null })),
    overflow: each(readDirective(ctx, 'overflow', 'rebalance'), (e) => ({ from_device_id: e.from_device_id, peer_lanes: e.peer_lanes || [], reason: codeOf(e.reason) })),
    poison_targets: each(readDirective(ctx, 'poison-targets', 'targets'), (e) => ({ platform: e.platform, target: e.target, reason: codeOf(e.reason), consecutive_failures: e.consecutive_failures ?? 0 })),
    standby: each(readDirective(ctx, 'standby', 'promoted'), (e) => ({ for_device_id: e.for_device_id, reason: codeOf(e.reason) })),
    power: { battery: power('battery'), cover: power('cover'), flapping: power('flapping') },
  };
}

// ctx: { db, runtime, env, brain?(), powerState?(id), proxyOk?(id), model?(), alerts?(), queue?() }
function buildHealthSnapshot(source, now = source.now?.() ?? Date.now()) {
  const ctx = { ...source, env: source.env || {}, now: () => now };
  const pacing = quietly(() => pacingReader(ctx, now), () => ({ state: 'unknown' }));
  const telemetry = readTelemetry(path.join(ctx.runtime, 'watcher', 'device-telemetry.json'), { now });
  const rows = quietly(() => ctx.db.prepare('SELECT * FROM devices ORDER BY kind,id').all(), []).map((d) => {
    const faults = Object.fromEntries(Object.entries(parse(d.faults || '{}')).map(([platform, code]) => [platform.slice(0, 20), codeOf(code) || 'FAULT']));
    const belongs = devicePlatforms(d);
    // Counted where it can work, as for the collectors' wait. The anonymous reader of a platform keeps its row while the
    // logged-in web session reads instead, and offers nothing (headless_adapters.js).
    const platforms = belongs.filter((p) => serves(d, p));
    const view = { id: d.id, kind: d.kind, platform: belongs[0] || null, health: d.health, faults, quarantined: !!d.quarantined, pacing: pacing(d.id), ...(d.kind === 'android' ? phoneParts(ctx, d, telemetry, now) : {}) };
    return { view, platforms, out: quietly(() => notReady(ctx, d), null) };
  });
  const platforms = [...new Set([XHS, 'douyin', 'bili', ...rows.flatMap((r) => r.platforms)])].filter((p) => rows.some((r) => r.platforms.includes(p)));
  const score = quietly(() => ctx.brain?.().scorecard(now - DAY, now), {});
  const model = quietly(() => ctx.model?.(), {});
  return {
    schema: SCHEMA,
    generated_at: new Date(now).toISOString(),
    model: { name: model.name || null, up: model.up ?? null, lane: 'interactive' },
    platforms: Object.fromEntries(platforms.map((p) => [p, platformView(p, rows.filter((r) => r.platforms.includes(p)))])),
    devices: rows.map((r) => r.view),
    queue: quietly(() => ctx.queue?.(), null) || queueFacts(ctx.db, now),
    directives: directiveView(ctx),
    brain: {
      autonomous: isAutonomous(ctx.env), shadow_mode: isShadowMode(ctx.env), open_breakers: score.open_breakers || [],
      active_incidents: Object.entries(quietly(() => ctx.alerts?.(), {})).map(([device_id, value]) => ({ device_id, code: codeOf(value) })),
      healed_24h_real: score.healed_real || 0, escalations_24h: score.escalations || 0,
    },
  };
}

function writeHealthSnapshot({ runtime }, snapshot) {
  const file = path.join(runtime, 'brain', 'health-snapshot.json');
  assertWritable(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + '.tmp', JSON.stringify(snapshot, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return file;
}

// What a reader has to hear of at once: a device that went or came back, a brake, a fault, a power state, a wait.
const stateKey = (s) => JSON.stringify([
  Object.values(s.platforms).map((p) => [p.tier_status, p.android_ready]),
  s.devices.map((d) => [d.id, d.health, d.faults, d.quarantined, d.pacing.brake_until, d.usb?.flap_state, d.usb?.disconnects_30m, d.power?.power_state]),
  Object.entries(s.directives.backpressure).map(([platform, e]) => [platform, e.scope]), Object.keys(s.directives.standby), s.brain.open_breakers, s.model.up,
]);

module.exports = { SCHEMA, buildHealthSnapshot, writeHealthSnapshot, queueFacts, tierStatus, stateKey, codeOf };
