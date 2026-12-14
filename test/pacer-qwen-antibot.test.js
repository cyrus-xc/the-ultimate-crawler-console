'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const bp = require('../tools/watcher/behavior_planner');
const vt = require('../tools/watcher/vision_triage');

const HOUR = 3600000, DAY = 24 * HOUR;

test('Q1: phone recovery_tier [68,92] counts 48 clean active hours AFTER brake_until and auto-promotes to steady [102,138]', t => {
  let now = Date.parse('2026-12-25T12:00:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  const phone = 'android:7e9c701e';
  store.register({ id: phone, kind: 'android', serial: 's', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  // Clean initially -> steady [102, 138]
  const steady = pacer.effectiveDailyCap(phone, now);
  assert.equal(steady.tier, 'steady');
  assert.ok(steady.cap >= 102 && steady.cap <= 138, `steady cap ${steady.cap} in [102,138]`);
  const sh = pacer.effectiveHourlyCap(phone, now);
  assert.ok(sh >= 14 && sh <= 22, `steady hourly ${sh} in [14,22]`);

  // Trigger a brake (e.g. 24h brake_until) -> must stay in recovery_tier for 48 clean hours AFTER brake_until!
  pacer.finished(phone, 'VERIFICATION_REQUIRED', now, 'profile.posts');
  const row = store.db.prepare('SELECT last_brake_at, brake_until FROM device_pacing WHERE device_id=?').get(phone);
  const brakeEnd = Math.max(row.last_brake_at || 0, row.brake_until || 0);
  assert.ok(brakeEnd >= now);

  // 1h after brake lifts -> STILL in recovery [68, 92]
  const rec1 = pacer.effectiveDailyCap(phone, brakeEnd + 1 * HOUR);
  assert.equal(rec1.tier, 'recovery');
  assert.ok(rec1.cap >= 68 && rec1.cap <= 92, `recovery cap ${rec1.cap} in [68,92]`);
  const rh = pacer.effectiveHourlyCap(phone, brakeEnd + 1 * HOUR);
  assert.ok(rh >= 10 && rh <= 16, `recovery hourly ${rh} in [10,16]`);

  // 47h after brake lifts -> STILL recovery
  assert.equal(pacer.effectiveDailyCap(phone, brakeEnd + 47 * HOUR).tier, 'recovery');

  // 49h clean after brake lifts -> AUTO-PROMOTED to steady [102, 138]!
  const promoted = pacer.effectiveDailyCap(phone, brakeEnd + 49 * HOUR);
  assert.equal(promoted.tier, 'steady', 'auto-promotes after 48 clean hours post-brake');
  assert.ok(promoted.cap >= 102 && promoted.cap <= 138);
});

test('Q1: OPPO keeps search.posts excluded during probation while still honoring 80->120 recovery_tier promotion', t => {
  const now = Date.parse('2026-12-19T12:00:00+08:00'); // inside OPPO's 12-23 probation, >48h clean if no brake
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  const oppo = 'android:c7dee0b3';
  store.register({ id: oppo, kind: 'android', serial: 'o', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }, { platform: 'xiaohongshu', operation: 'search.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });

  assert.equal(pacer.excludes(oppo, 'search.posts', now), true, 'OPPO must still exclude search.posts through 12-23');
  assert.equal(pacer.excludes(oppo, 'profile.posts', now), false, 'OPPO allows profile.posts');
  const dc = pacer.effectiveDailyCap(oppo, now);
  assert.equal(dc.tier, 'steady', 'OPPO auto-promotes to steady [102,138] when >48h clean even before 12-23');
  assert.ok(dc.cap >= 102 && dc.cap <= 138);
});

test('Q1: 14-day RNG simulation produces genuinely varied daily & hourly caps (zero flatline bot pattern)', t => {
  const start = Date.parse('2026-12-25T12:00:00+08:00');
  const store = new Store(':memory:', { now: () => start, leaseMs: 30000 });
  t.after(() => store.close());
  const phone = 'android:c7dee0b3';
  store.register({ id: phone, kind: 'android', serial: 's', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { random: () => 0.5 });

  const caps = [];
  for (let d = 0; d < 14; d++) {
    const res = pacer.effectiveDailyCap(phone, start + d * DAY);
    assert.ok(res.cap >= 102 && res.cap <= 138);
    caps.push(res.cap);
  }
  const unique = new Set(caps).size;
  const mean = caps.reduce((a, b) => a + b, 0) / caps.length;
  const std = Math.sqrt(caps.reduce((s, x) => s + (x - mean) ** 2, 0) / caps.length);
  assert.ok(unique >= 8, `expected >= 8 distinct daily caps over 14d, got ${unique} (${caps.join(',')})`);
  assert.ok(std >= 4, `expected meaningful daily variance std >= 4, got ${std.toFixed(2)}`);

  const hcaps = [];
  for (let h = 8; h < 20; h++) hcaps.push(pacer.effectiveHourlyCap(phone, start + h * HOUR));
  assert.ok(new Set(hcaps).size >= 4, `expected varied hourly caps, got ${hcaps.join(',')}`);
});

test('Q1: Qwen behavior_planner clamps wild LLM outputs, enforces anti-repeat variance, applies friction pre-brake & burst_style', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-rhythm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planFile = path.join(dir, 'rhythm-plan.json');
  const now = Date.parse('2026-12-26T12:30:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  const phone = 'android:7e9c701e';
  store.register({ id: phone, kind: 'android', serial: 's', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });

  const clamped = bp.parseBehaviorAnswer(
    '{"daily_cap": 999, "peak_hours": [12, 21], "quiet_hours": [15], "burst_style": "short_snappy", "gap_multiplier": 0.1, "friction_prebrake": false, "reason": "wild"}',
    { daily_min: 102, daily_max: 138 }
  );
  assert.equal(clamped.daily_cap, 138);
  assert.equal(clamped.gap_multiplier, 0.88);
  assert.equal(clamped.hourly_weights[12], 1.28);
  assert.equal(clamped.hourly_weights[15], 0.65);

  const nudged = bp.parseBehaviorAnswer(
    '{"daily_cap": 120, "peak_hours": [21], "quiet_hours": [14], "burst_style": "medium_casual", "gap_multiplier": 1.0, "friction_prebrake": false}',
    { daily_min: 102, daily_max: 138 },
    { yesterdayCount: 120 }
  );
  assert.ok(Math.abs(nudged.daily_cap - 120) >= 6, `anti-repeat nudged cap=${nudged.daily_cap}`);

  const prebraked = bp.parseBehaviorAnswer(
    '{"daily_cap": 90, "peak_hours": [21], "quiet_hours": [15], "burst_style": "cautious_slow", "gap_multiplier": 1.22, "friction_prebrake": true}',
    { daily_min: 68, daily_max: 92 },
    { frictionCount: 3 }
  );
  assert.ok(prebraked.daily_cap <= 76, `friction pre-brake capped at ${prebraked.daily_cap}`);
  assert.equal(prebraked.friction_prebrake, true);

  const pacingCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'pacing.json'), 'utf8'));
  const res = await bp.planDailyRhythm({
    db: store.db, pacingCfg, outFile: planFile, deviceIds: [phone], now,
    ask: async () => '{"daily_cap": 129, "peak_hours": [12, 21, 22], "quiet_hours": [15, 16], "burst_style": "cautious_slow", "gap_multiplier": 1.18, "friction_prebrake": false, "reason": "Saturday night-owl peak"}',
  });
  assert.equal(res.planned.length, 1);

  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, rhythmPlanFile: planFile });
  const dc = pacer.effectiveDailyCap(phone, now);
  assert.equal(dc.source, 'qwen');
  assert.equal(dc.cap, 129);
  assert.equal(pacer.effectiveGapMultiplier(phone, now), 1.18);
  assert.deepEqual(pacer.effectiveBurstFactors(phone, now), { burst: 0.7, brk: 1.25 });
  const peakH = pacer.effectiveHourlyCap(phone, Date.parse('2026-12-26T12:15:00+08:00'));
  const quietH = pacer.effectiveHourlyCap(phone, Date.parse('2026-12-26T15:15:00+08:00'));
  assert.ok(peakH > quietH, `peak hour ${peakH} must exceed quiet hour ${quietH}`);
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
