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
const { XhsSocial } = require('../adapters/xhs-phone/social');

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
  assert.equal(guard.limits('android:7e9c701e', duringProb).cap, 18, 'Redmi 48h recovery cap must be 18/h');
  assert.equal(guard.limits('android:c7dee0b3', duringProb).cap, 18, 'OPPO 48h recovery cap must be 18/h');
  assert.equal(guard.limits('android:7e9c701e', afterProb).cap, 24, 'Redmi steady-state cap must be 24/h');
  assert.equal(guard.limits('android:c7dee0b3', afterProb).cap, 24, 'OPPO steady-state cap must be 24/h');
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

test('Q1.3c XhsPhoneSocial confirmPublished recognizes Chinese 发布成功 banner from OPPO #142', async () => {
  const oppoBanner = [
    { text: '发布成功🎉，请完善个人资料', class: 'android.widget.TextView', center: [540, 400], bounds: '[100,360][980,440]' },
    { text: '保存', class: 'android.widget.Button', clickable: 'true', center: [540, 1400], bounds: '[200,1350][880,1450]' },
  ];
  const homeWithTab = [
    { text: '首页', 'content-desc': '首页', class: 'android.widget.TextView', center: [100, 2250], bounds: '[0,2200][200,2340]' },
    { text: '消息', 'content-desc': '消息', class: 'android.widget.TextView', center: [700, 2250], bounds: '[600,2200][800,2340]' },
    { text: '我', 'content-desc': '我', class: 'android.widget.TextView', clickable: 'true', center: [950, 2250], bounds: '[850,2200][1050,2340]' },
    { text: '', 'content-desc': '发布', class: 'android.widget.ImageView', clickable: 'true', center: [540, 2250], bounds: '[480,2200][600,2340]' },
  ];
  let step = 0;
  const adb = { shell: async () => '', wait: async () => {}, tap: async () => {}, ui: async () => (++step === 1 ? oppoBanner : homeWithTab) };
  const social = new XhsSocial(adb, { guard: () => {}, random: () => 0.5 });
  social.pause = async () => {};
  social.back = async () => {};
  social.noteOnMe = async () => false;
  const res = await social.confirmPublished('下班以后先吃一口甜');
  assert.equal(res, 'published', 'Chinese 发布成功🎉 prompt must confirm publication instead of PUBLISH_UNCONFIRMED');
});

test('Q1.4 WebActivity preserves approved follows while device is braked and grants +24h grace after brake', (t) => {
  let now = Date.UTC(2026, 11, 11, 1, 30, 0);
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [] });
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });
  const act = new WebActivity(store, new Map([['android:c7dee0b3', { activity: async () => ({}) }]]), { pacer, phoneActivity: true });

  const a = act.propose('follow', 'android:c7dee0b3', { user_id: '5a754bc1e8ac2b03736f5aa3', nickname: '小羊ura' });
  assert.equal(a.state, 'approved');

  // Brake the phone at +30h until +54h (crossing the 48h FOLLOW_TTL mark!)
  now += 30 * HOUR;
  pacer.row('android:c7dee0b3', now);
  store.db.prepare('UPDATE device_pacing SET brake_until=?, last_brake_at=? WHERE device_id=?').run(now + 24 * HOUR, now, 'android:c7dee0b3');

  // At +49h (past 48h TTL, still braked): MUST NOT expire!
  now += 19 * HOUR;
  act.due('android:c7dee0b3', now, { phone: true });
  assert.equal(act.get(a.id).state, 'approved', 'approved follow must not expire while device is actively braked');

  // At +60h (brake ended at +54h, within +24h post-brake grace up to 72h): STILL approved!
  now += 11 * HOUR;
  act.due('android:c7dee0b3', now, { phone: true });
  assert.equal(act.get(a.id).state, 'approved', 'approved follow gets +24h grace after a brake');

  // At +73h (past 72h grace): now expires cleanly
  now += 13 * HOUR;
  act.due('android:c7dee0b3', now, { phone: true });
  assert.equal(act.get(a.id).state, 'expired', 'approved follow expires cleanly after 72h grace');
});
