'use strict';
// Lean deterministic Pacer regression tests (Package 3A) + Vision error triage tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer, loadProfile, localDay } = require('../service/pacer');
const vt = require('../tools/watcher/vision_triage');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const REDMI = 'android:7e9c701e', OPPO = 'android:c7dee0b3';
const WEB_XHS = 'web:xhs:default', WEB_DY = 'web:douyin:default', WEB_BILI = 'web:bili:default';

function makeFleet(t, startIso = '2026-12-25T12:00:00+08:00', opts = {}) {
  let now = Date.parse(startIso);
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  for (const [id, kind, serial, plat] of [
    [REDMI, 'android', '7e9c701e', 'xiaohongshu'],
    [OPPO, 'android', 'c7dee0b3', 'xiaohongshu'],
    [WEB_XHS, 'web', null, 'xiaohongshu'],
    [WEB_DY, 'web', null, 'douyin'],
    [WEB_BILI, 'web', null, 'bili'],
  ]) {
    store.register({ id, kind, serial, capabilities: [{ platform: plat, operation: 'profile.posts' }, { platform: plat, operation: 'search.posts' }, { platform: plat, operation: 'link.resolve' }] });
  }
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5, ...opts });
  return { store, pacer, now: () => now, setNow: (v) => { now = v; }, advance: (ms) => { now += ms; } };
}

test('3A-1: independent per-platform ceilings & seeded daily +-10% jitter across all 5 active lanes', (t) => {
  const f = makeFleet(t);
  const expected = {
    [WEB_XHS]: { range: [145, 175], hourly: 20, reserve: { campaign: 10, normal: 30 }, search: { daily: 14, hourly: 3 } },
    [OPPO]: { range: [105, 130], hourly: 20, reserve: { campaign: 10, normal: 20 }, excludeSearch: true },
    [REDMI]: { range: [105, 130], hourly: 20, reserve: { campaign: 10, normal: 20 }, excludeSearch: true },
    [WEB_DY]: { range: [125, 145], hourly: 14, reserve: { campaign: 6, normal: 5 }, search: { daily: 7, hourly: 2 } },
    [WEB_BILI]: { range: [95, 115], hourly: 16, reserve: { campaign: 6, normal: 15 }, search: { daily: 8, hourly: 2 } },
  };
  for (const [id, exp] of Object.entries(expected)) {
    const caps = new Set();
    for (let d = 0; d < 14; d++) {
      const ts = f.now() + d * DAY;
      const dc = f.pacer.effectiveDailyCap(id, ts);
      assert.equal(dc.source, 'seeded');
      assert.equal(dc.tier, 'steady');
      assert.ok(dc.cap >= exp.range[0] && dc.cap <= exp.range[1], `${id} day ${d} cap ${dc.cap} in ${exp.range}`);
      // Deterministic on repeated calls for same day
      assert.equal(f.pacer.effectiveDailyCap(id, ts + 3 * HOUR).cap, dc.cap);
      caps.add(dc.cap);
    }
    assert.ok(caps.size >= 5, `${id} varies across 14 days (got ${caps.size} distinct values)`);
    assert.equal(f.pacer.effectiveHourlyCap(id, f.now()), exp.hourly);
    assert.deepEqual(f.pacer.reserveSpec(id), exp.reserve);
    if (exp.excludeSearch) assert.equal(f.pacer.excludes(id, 'search.posts', f.now()), true);
    else {
      const sc = f.pacer.opCap(id, 'search.posts', f.now());
      assert.equal(sc.daily, exp.search.daily);
      assert.equal(sc.hourly, exp.search.hourly);
    }
  }
});

test('3A-2: flat 24h 0.65x post-Class-C cap with zero compounding pace degradation (pace always 1)', (t) => {
  const f = makeFleet(t);
  const steadyDaily = f.pacer.effectiveDailyCap(REDMI, f.now()).cap;
  assert.equal(f.pacer.effectiveHourlyCap(REDMI, f.now()), 20);
  assert.equal(f.pacer.pace(REDMI, f.now()), 1);

  // Trigger hard Class C brake
  const brakeAt = f.now();
  f.pacer.started(REDMI, 'profile.posts', brakeAt);
  f.pacer.finished(REDMI, 'XHS_ACCOUNT_RESTRICTED', brakeAt, 'profile.posts');
  const vBrake = f.pacer.view(REDMI, brakeAt);
  assert.equal(vBrake.state, 'brake');
  assert.equal(vBrake.brake_class, 'C');
  assert.equal(vBrake.pace, 1, 'no compounding pace=0.64 drag');
  const brakeEnd = vBrake.brake_until;
  assert.ok(brakeEnd >= brakeAt + 8 * HOUR && brakeEnd <= brakeAt + 12 * HOUR);

  // 1h after brake ends -> flat 0.65x recovery cap
  const t1 = brakeEnd + HOUR;
  const rec1 = f.pacer.effectiveDailyCap(REDMI, t1);
  assert.equal(rec1.tier, 'recovery');
  assert.equal(rec1.cap, Math.round(steadyDaily * 0.65));
  assert.equal(f.pacer.effectiveHourlyCap(REDMI, t1), 13);
  assert.equal(f.pacer.view(REDMI, t1).pace, 1);

  // 23h after brake ends -> still 0.65x recovery
  assert.equal(f.pacer.effectiveDailyCap(REDMI, brakeEnd + 23 * HOUR).tier, 'recovery');

  // 24h+ after brake ends -> automatically restored to full 100% steady cap
  const t25 = brakeEnd + 25 * HOUR;
  const after24 = f.pacer.effectiveDailyCap(REDMI, t25);
  assert.equal(after24.tier, 'steady');
  assert.equal(f.pacer.effectiveHourlyCap(REDMI, t25), 20);
});

test('3A-3: 3-class safety brake separation & Campaign Express safety (bypasses break_until, respects cooldown_until & Android 8-15s gap_until)', (t) => {
  const f = makeFleet(t);
  f.advance(MIN);

  // Class A transient -> 2-5m cooldown_until, 0h brake, NEVER enters 24h recovery, NEVER bypassed by campaign
  f.pacer.started(OPPO, 'profile.posts', f.now());
  f.pacer.finished(OPPO, 'UI_BLOCKED_BY_OVERLAY', f.now(), 'profile.posts');
  const vA = f.pacer.view(OPPO, f.now());
  assert.equal(vA.state, 'break');
  assert.equal(vA.reason, 'safety_cooldown');
  assert.equal(vA.tier, 'steady');
  assert.equal(vA.brake_until, null);
  assert.equal(f.pacer.ready(OPPO, f.now() + 60000, { priority: 'campaign' }), false, 'campaign MUST respect safety cooldown_until');

  // Advance past Class A cooldown, trigger human burst break -> campaign respects Android 8-15s gap_until, then bypasses break_until
  f.advance(10 * MIN);
  f.store.db.prepare('UPDATE device_pacing SET burst_left=1 WHERE device_id=?').run(OPPO);
  f.pacer.started(OPPO, 'profile.posts', f.now());
  f.pacer.finished(OPPO, null, f.now(), 'profile.posts');
  assert.equal(f.pacer.state(OPPO, f.now() + 1000, { priority: 'normal' }).state, 'break');
  assert.equal(f.pacer.state(OPPO, f.now() + 5000, { priority: 'campaign' }).state, 'gap', 'campaign still obeys Android 8-15s gap_until floor');
  assert.equal(f.pacer.state(OPPO, f.now() + 16000, { priority: 'campaign' }).state, 'ready', 'campaign bypasses human break_until after gap_until');

  // Campaign Express gets +4/h burst over rolling hourly cap
  assert.equal(f.pacer.hourly(OPPO, f.now(), { priority: 'normal' }).cap, 20);
  assert.equal(f.pacer.hourly(OPPO, f.now(), { priority: 'campaign' }).cap, 24);

  // Scoped hasHardAuthFault preserves anonymous web:xhs reads
  f.pacer.row(WEB_XHS, f.now());
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED' }), WEB_XHS);
  assert.equal(f.pacer.state(WEB_XHS, f.now() + 60000, { priority: 'campaign', platform: 'xiaohongshu', anonymous: false }).state, 'fault');
  assert.equal(f.pacer.state(WEB_XHS, f.now() + 60000, { priority: 'campaign', platform: 'xiaohongshu', anonymous: true }).state, 'ready');

  // Class B soft: single XHS_NOTE_IDS_ALTERED -> 2-4h rest, NO 24h cap cut on first hit
  f.pacer.started(REDMI, 'profile.posts', f.now());
  f.pacer.finished(REDMI, 'XHS_NOTE_IDS_ALTERED', f.now(), 'profile.posts');
  const vB = f.pacer.view(REDMI, f.now());
  assert.equal(vB.state, 'brake');
  assert.equal(vB.brake_class, 'B');
  assert.equal(vB.tier, 'steady', 'first Class B soft hit never enters 24h 0.65x cap');

  // Class B op-only: Douyin search.posts verification -> 30-90m op cooldown, profile.posts keeps running
  f.pacer.started(WEB_DY, 'search.posts', f.now());
  f.pacer.finished(WEB_DY, 'VERIFICATION_REQUIRED', f.now(), 'search.posts');
  assert.equal(f.pacer.excludes(WEB_DY, 'search.posts', f.now() + MIN), true);
  assert.equal(f.pacer.excludes(WEB_DY, 'profile.posts', f.now() + MIN), false);
  assert.notEqual(f.pacer.view(WEB_DY, f.now() + MIN).state, 'brake');
});

test('3A-4: live legacy queue.db compatibility (dead columns untouched, stale rhythm-plan.json ignored, full API contract preserved)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-legacy-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-25T14:00:00+08:00');
  const dbPath = path.join(dir, 'queue.db');
  const store = new Store(dbPath, { now: () => now });
  t.after(() => store.close());
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });

  // Simulate legacy live queue.db schema with all historical dead columns populated (including pace=0.64!)
  store.db.exec(`CREATE TABLE device_pacing (
    device_id TEXT PRIMARY KEY, day INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    burst_left INTEGER NOT NULL DEFAULT 20, next_at INTEGER NOT NULL DEFAULT 0,
    break_until INTEGER NOT NULL DEFAULT 0, brake_until INTEGER NOT NULL DEFAULT 0,
    slow_until INTEGER NOT NULL DEFAULT 0, last_brake_at INTEGER, stopped_day INTEGER, reason TEXT,
    run_op TEXT, run_left INTEGER, session_end INTEGER, rest_until INTEGER,
    hour_start INTEGER, hour_count INTEGER, pace REAL, pace_prev REAL, pace_since INTEGER,
    pace_ceiling REAL, ceiling_until INTEGER, pace_freeze INTEGER, rate_times TEXT,
    op_times TEXT, op_next TEXT, hour_times TEXT, last_rate_limit_at INTEGER,
    warm_in_started_at INTEGER, last_brake_reason TEXT, last_hard_brake_at INTEGER,
    last_soft_brake_at INTEGER, brake_class TEXT, cooldown_until INTEGER, gap_until INTEGER
  )`);
  store.db.prepare(`INSERT INTO device_pacing(device_id,day,count,burst_left,pace,pace_ceiling,ceiling_until,pace_freeze,slow_until)
    VALUES (?,?,?,?,0.64,0.72,?,?,?)`).run(OPPO, localDay(now), 5, 10, now + 5 * DAY, now + 2 * DAY, now + DAY);

  // Stale rhythm-plan.json on disk must never crash or override pacer
  const stalePlan = path.join(dir, 'rhythm-plan.json');
  fs.writeFileSync(stalePlan, JSON.stringify({ devices: { [OPPO]: { day: localDay(now), daily_cap: 12, reason: 'stale llm throttle' } } }));

  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5, rhythmPlanFile: stalePlan });
  pacer.started(OPPO, 'profile.posts', now);
  pacer.finished(OPPO, null, now + 1000, 'profile.posts');

  const v = pacer.view(OPPO, now + 20000);
  const pl = pacer.plan(OPPO, now + 20000);
  // Required API contract fields
  for (const key of ['state', 'until', 'reason', 'count', 'cap', 'cap_source', 'tier', 'hourly_cap', 'hourly_used', 'hourly_remaining', 'hourly_reset_at', 'role', 'effective_role', 'brake_until', 'brake_class', 'last_brake_at', 'last_brake', 'reserve', 'op_caps', 'overflow_active', 'pace']) {
    assert.ok(key in v, `pacer.view() must expose ${key}`);
  }
  assert.equal(v.pace, 1, 'legacy pace=0.64 ignored');
  assert.ok(v.cap >= 105 && v.cap <= 130, `stale rhythm-plan cap=12 ignored, got ${v.cap}`);
  assert.equal(pl.speed_level, 1);
  assert.ok(Array.isArray(pl.blocks));

  // Verify dead columns were NOT overwritten by started/finished
  const raw = store.db.prepare('SELECT pace, pace_ceiling, slow_until, stopped_day, hour_start FROM device_pacing WHERE device_id=?').get(OPPO);
  assert.equal(raw.pace, 0.64, 'dead pace column never written');
  assert.equal(raw.pace_ceiling, 0.72, 'dead pace_ceiling column never written');
  assert.equal(raw.stopped_day, null, 'dead stopped_day column never written');
  assert.equal(raw.hour_start, null, 'dead hour_start column never written');
});

test('Q4: Vision phone error triage blocks dismiss_label on security_captcha and returns dismiss_label on harmless_popup', async () => {
  const cap = await vt.triagePhoneError({
    serial: 'fake', code: 'APP_WARNING_CANCEL_UNAVAILABLE', source: { base_url: 'http://fake', model: 'qwen' },
    pngBuffer: Buffer.alloc(2048, 1),
    askVision: async () => '{"class": "security_captcha", "dismiss_label": "X", "reason": "Slider verification dialog visible"}',
  });
  assert.equal(cap.class, 'security_captcha');
  assert.equal(cap.dismiss_label, null);

  const pop = await vt.triagePhoneError({
    serial: 'fake', code: 'APP_WARNING_CANCEL_UNAVAILABLE', source: { base_url: 'http://fake', model: 'qwen' },
    pngBuffer: Buffer.alloc(2048, 1),
    askVision: async () => '{"class": "harmless_popup", "dismiss_label": "暂不更新", "reason": "App update modal"}',
  });
  assert.equal(pop.class, 'harmless_popup');
  assert.equal(pop.dismiss_label, '暂不更新');
});
