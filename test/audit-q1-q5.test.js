'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../service/store');
const { Pacer, loadProfile } = require('../service/pacer');
const { DeviceModes } = require('../service/device_modes');
const { WebActivity, activityDay } = require('../service/web_activity');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const settle = async a => { await Promise.all([...a.running.values()].map(r=>r.task)); };

test('Q2: activityDay rolls at 04:00 CST so 00:22 send belongs to prior night, not next evening quota', t => {
  const prevNight = Date.parse('2026-12-13T21:30:00+08:00');
  const afterMidnight = Date.parse('2026-12-14T00:22:59+08:00');
  const nextEvening = Date.parse('2026-12-14T21:30:00+08:00');
  assert.equal(activityDay(prevNight), activityDay(afterMidnight), '21:30 and 00:22 share same activity day');
  assert.notEqual(activityDay(afterMidnight), activityDay(nextEvening), '00:22 does not eat next evening quota');

  let now = nextEvening;
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  const phone = 'android:7e9c701e';
  store.register({ id: phone, kind: 'android', serial: 's', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.modes = new DeviceModes(store);
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });
  const plan = {
    devices: {
      [phone]: {
        dm: { avg: 1, min: 1, max: 1 },
        follow: { avg: 1, min: 1, max: 1 },
        active: [['12:00', '13:30'], ['21:00', '25:00']],
      },
    },
    gap_min: [20, 30],
    dm_after_days: [1, 1],
    inbox_every_min: [120, 120],
  };
  const activity = new WebActivity(store, new Map([[phone, { activity: async () => ({}) }]]), { pacer, random: () => 0.5, plan, phoneActivity: true });
  const uid1 = 'a'.repeat(24), uid2 = 'b'.repeat(24);
  // Previous night follow + DM finished at 00:22 CST (same calendar day, previous activityDay)
  store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,done_at) VALUES('dm',?,?,'done',?,?)")
    .run(phone, JSON.stringify({ user_id: uid1, nickname: 'prev', message: 'hi' }), prevNight, afterMidnight);
  store.db.prepare("INSERT INTO dm_threads(device_id,user_id,nickname,messages,checked_at) VALUES(?,?,?,'[]',?)")
    .run(phone, uid1, 'prev', nextEvening - 5 * MIN);
  // New DM ready for tonight
  store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,done_at) VALUES('follow',?,?,'done',?,?)")
    .run(phone, JSON.stringify({ user_id: uid2, nickname: 'next' }), prevNight - 2 * DAY, prevNight - 2 * DAY);
  const nextDmId = store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES('dm',?,?,'approved',?)")
    .run(phone, JSON.stringify({ user_id: uid2, nickname: 'next', message: 'hello' }), prevNight).lastInsertRowid;

  const job = activity.due(phone, nextEvening, { phone: true });
  assert.equal(job?.kind, 'dm', 'evening DM must fire despite 00:22 send');
  assert.equal(job?.activity?.id, Number(nextDmId));
});

test('Q1: saveThread bumps last_in_at and emits dm.replied even when viewport slides and inbound count stays equal', t => {
  let now = Date.parse('2026-12-06T00:00:53+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  t.after(() => store.close());
  const phone = 'android:7e9c701e', uid = 'c'.repeat(24);
  const activity = new WebActivity(store, new Map(), { plan: { devices: {} }, phoneActivity: true });

  activity.saveThread(phone, {
    user_id: uid, nickname: '小贤',
    messages: [
      { dir: 'out', text: 'open', at: now - 3 * HOUR },
      { dir: 'in', text: '你好，请问哪个餐厅呢？', at: now - 10 * MIN },
    ],
  });
  const firstRow = store.db.prepare('SELECT last_in_at FROM dm_threads WHERE user_id=?').get(uid);
  assert.equal(firstRow.last_in_at, now);

  // Viewport slides: old inbound bubble scrolled out, new reply "你的" scrolled in -> inbound count still 1!
  now = Date.parse('2026-12-06T14:09:00+08:00');
  activity.saveThread(phone, {
    user_id: uid, nickname: '小贤',
    messages: [
      { dir: 'out', text: '那怎么联系你比较方便呀？', at: now - 13 * HOUR },
      { dir: 'in', text: '你的', at: now - MIN },
    ],
  });
  const secondRow = store.db.prepare('SELECT last_in_at FROM dm_threads WHERE user_id=?').get(uid);
  assert.equal(secondRow.last_in_at, now, 'second reply must update last_in_at even if inbound count stayed 1');
  const events = store.db.prepare("SELECT * FROM events WHERE type='dm.replied'").all();
  assert.equal(events.length, 2, 'must emit dm.replied for the second reply');

  // Re-reading identical messages must NOT re-emit
  now += 30 * MIN;
  activity.saveThread(phone, {
    user_id: uid, nickname: '小贤',
    messages: [
      { dir: 'out', text: '那怎么联系你比较方便呀？', at: now - 13 * HOUR - 30 * MIN },
      { dir: 'in', text: '你的', at: now - 31 * MIN },
    ],
  });
  assert.equal(store.db.prepare("SELECT * FROM events WHERE type='dm.replied'").all().length, 2);
});

test('Q5: inbox logs unmatched_unread nicknames and matches known threads by user_id or trimmed nickname', async t => {
  let now = Date.parse('2026-12-14T21:40:00+08:00');
  const store = new Store(':memory:', { now: () => now, leaseMs: 30000 });
  const phone = 'android:7e9c701e', uid1 = 'd'.repeat(24), uid2 = 'e'.repeat(24);
  store.register({ id: phone, kind: 'android', serial: 's', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.modes = new DeviceModes(store);
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => now, random: () => 0.5 });
  const calls = [];
  const adapter = {
    activity: async (route, body) => {
      calls.push([route, body]);
      if (route === '/inbox') {
        return {
          threads: [
            { user_id: uid1, nickname: 'RenamedCreator', unread: true },
            { nickname: '  Spacing  Nick ', unread: true },
            { nickname: '小红书官方通知', unread: true },
          ],
        };
      }
      if (route === '/thread') {
        return { messages: [{ dir: 'out', text: 'hi', at: now - HOUR }, { dir: 'in', text: 'ok!', at: now - MIN }] };
      }
      return {};
    },
  };
  const activity = new WebActivity(store, new Map([[phone, adapter]]), { pacer, random: () => 0.5, plan: { devices: {} }, phoneActivity: true });
  t.after(async () => { await activity.close(); store.close(); });

  store.db.prepare("INSERT INTO dm_threads(device_id,user_id,nickname,messages,checked_at) VALUES(?,?,?,'[]',?)").run(phone, uid1, 'OldName', now - 2 * HOUR);
  store.db.prepare("INSERT INTO dm_threads(device_id,user_id,nickname,messages,checked_at) VALUES(?,?,?,'[]',?)").run(phone, uid2, 'Spacing Nick', now - 2 * HOUR);

  activity.run(store.devices()[0], { kind: 'inbox' }, 15 * MIN);
  await settle(activity);

  const threadCalls = calls.filter(c => c[0] === '/thread').map(c => c[1].user_id);
  assert.deepEqual(threadCalls, [uid1, uid2], 'matched both renamed user_id and whitespace-normalized nickname');
  const ev = store.db.prepare("SELECT payload FROM events WHERE type='activity.inbox' ORDER BY seq DESC LIMIT 1").get();
  const payload = JSON.parse(ev.payload);
  assert.equal(payload.unread, 3);
  assert.deepEqual(payload.unmatched_unread, ['小红书官方通知']);
});
