'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile, localDay } = require('../service/pacer');
const { createServer } = require('../service/server');
const fleetctl = require('../tools/fleetctl');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TOKEN = 'test-token-for-brake-cap-and-unbrake-0123456789';
const REDMI = 'android:7e9c701e';
const OPPO = 'android:c7dee0b3';
const WEB_XHS = 'web:xhs:default';
const WEB_DY = 'web:douyin:default';
const WEB_BILI = 'web:bili:default';

function makeFixture(t, {
  start = Date.parse('2026-12-25T14:00:00+08:00'),
  random = () => 0.5,
  withPacer = true,
  mutateProfile = null,
  androidProbe = null,
  webProbe = null,
  scheduler = null,
} = {}) {
  let now = start;
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: WEB_XHS, kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.register({ id: WEB_DY, kind: 'web', capabilities: [{ platform: 'douyin', operation: 'profile.posts' }] });
  store.register({ id: WEB_BILI, kind: 'web', capabilities: [{ platform: 'bili', operation: 'profile.posts' }] });
  const profile = loadProfile('human_v1');
  if (mutateProfile) mutateProfile(profile);
  const pacer = withPacer ? new Pacer(store, profile, { now: () => now, random }) : null;
  const server = createServer({ store, token: TOKEN, pacer, androidProbe, webProbe, scheduler, idleSweepMs: 0 });
  return {
    store,
    pacer,
    profile,
    server,
    now: () => now,
    at: (ms) => { now = ms; },
    advance: (ms) => { now += ms; },
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise((resolve) => server.close(resolve)));
      const url = `http://127.0.0.1:${server.address().port}`;
      const api = async (method, route, body, { auth = true, rawBody = undefined, contentType = 'application/json' } = {}) => {
        const headers = {};
        if (auth) headers.Authorization = 'Bearer ' + TOKEN;
        let payload;
        if (rawBody !== undefined) {
          payload = rawBody;
          if (contentType) headers['Content-Type'] = contentType;
        } else if (body !== undefined) {
          payload = JSON.stringify(body);
          headers['Content-Type'] = contentType;
        }
        const res = await fetch(url + route, { method, headers, body: payload });
        const json = await res.json().catch(() => ({}));
        return { status: res.status, body: json };
      };
      return { url, svc: { url, token: TOKEN }, api };
    },
  };
}

test('human_v1 config defines first_hours [8, 12] and repeat_hours [18, 24] while preserving legacy brake fields', () => {
  const prof = loadProfile('human_v1');
  assert.deepEqual(prof.brake.first_hours, [8, 12]);
  assert.deepEqual(prof.brake.repeat_hours, [18, 24]);
  assert.equal(prof.brake.repeat_window_h, 24);
  assert.deepEqual(prof.brake.after_wake_min, [10, 40]);
  assert.ok(prof.brake.codes.includes('VERIFICATION_REQUIRED'));
  assert.ok(prof.brake.codes.includes('XHS_NOTE_IDS_ALTERED'));
});

test('capped brake duration: 1st brake 8-12h, repeat within 24h is 18-24h capped at 24h on both Android and Web', (t) => {
  for (const [label, draw, expectedFirstH, expectedRepeatH] of [
    ['min', 0, 8, 18],
    ['mid', 0.5, 10, 21],
    ['max', 1, 12, 24],
  ]) {
    for (const deviceId of [REDMI, OPPO, WEB_XHS, WEB_DY, WEB_BILI]) {
      const f = makeFixture(t, { random: () => draw });
      const t0 = f.now();
      f.pacer.started(deviceId, 'profile.posts', t0);
      f.pacer.finished(deviceId, 'VERIFICATION_REQUIRED', t0, 'profile.posts');
      const v1 = f.pacer.view(deviceId, t0);
      assert.equal(v1.state, 'brake', `${label} ${deviceId} 1st brake state`);
      assert.equal(v1.brake_until, t0 + expectedFirstH * HOUR, `${label} ${deviceId} 1st brake = ${expectedFirstH}h`);
      assert.ok(v1.brake_until - t0 >= 8 * HOUR && v1.brake_until - t0 <= 12 * HOUR);

      // Trigger repeat brake inside the 24h repeat window (after 1st brake ends)
      const t1 = v1.brake_until + MIN;
      f.at(t1);
      f.pacer.started(deviceId, 'profile.posts', t1);
      f.pacer.finished(deviceId, 'XHS_ACCESS_RESTRICTED', t1, 'profile.posts');
      const v2 = f.pacer.view(deviceId, t1);
      assert.equal(v2.state, 'brake', `${label} ${deviceId} repeat brake state`);
      assert.equal(v2.brake_until, t1 + expectedRepeatH * HOUR, `${label} ${deviceId} repeat brake = ${expectedRepeatH}h`);
      assert.ok(v2.brake_until - t1 >= 18 * HOUR && v2.brake_until - t1 <= 24 * HOUR, 'repeat brake capped at 24h');

      const events = f.store.db.prepare("SELECT payload FROM events WHERE type='device.pacing_brake' AND json_extract(payload,'$.device_id')=? ORDER BY seq").all(deviceId).map((e) => JSON.parse(e.payload));
      assert.deepEqual(events.map((e) => e.repeat), [false, true]);
    }
  }
});

test('a later brake signal never shortens an active brake; signal after 24h repeat window returns to 6-12h', (t) => {
  let draw = 1;
  const f = makeFixture(t, { random: () => draw });
  const t0 = f.now();
  // First brake draws 12h
  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED', t0, 'profile.posts');
  const firstUntil = f.pacer.view(REDMI, t0).brake_until;
  assert.equal(firstUntil, t0 + 12 * HOUR);

  // Another signal 1h later with repeat_window_h=0 and draw=0 computes t0+7h < t0+12h -> must NOT shorten!
  f.profile.brake.repeat_window_h = 0;
  draw = 0;
  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED', t0 + HOUR, 'profile.posts');
  assert.equal(f.pacer.view(REDMI, t0 + HOUR).brake_until, firstUntil, 'later signal must never shorten active brake');

  // Restore 24h repeat window; signal >24h after last_brake_at is treated as 1st brake (6-12h)
  f.profile.brake.repeat_window_h = 24;
  draw = 0.5;
  const tLate = t0 + 26 * HOUR;
  f.at(tLate);
  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED', tLate, 'profile.posts');
  const lateView = f.pacer.view(REDMI, tLate);
  assert.equal(lateView.brake_until, tLate + 10 * HOUR, 'past 24h repeat window returns to 8-12h first brake');
});

test('legacy synthetic profiles without first_hours/repeat_hours fall back to nextWake + after_wake_min', (t) => {
  const f = makeFixture(t, {
    random: () => 0.5,
    mutateProfile: (p) => {
      delete p.brake.first_hours;
      delete p.brake.repeat_hours;
    },
  });
  const t0 = f.now();
  const wake = f.pacer.nextWake(OPPO, t0);
  f.pacer.finished(OPPO, 'VERIFICATION_REQUIRED', t0, 'profile.posts');
  const v1 = f.pacer.view(OPPO, t0);
  assert.equal(v1.brake_until, wake + 25 * MIN, 'legacy 1st brake uses nextWake + after_wake_min');

  const t1 = v1.brake_until + MIN;
  f.at(t1);
  const wake1 = f.pacer.nextWake(OPPO, t1);
  const wake2 = f.pacer.nextWake(OPPO, wake1 + MIN);
  f.pacer.finished(OPPO, 'VERIFICATION_REQUIRED', t1, 'profile.posts');
  const v2 = f.pacer.view(OPPO, t1);
  assert.equal(v2.brake_until, wake2 + 25 * MIN, 'legacy repeat brake skips next waking day');
});

test('if capped brake ends inside a sleep window, state() naturally reports sleep until wake', (t) => {
  // 20:00 CST + 6h (draw=0) = 02:00 CST next day, inside OPPO (23:30-04:30) and web:xhs:default (02:00-06:30) sleep windows.
  // Use 21:00 CST + 6h = 03:00 CST so jittered 02:00-06:30 / 23:30-04:30 windows definitely contain 03:00 CST.
  const start = Date.parse('2026-12-25T19:00:00+08:00');
  const f = makeFixture(t, {
    start,
    random: () => 0,
    mutateProfile: (p) => {
      delete p.android.usage;
      p.android.sleep_shift_min = 0;
      p.android.sleep_jitter_min = 0;
      p.web.sleep_shift_min = 0;
      p.web.sleep_jitter_min = 0;
    },
  });
  for (const deviceId of [OPPO, WEB_XHS]) {
    f.at(start);
    f.pacer.finished(deviceId, 'VERIFICATION_REQUIRED', start, 'profile.posts');
    const brk = f.pacer.state(deviceId, start);
    assert.equal(brk.state, 'brake');
    assert.equal(brk.until, start + 8 * HOUR);

    // 1 minute before brake ends -> still brake
    assert.equal(f.pacer.state(deviceId, brk.until - MIN).state, 'brake');

    // Exactly when brake ends (03:00 CST) -> sleep window holds until wake
    const expectedSleep = f.pacer.sleepWindow(deviceId, brk.until);
    assert.ok(expectedSleep, `${deviceId} should be inside sleep window at 03:00 CST`);
    const atLift = f.pacer.state(deviceId, brk.until);
    assert.equal(atLift.state, 'sleep');
    assert.equal(atLift.until, expectedSleep[1]);

    // After sleep window ends -> awake and ready
    const afterWake = f.pacer.state(deviceId, expectedSleep[1]);
    assert.equal(afterWake.state, 'ready');
  }
});

test('Option B clearBrake performs direct full reset of brake, recovery_tier, repeat counter, ceiling/freeze, and emits device.brake_cleared', (t) => {
  const f = makeFixture(t, {
    start: Date.parse('2026-12-25T14:00:00+08:00'),
    random: () => 0.5,
    mutateProfile: (p) => {
      delete p.android.usage;
      // Allow pace to rise past 1.0 on Redmi for testing pace_ceiling/pace_freeze reset
      p.android.devices[REDMI].speed = { max: 1.5 };
    },
  });

  // Establish a clean pace increase: 1.0 -> 1.05 -> 1.1025
  f.pacer.state(REDMI, f.now());
  assert.equal(f.pacer.pace(REDMI, f.now()), 1);
  f.advance(25 * HOUR);
  assert.ok(Math.abs(f.pacer.pace(REDMI, f.now()) - 1.05) < 1e-9);
  f.advance(25 * HOUR);
  assert.ok(Math.abs(f.pacer.pace(REDMI, f.now()) - 1.1025) < 1e-9);

  // Trigger brake
  const brakeAt = f.now();
  f.pacer.started(REDMI, 'profile.posts', brakeAt);
  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED', brakeAt, 'profile.posts');

  const beforeRow = f.store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(REDMI);
  assert.ok(beforeRow.brake_until > brakeAt);
  assert.equal(beforeRow.last_brake_at, brakeAt);
  assert.equal(beforeRow.reason, 'VERIFICATION_REQUIRED');
  assert.equal(beforeRow.last_brake_reason, 'VERIFICATION_REQUIRED');
  assert.ok(beforeRow.pace_ceiling > 1);
  assert.ok(beforeRow.ceiling_until > brakeAt);
  assert.ok(beforeRow.pace_freeze > brakeAt);
  assert.equal(f.pacer.effectiveDailyCap(REDMI, brakeAt + MIN).tier, 'recovery');

  // Execute Option B clearBrake
  const clearAt = brakeAt + 5 * MIN;
  f.at(clearAt);
  const res = f.pacer.clearBrake(REDMI, { by: 'console', reason: 'account_switched', now: clearAt });
  assert.equal(res.ok, true);
  assert.equal(res.device_id, REDMI);
  assert.equal(res.cleared, true);
  assert.equal(res.previous_brake_until, beforeRow.brake_until);
  assert.notEqual(res.pacing.state, 'brake');
  assert.equal(res.pacing.brake_until, null);
  assert.equal(res.pacing.last_brake_at, brakeAt, 'V2 clearBrake preserves last_brake_at history');
  assert.equal(res.pacing.reason, null);
  assert.equal(res.pacing.stopped, false);
  assert.equal(res.pacing.tier, 'recovery', 'preserved last_brake_at retains recovery_tier');

  // Inspect DB row directly
  const afterRow = f.store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(REDMI);
  assert.equal(afterRow.brake_until, 0);
  assert.equal(afterRow.slow_until, 0);
  assert.equal(afterRow.stopped_day, null);
  assert.equal(afterRow.reason, null);
  assert.equal(afterRow.last_brake_at, brakeAt);
  assert.equal(afterRow.pace_ceiling, null);
  assert.equal(afterRow.ceiling_until, null);
  assert.equal(afterRow.pace_freeze, null);
  assert.equal(afterRow.last_brake_reason, 'VERIFICATION_REQUIRED', 'last_brake_reason preserved for audit history');

  // Audit event emitted
  const ev = f.store.db.prepare("SELECT payload FROM events WHERE type='device.brake_cleared' ORDER BY seq DESC LIMIT 1").get();
  assert.ok(ev);
  assert.deepEqual(JSON.parse(ev.payload), {
    device_id: REDMI,
    by: 'console',
    reason: 'account_switched',
    had_active_brake: true,
    previous_brake_until: beforeRow.brake_until,
    previous_reason: 'VERIFICATION_REQUIRED',
    reset_history: false,
    preserved_last_brake_at: brakeAt,
  });

  // Pace freeze and ceiling were cleared -> after 25h clean, pace can climb back up to 1.1025+ (not frozen for 48h or capped for 7d)
  f.advance(25 * HOUR);
  assert.ok(f.pacer.pace(REDMI, f.now()) > 1.05 + 1e-9, 'pace_freeze and pace_ceiling cleared so pace can rise again');

  // V2: clearBrake preserves last_brake_at -> another brake 1h later is still treated as repeat (18-24h)
  const f2 = makeFixture(t, { random: () => 0.5 });
  const tStart = f2.now();
  f2.pacer.finished(OPPO, 'VERIFICATION_REQUIRED', tStart, 'profile.posts');
  f2.pacer.clearBrake(OPPO, { now: tStart + 10 * MIN });
  const tNext = tStart + HOUR;
  f2.pacer.finished(OPPO, 'VERIFICATION_REQUIRED', tNext, 'profile.posts');
  const nextBrake = f2.pacer.view(OPPO, tNext);
  assert.equal(nextBrake.brake_until, tNext + 21 * HOUR, 'preserved last_brake_at keeps repeat window active (21h)');
  const brakeEvents = f2.store.db.prepare("SELECT payload FROM events WHERE type='device.pacing_brake' AND json_extract(payload,'$.device_id')=? ORDER BY seq").all(OPPO).map((e) => JSON.parse(e.payload));
  assert.deepEqual(brakeEvents.map((e) => e.repeat), [false, true]);
});

test('clearBrake handles stopped_day, missing device_pacing row, and unknown device 404', (t) => {
  const f = makeFixture(t);
  const now = f.now();

  // Unknown device -> 404 DEVICE_NOT_FOUND
  assert.throws(() => f.pacer.clearBrake('android:nonexistent', { now }), { code: 'DEVICE_NOT_FOUND', status: 404 });

  // Device with no device_pacing row yet -> idempotent clean reset
  assert.equal(f.store.db.prepare('SELECT 1 FROM device_pacing WHERE device_id=?').get(WEB_BILI), undefined);
  const clean = f.pacer.clearBrake(WEB_BILI, { now });
  assert.equal(clean.ok, true);
  assert.equal(clean.device_id, WEB_BILI);
  assert.equal(clean.cleared, false);
  assert.equal(clean.previous_brake_until, null);

  // Device stopped via stopped_day === localDay(now) (even with brake_until = 0)
  f.pacer.row(WEB_DY, now);
  f.store.db.prepare("UPDATE device_pacing SET stopped_day=?,brake_until=0,reason='ACCESS_RESTRICTED' WHERE device_id=?").run(localDay(now), WEB_DY);
  assert.equal(f.pacer.state(WEB_DY, now).state, 'brake');
  const clearedDay = f.pacer.clearBrake(WEB_DY, { now });
  assert.equal(clearedDay.ok, true);
  assert.equal(clearedDay.cleared, true);
  assert.equal(clearedDay.previous_brake_until, null);
  assert.equal(clearedDay.pacing.stopped, false);
  assert.notEqual(clearedDay.pacing.state, 'brake');
});

test('HTTP POST /v1/devices/:id/unbrake enforces confirmation, handles 404/503/400, is idempotent, and works while faulted or quarantined', async (t) => {
  // 503 when pacer is unavailable
  const noPacer = makeFixture(t, { withPacer: false });
  const np = await noPacer.listen();
  const r503 = await np.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, { confirmed: true });
  assert.equal(r503.status, 503);
  assert.equal(r503.body.error.code, 'PACING_UNAVAILABLE');

  const f = makeFixture(t, {
    mutateProfile: (p) => {
      delete p.android.usage;
    },
  });
  const srv = await f.listen();

  // Trigger brake on both Android and Web
  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED', f.now(), 'profile.posts');
  f.pacer.finished(WEB_XHS, 'CRAWLER_VERIFICATION_REQUIRED', f.now(), 'profile.posts');
  const redmiUntil = f.pacer.view(REDMI).brake_until;
  const webUntil = f.pacer.view(WEB_XHS).brake_until;

  // Also set active platform fault + quarantine on Redmi to verify unbrake does NOT reject them
  f.store.db.prepare('UPDATE devices SET faults=?,quarantined=1 WHERE id=?')
    .run(JSON.stringify({ xiaohongshu: 'LOGIN_OR_VERIFICATION_REQUIRED' }), REDMI);

  // 401 without auth
  const r401 = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, { confirmed: true }, { auth: false });
  assert.equal(r401.status, 401);

  // 409 without confirmed:true (no body, empty object, confirmed:false, confirmed:'true')
  for (const payload of [undefined, {}, { confirmed: false }, { confirmed: 'true' }]) {
    const r409 = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, payload);
    assert.equal(r409.status, 409, `expected 409 for ${JSON.stringify(payload)}`);
    assert.equal(r409.body.error.code, 'HUMAN_CONFIRMATION_REQUIRED');
  }
  assert.equal(f.pacer.view(REDMI).brake_until, redmiUntil, '409 must not clear brake');

  // 400 on unknown body keys or non-object JSON
  const rBadKey = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, { confirmed: true, unknown_key: 1 });
  assert.equal(rBadKey.status, 400);
  assert.equal(rBadKey.body.error.code, 'INVALID_REQUEST');
  const rArr = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, []);
  assert.equal(rArr.status, 400);
  assert.equal(rArr.body.error.code, 'INVALID_REQUEST');

  // 404 on unknown device
  const r404 = await srv.api('POST', `/v1/devices/${encodeURIComponent('android:missing')}/unbrake`, { confirmed: true });
  assert.equal(r404.status, 404);
  assert.equal(r404.body.error.code, 'DEVICE_NOT_FOUND');

  // 200 on faulted + quarantined Redmi -> clears brake, leaves faults & quarantine intact!
  const rOk = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, { confirmed: true, by: '  console  ', reason: '  captcha solved  ' });
  assert.equal(rOk.status, 200);
  assert.equal(rOk.body.ok, true);
  assert.equal(rOk.body.device_id, REDMI);
  assert.equal(rOk.body.cleared, true);
  assert.equal(rOk.body.previous_brake_until, redmiUntil);
  assert.notEqual(rOk.body.pacing.state, 'brake');
  assert.equal(rOk.body.pacing.brake_until, null);
  const redmiDev = f.store.devices().find((d) => d.id === REDMI);
  assert.equal(redmiDev.faults.xiaohongshu, 'LOGIN_OR_VERIFICATION_REQUIRED', 'unbrake does not touch faults');
  assert.equal(Boolean(redmiDev.quarantined), true, 'unbrake does not touch quarantine');
  const evRedmi = JSON.parse(f.store.db.prepare("SELECT payload FROM events WHERE type='device.brake_cleared' ORDER BY seq DESC LIMIT 1").get().payload);
  assert.equal(evRedmi.by, 'console');
  assert.equal(evRedmi.reason, 'captcha solved');

  // Idempotent second call when not braked -> 200 cleared:false
  const rIdemp = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, { confirmed: true });
  assert.equal(rIdemp.status, 200);
  assert.equal(rIdemp.body.ok, true);
  assert.equal(rIdemp.body.cleared, false);
  assert.equal(rIdemp.body.previous_brake_until, null);
  const evDefault = JSON.parse(f.store.db.prepare("SELECT payload FROM events WHERE type='device.brake_cleared' ORDER BY seq DESC LIMIT 1").get().payload);
  assert.equal(evDefault.by, 'operator');
  assert.equal(evDefault.reason, 'manual_unbrake');

  // 200 on Web device
  const rWeb = await srv.api('POST', `/v1/devices/${encodeURIComponent(WEB_XHS)}/unbrake`, { confirmed: true });
  assert.equal(rWeb.status, 200);
  assert.equal(rWeb.body.ok, true);
  assert.equal(rWeb.body.device_id, WEB_XHS);
  assert.equal(rWeb.body.cleared, true);
  assert.equal(rWeb.body.previous_brake_until, webUntil);
  assert.equal(rWeb.body.pacing.brake_until, null);
});

test('fleetctl unbrake supports aliases, device ids, and --reason flag', async (t) => {
  assert.deepEqual(
    fleetctl.parse(['unbrake', 'redmi', '--reason', 'manual check']),
    { command: 'unbrake', projects: [], topics: [], reason: 'manual check', args: ['redmi'] }
  );

  const f = makeFixture(t, { mutateProfile: (p) => { delete p.android.usage; } });
  const { svc } = await f.listen();

  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED', f.now(), 'profile.posts');
  f.pacer.finished(OPPO, 'XHS_ACCESS_RESTRICTED', f.now(), 'profile.posts');
  f.pacer.finished(WEB_XHS, 'CRAWLER_VERIFICATION_REQUIRED', f.now(), 'profile.posts');
  f.pacer.finished(WEB_DY, 'VERIFICATION_REQUIRED', f.now(), 'profile.posts');

  const outRedmi = await fleetctl.main(['unbrake', 'redmi', '--reason', 'slider cleared'], svc);
  assert.match(outRedmi, /^android:7e9c701e unbraked state=/);
  assert.equal(f.pacer.view(REDMI).brake_until, null);
  const ev = JSON.parse(f.store.db.prepare("SELECT payload FROM events WHERE type='device.brake_cleared' AND json_extract(payload,'$.device_id')=? ORDER BY seq DESC LIMIT 1").get(REDMI).payload);
  assert.equal(ev.by, 'fleetctl');
  assert.equal(ev.reason, 'slider cleared');

  // Idempotent re-run reports not_braked
  const outAgain = await fleetctl.main(['unbrake', 'redmi'], svc);
  assert.match(outAgain, /^android:7e9c701e not_braked state=/);

  // Alias gm / oneplus / web / explicit device id
  const outGm = await fleetctl.main(['unbrake', 'gm'], svc);
  assert.match(outGm, /^android:c7dee0b3 unbraked state=/);
  const outOneplus = await fleetctl.main(['unbrake', 'oneplus'], svc);
  assert.match(outOneplus, /^android:c7dee0b3 not_braked state=/);
  const outWeb = await fleetctl.main(['unbrake', 'web'], svc);
  assert.match(outWeb, /^web:xhs:default unbraked state=/);
  const outExplicit = await fleetctl.main(['unbrake', WEB_DY], svc);
  assert.match(outExplicit, /^web:douyin:default unbraked state=/);

  // Usage error documents unbrake and --reason
  await assert.rejects(fleetctl.main(['unbrake'], svc), /fleetctl unbrake <redmi\|gm\|oneplus\|web\|device-id> \[--reason TEXT\]/);
});

test('Permanent Red-Line #2: probe-recover, device-resume, and desktop/resume NEVER clear brake_until', async (t) => {
  const f = makeFixture(t, {
    mutateProfile: (p) => { delete p.android.usage; },
    androidProbe: async () => ({
      ok: true,
      nodes: [
        { text: 'Explore', package: 'com.xingin.xhs' },
        { text: 'Notes', package: 'com.xingin.xhs' },
        { text: 'Following', package: 'com.xingin.xhs' },
      ],
    }),
    scheduler: {
      worker: {
        adapters: new Map([[WEB_XHS, { resume: async () => ({ authenticated: true }), close: async () => {} }]]),
      },
    },
  });
  const srv = await f.listen();

  // Set active faults + brakes on both Redmi and Web XHS
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED' }), REDMI);
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED' }), WEB_XHS);
  f.pacer.finished(REDMI, 'VERIFICATION_REQUIRED', f.now(), 'profile.posts');
  f.pacer.finished(WEB_XHS, 'CRAWLER_VERIFICATION_REQUIRED', f.now(), 'profile.posts');
  const redmiUntil = f.pacer.view(REDMI).brake_until;
  const webUntil = f.pacer.view(WEB_XHS).brake_until;

  // 1) POST /v1/devices/:id/probe-recover clears fault, preserves brake_until
  const pr = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/probe-recover`, { confirmed: true });
  assert.equal(pr.status, 200);
  assert.equal(pr.body.pacing.brake_until, redmiUntil, 'probe-recover must NEVER clear brake_until');
  assert.equal(f.pacer.view(REDMI).brake_until, redmiUntil);

  // 2) POST /v1/device-resume clears fault, preserves brake_until
  f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({ xiaohongshu: 'LOGIN_REQUIRED' }), REDMI);
  const leaseA = (await srv.api('POST', '/v1/device-leases', { device_id: REDMI, owner: 'op' })).body.lease;
  const dr = await srv.api('POST', '/v1/device-resume', { lease: leaseA, platform: 'xiaohongshu', confirmed: true });
  assert.equal(dr.status, 200);
  assert.equal(dr.body.pacing.brake_until, redmiUntil, 'device-resume must NEVER clear brake_until');
  assert.equal(f.pacer.view(REDMI).brake_until, redmiUntil);

  // 3) POST /v1/desktop/resume clears fault, preserves brake_until
  const leaseW = (await srv.api('POST', '/v1/device-leases', { device_id: WEB_XHS, owner: 'op' })).body.lease;
  const wr = await srv.api('POST', '/v1/desktop/resume', { lease: leaseW, confirmed: true });
  assert.equal(wr.status, 200);
  assert.equal(wr.body.pacing.brake_until, webUntil, 'desktop/resume must NEVER clear brake_until');
  assert.equal(f.pacer.view(WEB_XHS).brake_until, webUntil);

  // 4) Only explicit /v1/devices/:id/unbrake clears brake_until
  const uA = await srv.api('POST', `/v1/devices/${encodeURIComponent(REDMI)}/unbrake`, { confirmed: true });
  const uW = await srv.api('POST', `/v1/devices/${encodeURIComponent(WEB_XHS)}/unbrake`, { confirmed: true });
  assert.equal(uA.status, 200);
  assert.equal(uW.status, 200);
  assert.equal(f.pacer.view(REDMI).brake_until, null);
  assert.equal(f.pacer.view(WEB_XHS).brake_until, null);
});
