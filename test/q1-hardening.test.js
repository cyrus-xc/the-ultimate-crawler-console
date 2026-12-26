'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const { WebActivity } = require('../service/web_activity');
const { Watcher } = require('../tools/watcher/watcher');
const { Guard } = require('../tools/watcher/guard');
const { UiLocator } = require('../android/ui_locator');
const { XhsNavigation } = require('../adapters/xhs-phone/navigation');

const HOUR = 3600000;
const DAY = 24 * HOUR;

test('Q1.1 guard.limits uses probation & device rate.per_hour instead of global 60/h', (t) => {
  const duringProb = Date.UTC(2026, 11, 13, 10, 0, 0); // 2026-12-13 18:00 CST (inside probation)
  const afterProb = Date.UTC(2026, 11, 25, 10, 0, 0);  // 2026-12-25 18:00 CST (steady-state after OPPO 12-23 probation)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-q1-guard-'));
  const store = new Store(path.join(tmp, 'queue.db'), { now: () => duringProb });
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [] });
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [] });
  const w = new Watcher({ runtime: tmp, now: () => duringProb });
  t.after(() => { w.db.close(); store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const guard = new Guard(w);

  // Inside 48h post-brake recovery_tier -> 18/h; steady-state (>48h clean) -> 24/h
  store.db.exec(`CREATE TABLE IF NOT EXISTS device_pacing (device_id TEXT PRIMARY KEY, pace REAL, last_brake_at INTEGER, brake_until INTEGER)`);
  store.db.prepare('INSERT INTO device_pacing(device_id,pace,last_brake_at,brake_until) VALUES (?,?,?,?)').run('android:7e9c701e', 1.0, duringProb - 3600e3, duringProb - 600e3);
  store.db.prepare('INSERT INTO device_pacing(device_id,pace,last_brake_at,brake_until) VALUES (?,?,?,?)').run('android:c7dee0b3', 1.0, duringProb - 3600e3, duringProb - 600e3);
  assert.equal(guard.limits('android:7e9c701e', duringProb).cap, 13, 'Redmi 24h 0.65x post-Class-C cap must be 13/h');
  assert.equal(guard.limits('android:c7dee0b3', duringProb).cap, 13, 'OPPO 24h 0.65x post-Class-C cap must be 13/h');
  assert.equal(guard.limits('android:7e9c701e', afterProb).cap, 20, 'Redmi steady-state cap must be 20/h');
  assert.equal(guard.limits('android:c7dee0b3', afterProb).cap, 20, 'OPPO steady-state cap must be 20/h');
});

test('Q1.2 web:xhs:default search.posts daily cap is 14 while hourly remains 3', () => {
  const prof = loadProfile('human_v1');
  assert.equal(prof.web.op_caps['search.posts'].daily, 14);
  assert.equal(prof.web.op_caps['search.posts'].hourly, 3);
});

test('Q1.3a UiLocator search.open prefers top-bar icon when lower feed duplicates Search label', () => {
  const l = new UiLocator({ serial: '7e9c701e', appVersion: '9.56.0' });
  const topSearch = { text: '', 'content-desc': 'Search', class: 'android.widget.Button', clickable: 'true', enabled: 'true', center: [1000, 140], bounds: '[950,100][1050,180]', height: 80 };
  const feedCardSearch = { text: 'Search', 'content-desc': '', class: 'android.widget.TextView', clickable: 'true', enabled: 'true', center: [540, 1600], bounds: '[400,1560][680,1640]', height: 80 };
  const bottomFiller = { text: 'Me', 'content-desc': 'Me', class: 'android.widget.TextView', clickable: 'true', enabled: 'true', center: [950, 2250], bounds: '[850,2200][1050,2340]', height: 140 };
  const c = l.locate('search.open', [topSearch, feedCardSearch, bottomFiller]);
  assert.equal(c.node.center[1], 140, 'must resolve top-bar Search icon instead of throwing UI_CONTROL_AMBIGUOUS');
});

test('Q1.3b XhsNavigation.search retries once when Explore top-bar hydrates slightly after launch_app', async () => {
  let dump = 0;
  const exploringNoSearch = [
    { text: 'Explore', 'content-desc': 'Explore', class: 'android.widget.TextView', clickable: 'true', center: [540, 140], bounds: '[440,100][640,180]', height: 80 },
  ];
  const exploringReady = [
    ...exploringNoSearch,
    { text: '', 'content-desc': 'Search', class: 'android.widget.Button', clickable: 'true', enabled: 'true', center: [1000, 140], bounds: '[950,100][1050,180]', height: 80 },
  ];
  const onSearch = [
    { text: '', 'content-desc': '', class: 'android.widget.EditText', clickable: 'true', enabled: 'true', center: [480, 140], bounds: '[100,100][860,180]', height: 80 },
    { text: 'Search', 'content-desc': '', class: 'android.widget.TextView', clickable: 'true', enabled: 'true', center: [960, 140], bounds: '[900,100][1020,180]', height: 80 },
  ];
  const adb = {
    shell: async () => '',
    wait: async () => {},
    tap: async () => {},
    ui: async () => (++dump === 1 ? exploringNoSearch : dump === 2 ? exploringReady : dump === 3 ? onSearch : [{ ...onSearch[0], text: '上海美食' }, onSearch[1]]),
  };
  const locator = new UiLocator({ serial: '7e9c701e', appVersion: '9.56.0' });
  const nav = new XhsNavigation(adb, { locator, guard: () => {}, clipboardPort: 38617, writeClipboard: async () => {} });
  await nav.search('上海美食', { submit: false });
  assert.ok(dump >= 3, 'should retry UI dump after 600ms hydrate wait and succeed');
});

