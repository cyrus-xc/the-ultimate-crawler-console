'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/store');
const { Pacer, loadProfile, localDay } = require('../service/pacer');
const { DiscoverySessions } = require('../service/discovery_sessions');
const { incidentFacts, factLine } = require('../tools/watcher/facts');
const { Watcher } = require('../tools/watcher/watcher');
const { parsers } = require('../adapters/xhs-phone/social');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const AFTERNOON = localDay(Date.UTC(2026, 11, 11, 6)) + 14 * HOUR; // 14:00 CST
const REDMI = 'android:7e9c701e';
const OPPO = 'android:c7dee0b3';
const WEB = 'web:xhs:default';
const UID = '61b2d5530000000010006dd1';

function makeStore(t, nowRef) {
  const store = new Store(':memory:', { now: () => nowRef.v });
  t.after(() => store.close());
  const xhsCaps = ['profile.posts', 'post.detail', 'profile.get'].map((operation) => ({ platform: 'xiaohongshu', operation }));
  store.register({ id: WEB, kind: 'web', capabilities: xhsCaps });
  store.register({ id: REDMI, kind: 'android', serial: '7e9c701e', capabilities: xhsCaps });
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3', capabilities: xhsCaps });
  return store;
}

test('Q1 DiscoverySessions skips braked/sleeping devices and triggers pacer.brake() on XHS_NOTE_IDS_ALTERED', async (t) => {
  const nowRef = { v: AFTERNOON };
  const store = makeStore(t, nowRef);
  const prof = loadProfile('human_v1');
  delete prof.android.usage;
  delete prof.web.usage;
  const pacer = new Pacer(store, prof, { now: () => nowRef.v, random: () => 0.5 });

  // Brake OPPO via a prior platform signal
  pacer.started(OPPO, 'profile.posts', nowRef.v);
  pacer.finished(OPPO, 'XHS_NOTE_IDS_ALTERED', nowRef.v, 'profile.posts');
  assert.equal(pacer.state(OPPO, nowRef.v).state, 'brake');

  // Even though Redmi has more 24h attempts, discovery MUST skip braked OPPO and choose Redmi
  const used = [];
  const fakeAdapter = (id) => ({
    execute: async ({ commit }) => {
      used.push(id);
      commit({
        items: [{
          key: 'p1',
          value: {
            phase: 'result',
            data: {
              end_observed: true,
              raw: { feeds: [{ id: '6934c21a0000000001001234', noteCard: { displayTitle: 'ok', time: nowRef.v - 3600e3 } }] },
            },
          },
        }],
      });
    },
  });
  const adapters = new Map([[OPPO, fakeAdapter(OPPO)], [REDMI, fakeAdapter(REDMI)], [WEB, fakeAdapter(WEB)]]);
  const disc = new DiscoverySessions({ store, adapters, pacer, now: () => nowRef.v });
  const opened = await disc.open({ schema_version: 'crawler.discovery.v1', platform: 'xiaohongshu', user_id: UID, mode: 'count', count: 1 });
  assert.equal(opened.device_id, REDMI, 'braked OPPO must be skipped in favor of healthy Redmi');
  await disc.cancel(opened.session_id, 'pipeline');

  // If discovery hits XHS_NOTE_IDS_ALTERED on Redmi, pacer MUST immediately brake Redmi too
  const failAdapters = new Map([
    [REDMI, { execute: async () => { const e = new Error('altered'); e.code = 'XHS_NOTE_IDS_ALTERED'; throw e; } }],
  ]);
  const discFail = new DiscoverySessions({ store, adapters: failAdapters, pacer, now: () => nowRef.v });
  await assert.rejects(
    () => discFail.open({ schema_version: 'crawler.discovery.v1', platform: 'xiaohongshu', user_id: UID, mode: 'count', count: 1, routing: { kinds: ['android'], device_ids: [REDMI] } }),
    { code: 'XHS_NOTE_IDS_ALTERED' },
  );
  assert.equal(pacer.state(REDMI, nowRef.v).state, 'brake', 'discovery XHS_NOTE_IDS_ALTERED must trigger pacer brake');
});

test('Q1+Q2 preferredDevices prioritizes web for background profile reads and puts recovering phones last', (t) => {
  const nowRef = { v: AFTERNOON };
  const store = makeStore(t, nowRef);
  const pacer = new Pacer(store, loadProfile('human_v1'), { now: () => nowRef.v, random: () => 0.5 });

  // Give OPPO active recovery pace_ceiling even though Redmi has more attempts
  pacer.row(OPPO, nowRef.v);
  pacer.row(REDMI, nowRef.v);
  store.db.prepare('UPDATE device_pacing SET pace_ceiling=1.0, ceiling_until=? WHERE device_id=?').run(nowRef.v + 3 * DAY, OPPO);

  const devs = store.devices();
  // Campaign priority: android first, clean Redmi before recovering OPPO
  const campOrder = store.preferredDevices(devs, { priority: 'campaign', operation: 'profile.posts', params: {} }).map((d) => d.id);
  assert.equal(campOrder[0], REDMI);
  assert.equal(campOrder[1], OPPO);
  assert.equal(campOrder[2], WEB);

  // Normal & background profile.posts: fast Web first (1-3s), then clean Redmi, then recovering OPPO
  for (const prio of ['normal', 'background', undefined]) {
    const order = store.preferredDevices(devs, { priority: prio, operation: 'profile.posts', params: prio === 'background' ? {} : { max_items: 13 } }).map((d) => d.id);
    assert.equal(order[0], WEB, `priority=${prio} profile.posts must prefer web`);
    assert.equal(order[1], REDMI);
    assert.equal(order[2], OPPO);
  }

  // Verify live per-device caps & recovery settings from config/pacing.json
  const webSet = pacer.settings(WEB);
  const oppoSet = pacer.settings(OPPO);
  assert.equal(webSet.daily_cap, 160);
  assert.equal(webSet.hourly_cap, 20);
  assert.equal(webSet.rate.per_hour, 20);
  store.db.prepare('UPDATE device_pacing SET last_brake_at=?, brake_until=? WHERE device_id=?').run(nowRef.v - 3600e3, nowRef.v - 600e3, OPPO);
  const oppoRec = pacer.settings(OPPO, nowRef.v);
  assert.equal(oppoSet.daily_cap, 120);
  assert.equal(oppoRec.daily_cap, 80);
  assert.equal(oppoRec.hourly_cap, 13);
  assert.deepEqual(oppoRec.runs['profile.posts'].run, [2, 5]);
  assert.deepEqual(loadProfile('human_v1').android.devices[OPPO].exclude_ops, ['search.posts']);
  // Web sleeps 02:00-06:30 CST (+-35m max shift+jitter => awake <= 07:05) so asleep at 03:30 and awake at 07:43 every day
  for (let d = 0; d < 14; d++) {
    const at0330 = localDay(AFTERNOON) + d * DAY + 3 * HOUR + 30 * MIN;
    const at0743 = localDay(AFTERNOON) + d * DAY + 7 * HOUR + 43 * MIN;
    assert.ok(pacer.sleepWindow(WEB, at0330), `web must sleep at 03:30 CST on day ${d}`);
    assert.equal(pacer.sleepWindow(WEB, at0743), null, `web must be awake at 07:43 CST on day ${d}`);
  }
});

test('Q5a facts.js & Watcher expose 48h discovery bypass, repeat trust signals, and crawl-only account causes', (t) => {
  const res = incidentFacts(
    { code: 'XHS_NOTE_IDS_ALTERED', op: 'profile.posts' },
    { items: [{ t: -76, op: 'profile.posts', state: 'succeeded' }, { t: -8, op: 'profile.posts', state: 'failed', code: 'XHS_NOTE_IDS_ALTERED' }], gaps_s: [47] },
    [],
    {
      dailyCap: 35,
      countToday: 3,
      discoveryTrustSignals48h: 4,
      discoveryBypass48h: 2,
      trustSignals48h: 6,
      socialActivities7d: 0,
      profilePostsShare3d: 0.99,
    },
  );
  const ids = res.candidates.map((c) => c.id);
  assert.ok(ids.includes('discovery_bypass'));
  assert.ok(ids.includes('repeat_trust_signal'));
  assert.ok(ids.includes('crawl_only_account'));
  const line = factLine(res.facts);
  assert.match(line, /6 trust signals in 48 h/);
  assert.match(line, /0 social activities in 7 d/);

  // Watcher.newEvents() must capture discovery.failed events
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-watch-disc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'queue.db'), { now: () => AFTERNOON });
  t.after(() => store.close());
  store.register({ id: OPPO, kind: 'android', serial: 'c7dee0b3' });
  const w = new Watcher({ runtime: dir, now: () => AFTERNOON, env: {} });
  t.after(() => w.db.close());
  store.event(null, 'device.registered', { device_id: OPPO });
  w.newEvents();
  store.event(null, 'discovery.failed', { device_id: OPPO, code: 'XHS_NOTE_IDS_ALTERED', operation: 'profile.posts' });
  const evs = w.newEvents();
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'discovery.failed');
  assert.equal(evs[0].code, 'XHS_NOTE_IDS_ALTERED');
});

test('Q5b Redmi scrolled English inbox (Messages + Create按钮 without shortcut tiles) is recognized and parses KOL replies', () => {
  const n = (text, bounds, extra = {}) => {
    const m = bounds.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    const center = m ? [Math.round((+m[1] + +m[3]) / 2), Math.round((+m[2] + +m[4]) / 2)] : null;
    return { text, 'content-desc': '', bounds, center, clickable: 'false', enabled: 'true', ...extra };
  };
  const scrolledInbox = [
    n('', '[0,0][1080,2340]'),
    n('Messages', '[440,120][640,190]'),
    n('', '[930,115][1050,195]', { 'content-desc': 'Create按钮', clickable: 'true' }),
    n('', '[0,240][1080,440]', { clickable: 'true', 'content-desc': '小鬼饿了，，，哈喽 发我🫧，Tue' }),
    n('小鬼饿了', '[200,260][420,315]'),
    n('Tue', '[930,260][1040,315]'),
    n('哈喽 发我🫧', '[200,335][620,395]'),
    n('', '[0,2180][1080,2340]'),
    n('', '[650,2200][850,2320]', { 'content-desc': 'Messages', clickable: 'true' }),
  ];
  assert.equal(parsers.isInbox(scrolledInbox), true, 'scrolled Messages + Create按钮 top bar must confirm inbox');
  const threads = parsers.inboxThreads(scrolledInbox, Date.parse('2026-12-11T01:00:00Z'));
  assert.equal(threads.length, 1);
  assert.equal(threads[0].nickname, '小鬼饿了');
  assert.equal(threads[0].last_text, '哈喽 发我🫧');

  // Home screen with bottom-bar Messages tab only must NOT match isInbox
  const homeOnly = [
    n('', '[0,0][1080,2340]'),
    n('Explore', '[440,120][640,190]'),
    n('', '[650,2200][850,2320]', { 'content-desc': 'Messages', clickable: 'true' }),
  ];
  assert.equal(parsers.isInbox(homeOnly), false);
});
