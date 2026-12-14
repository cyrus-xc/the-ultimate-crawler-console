'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { WebActivity } = require('../service/web_activity');
const { probePhoneProxy } = require('../tools/watcher/phone_proxy');
const { Watcher, explainAlert } = require('../tools/watcher/watcher');

test('Q1 probePhoneProxy distinguishes unconfigured, sing-box down, TCP unreachable, and healthy proxy', async () => {
  const cfg = { 'android:c7dee0b3': { serial: 'c7dee0b3', host: 'smart10.ip3366.net', port: 20581, process: 'sing-box' } };
  assert.deepEqual(await probePhoneProxy('android:7e9c701e', { config: cfg }), { configured: false, ok: true, reason: null });

  const downPid = await probePhoneProxy('android:c7dee0b3', { config: cfg, pidCheck: async () => false, tcpCheck: async () => true });
  assert.equal(downPid.ok, false);
  assert.equal(downPid.reason, 'SINGBOX_NOT_RUNNING');

  const downTcp = await probePhoneProxy('android:c7dee0b3', { config: cfg, pidCheck: async () => true, tcpCheck: async () => false });
  assert.equal(downTcp.ok, false);
  assert.equal(downTcp.reason, 'PROXY_TCP_UNREACHABLE');

  const ok = await probePhoneProxy('android:c7dee0b3', { config: cfg, pidCheck: async () => true, tcpCheck: async () => true });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, null);
  assert.match(explainAlert('PHONE_PROXY_UNREACHABLE:PROXY_TCP_UNREACHABLE'), /Fail-Closed Kill-Switch/);
});

test('Q1 watcher skips useless XHS app selfFix restart and alerts PHONE_PROXY_UNREACHABLE when OPPO proxy is down', async () => {
  const MIN = 60000;
  const now = Date.parse('2026-12-14T10:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='android:c7dee0b3'").run();
  store.db.prepare("INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run('r1', 'pipeline', 'k1', 'h1', JSON.stringify({ platform: 'xiaohongshu', operation: 'profile.posts' }), 'failed', now - 10 * MIN, now - 6 * MIN, now - 10 * MIN);
  store.db.prepare("INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)").run('u1', 'r1', '{}', 'failed');
  store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,error,started,finished) VALUES (?,?,?,?,?,?,?)")
    .run('a1', 'u1', 'android:c7dee0b3', 'failed', JSON.stringify({ code: 'PHONE_FIRST_PAGE_UNOBSERVED', scope: 'device' }), now - 7 * MIN, now - 6 * MIN);

  const sent = [];
  let selfFixCalled = false;
  const w = Object.create(Watcher.prototype);
  w.db = store.db;
  w.state = { alerts: {}, fixes: {}, disconnected: {}, nonAndroidDown: {}, proxyCheck: {}, model: { up: false } };
  w.has = name => !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  w.feishu = async msg => { sent.push(msg); return true; };
  w.selfFix = async () => { selfFixCalled = true; return true; };
  w.proxyProbe = async id => id === 'android:c7dee0b3' ? { configured: true, ok: false, reason: 'PROXY_TCP_UNREACHABLE' } : { configured: false, ok: true };

  await w.alerts(now);
  assert.equal(selfFixCalled, false, 'must NOT waste app reconnect when Fail-Closed proxy is down');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /PHONE_PROXY_UNREACHABLE:PROXY_TCP_UNREACHABLE/);
  store.close();
});

test('Q2 web_activity defers reply DM for 10 min after a recent phone crawl, then releases it', () => {
  const MIN = 60000;
  let now = Date.parse('2026-12-14T20:30:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  const fakeAdapter = { activity: async () => ({}) };
  const wa = new WebActivity(store, new Map([['android:7e9c701e', fakeAdapter]]), {
    phoneActivity: true,
    plan: { devices: { 'android:7e9c701e': { dm_crawl_cooldown_min: 25, dm: { avg: 2, min: 1, max: 2 } } } },
  });
  const act = wa.propose('dm', 'android:7e9c701e', { user_id: 'a'.repeat(24), nickname: 'kol', message: 'hello', reply: true });
  wa.decide(act.id, true, 'console');

  // Simulate crawl finished 1 min ago
  store.db.prepare("INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run('rc1', 'pipeline', 'kc1', 'hc1', JSON.stringify({ platform: 'xiaohongshu', operation: 'profile.posts' }), 'succeeded', now - 2 * MIN, now - 1 * MIN, now - 2 * MIN);
  store.db.prepare("INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)").run('uc1', 'rc1', '{}', 'succeeded');
  store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,started,finished) VALUES (?,?,?,?,?,?)")
    .run('ac1', 'uc1', 'android:7e9c701e', 'succeeded', now - 2 * MIN, now - 1 * MIN);

  // At +1 min after crawl -> reply is deferred
  assert.equal(wa.due('android:7e9c701e', now, { phone: true }), null);

  // At +11 min after crawl -> reply is released (well before 25 min opening-DM cooldown)
  now += 10 * MIN;
  const due = wa.due('android:7e9c701e', now, { phone: true });
  assert.equal(due?.kind, 'dm');
  assert.equal(due?.activity?.id, act.id);
  store.close();
});

test('Q1 watcher proactive 15-min check alerts PHONE_PROXY_UNREACHABLE only after 2 consecutive failures on ready phone', async () => {
  const MIN = 60000;
  let now = Date.parse('2026-12-14T11:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });

  const sent = [];
  const w = Object.create(Watcher.prototype);
  w.db = store.db;
  w.state = { alerts: {}, fixes: {}, disconnected: {}, nonAndroidDown: {}, proxyCheck: {}, model: { up: false } };
  w.has = name => !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  w.feishu = async msg => { sent.push(msg); return true; };
  w.selfFix = async () => true;
  w.proxyProbe = async id => id === 'android:c7dee0b3' ? { configured: true, ok: false, reason: 'SINGBOX_NOT_RUNNING' } : { configured: false, ok: true };

  // 1st failure -> streak=1, no alert yet
  await w.alerts(now);
  assert.equal(sent.length, 0);

  // +5 min -> throttled, still no alert
  now += 5 * MIN;
  await w.alerts(now);
  assert.equal(sent.length, 0);

  // +15 min -> 2nd consecutive failure -> alerts PHONE_PROXY_UNREACHABLE:SINGBOX_NOT_RUNNING
  now += 15 * MIN;
  await w.alerts(now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /PHONE_PROXY_UNREACHABLE:SINGBOX_NOT_RUNNING/);
  store.close();
});

test('restoreProfile tolerates ~5s cold-start profile hydration and PROFILE_RESTORE_UNCONFIRMED is self-fixable with proxy guard', async () => {
  const { XhsNavigation } = require('../adapters/xhs-phone/navigation');
  const { SELF_FIX } = require('../tools/watcher/watcher');
  const { NETWORK_SUSPECT_CODES } = require('../tools/watcher/phone_proxy');

  assert.equal(SELF_FIX.has('PROFILE_RESTORE_UNCONFIRMED'), true);
  assert.equal(NETWORK_SUSPECT_CODES.has('PROFILE_RESTORE_UNCONFIRMED'), true);

  let uiCalls = 0;
  const waits = [];
  const adb = {
    shell: async () => '',
    wait: async ms => { waits.push(ms); },
    ui: async () => {
      uiCalls++;
      // openProfile() does 1 ui(), then cold-start finishes on 6th restoreProfile ui() (~5s)
      if (uiCalls < 7) return [{ text: '首页' }];
      return [{ text: '笔记' }, { text: '粉丝' }, { text: '小红书号：KenzoQ13' }];
    },
  };
  const nav = new XhsNavigation(adb, { guard: async () => {}, random: () => 0.5 });
  await nav.restoreProfile('a'.repeat(24));
  assert.equal(uiCalls, 7);
  assert.ok(waits.includes(1000), 'restoreProfile waits 1000ms per retry for cold-start hydration');
});

test('Q1 watcher auto-recovers web device on transient ECONNRESET (max 2/day) and refuses auth/captcha errors', async () => {
  const MIN = 60000;
  const now = Date.parse('2026-12-14T08:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='web:xhs:default'").run();
  store.db.prepare("INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run('rw1', 'pipeline', 'kw1', 'hw1', JSON.stringify({ platform: 'xiaohongshu', operation: 'profile.posts' }), 'failed', now - 5 * MIN, now - 1 * MIN, now - 5 * MIN);
  store.db.prepare("INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)").run('uw1', 'rw1', '{}', 'failed');
  store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,error,started,finished) VALUES (?,?,?,?,?,?,?)")
    .run('aw1', 'uw1', 'web:xhs:default', 'failed', JSON.stringify({ code: 'ECONNRESET', scope: 'device' }), now - 2 * MIN, now - 1 * MIN);

  const sent = [], recovered = [];
  const w = Object.create(Watcher.prototype);
  w.db = store.db;
  w.now = () => now;
  w.repairRetryMs = 0;
  w.state = { alerts: {}, fixes: {}, webFixes: {}, disconnected: {}, nonAndroidDown: {}, proxyCheck: {}, model: { up: false } };
  w.has = name => !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  w.save = () => {};
  w.append = () => {};
  w.journal = () => {};
  w.feishu = async msg => { sent.push(msg); return true; };
  w.recoverWeb = async (id, code) => { recovered.push({ id, code }); return { ok: true }; };

  await w.alerts(now);
  assert.deepEqual(recovered, [{ id: 'web:xhs:default', code: 'ECONNRESET' }]);
  assert.equal(w.state.webFixes['web:xhs:default'].n, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /web transient.*ECONNRESET.*back to work \(1\/2 today\)/);

  store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,error,started,finished) VALUES (?,?,?,?,?,?,?)")
    .run('aw2', 'uw1', 'web:xhs:default', 'failed', JSON.stringify({ code: 'VERIFICATION_REQUIRED', scope: 'platform' }), now + 1000, now + 2000);
  assert.equal(w.webFixPlan({ id: 'web:xhs:default', kind: 'web', health: 'unavailable', quarantined: 0 }, now + 3000), null);
  store.close();
});

test('Q2 watcher retries REPAIR_UNREACHABLE once and defers without consuming daily fix quota or firing SELF_FIX_FAILED', async () => {
  const MIN = 60000;
  const now = Date.parse('2026-12-14T09:05:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='android:c7dee0b3'").run();
  store.db.prepare("INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run('ra1', 'pipeline', 'ka1', 'ha1', JSON.stringify({ platform: 'xiaohongshu', operation: 'profile.posts' }), 'failed', now - 10 * MIN, now - 6 * MIN, now - 10 * MIN);
  store.db.prepare("INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)").run('ua1', 'ra1', '{}', 'failed');
  store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,error,started,finished) VALUES (?,?,?,?,?,?,?)")
    .run('aa1', 'ua1', 'android:c7dee0b3', 'failed', JSON.stringify({ code: 'PROFILE_RESTORE_UNCONFIRMED', scope: 'device' }), now - 7 * MIN, now - 6 * MIN);

  const sent = [];
  let repairCalls = 0;
  const w = Object.create(Watcher.prototype);
  w.db = store.db;
  w.now = () => now;
  w.repairRetryMs = 0;
  w.state = { alerts: {}, fixes: {}, disconnected: {}, nonAndroidDown: {}, proxyCheck: {}, model: { up: false } };
  w.has = name => !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  w.save = () => {};
  w.append = () => {};
  w.journal = () => {};
  w.decide = async () => null;
  w.proxyProbe = async () => ({ configured: true, ok: true, reason: null });
  w.feishu = async msg => { sent.push(msg); return true; };
  w.repair = async () => { repairCalls++; return { ok: false, code: 'REPAIR_UNREACHABLE' }; };

  await w.alerts(now);
  assert.equal(repairCalls, 2, 'must retry REPAIR_UNREACHABLE once before deferring');
  assert.equal(w.state.fixes['android:c7dee0b3'], undefined, 'must NOT consume daily self-fix quota on REPAIR_UNREACHABLE');
  assert.equal(sent.length, 0, 'must NOT fire SELF_FIX_FAILED alert on transient service restart race');
  store.close();
});
