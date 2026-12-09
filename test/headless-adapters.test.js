'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Store} = require('../service/store');
const {LocalWorker} = require('../service/worker');
const {RawEvidenceStore} = require('../service/raw_evidence');
const {registerHeadlessAdapters} = require('../service/headless_adapters');
const {BiliAdapter} = require('../adapters/bili/adapter');
const {YouTubeAdapter} = require('../adapters/youtube/adapter');

function jsonRes(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {get: k => headers[k.toLowerCase()] ?? null},
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  };
}

function textRes(text, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {get: k => headers[k.toLowerCase()] ?? null},
    async text() { return text; },
    async json() { return JSON.parse(text); },
  };
}

function runWorker(t, {fetchImpl, execFileImpl}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawler-headless-'));
  const rawEvidence = new RawEvidenceStore(path.join(dir, 'raw'));
  const store = new Store(path.join(dir, 'queue.db'), {rawEvidence});
  const adapters = registerHeadlessAdapters(store, {
    env: {CRAWLER_BILI_ENABLED: 'true', CRAWLER_YOUTUBE_ENABLED: 'true'},
    fetchImpl,
    execFileImpl,
  });
  const worker = new LocalWorker(store, adapters);
  t.after(async () => {
    await worker.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return {store, rawEvidence, adapters, worker};
}

async function execRequest(store, worker, input) {
  const req = store.submit({schema_version: 'crawler.request.v1', ...input});
  worker.dispatch();
  await Promise.all(worker.active.values());
  return {request: store.request(req.id), results: store.results(req.id)};
}

test('BiliAdapter collects post.metrics (plays/likes/coins/collects/comments/shares), profile.get, profile.posts, and link.resolve with raw_ref archiving', async t => {
  const fetchImpl = async url => {
    if (url.endsWith('/x/web-interface/nav')) return jsonRes({code: -101, data: {wbi_img: {img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'}}});
    if (url.startsWith('https://b23.tv/')) {
      return textRes('', 302, {location: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1'});
    }
    if (url.includes('/x/web-interface/view?bvid=BV1xx411c7mD')) {
      return jsonRes({
        code: 0,
        data: {
          bvid: 'BV1xx411c7mD',
          aid: 170001,
          title: 'B站探店实测',
          desc: '视频简介',
          pic: 'https://i0.hdslb.com/bfs/archive/cover.jpg',
          pubdate: 1733600000,
          duration: 185,
          owner: {mid: 123456, name: '测试UP主', face: 'https://i0.hdslb.com/face.jpg'},
          stat: {view: 54321, like: 1200, coin: 340, favorite: 890, reply: 123, share: 0, danmaku: 45},
        },
      });
    }
    if (url.includes('/x/web-interface/card?mid=123456')) {
      return jsonRes({
        code: 0,
        data: {
          card: {mid: '123456', name: '测试UP主', sign: '美食探店', face: 'https://i0.hdslb.com/face.jpg', fans: 98000, attention: 42},
          follower: 98000,
          archive_count: 77,
          like_num: 500000,
        },
      });
    }
    if (url.includes('/x/space/wbi/arc/search?') && url.includes('mid=123456') && /w_rid=[0-9a-f]{32}/.test(url)) {
      return jsonRes({
        code: 0,
        data: {
          page: {pn: 1, ps: 30, count: 2},
          list: {
            vlist: [
              {bvid: 'BV1xx411c7mD', aid: 170001, title: '新视频', pic: 'https://i0.hdslb.com/1.jpg', created: 1733600000, play: 54321, comment: 123},
              {bvid: 'BV1yy411c7mE', aid: 170002, title: '旧视频', pic: 'https://i0.hdslb.com/2.jpg', created: 1700000000, play: 1000, comment: 5},
            ],
          },
        },
      });
    }
    return jsonRes({code: -404}, 200);
  };

  const {store, rawEvidence, worker} = runWorker(t, {fetchImpl});

  // 1. post.metrics
  const m = await execRequest(store, worker, {
    idempotency_key: 'bili-metrics-1',
    platform: 'bili',
    operation: 'post.metrics',
    targets: [{post_id: 'BV1xx411c7mD'}],
  });
  assert.equal(m.request.state, 'succeeded');
  const d = m.results[0].payload.data;
  assert.equal(d.platform_post_id, 'BV1xx411c7mD');
  assert.equal(d.plays, 54321);
  assert.equal(d.likes, 1200);
  assert.equal(d.coins, 340);
  assert.equal(d.collects, 890);
  assert.equal(d.comments, 123);
  assert.equal(d.shares, 0); // zero preserved as 0, not null
  assert.equal(d.title, 'B站探店实测');
  assert.equal(d.cover_url, 'https://i0.hdslb.com/bfs/archive/cover.jpg');
  assert.equal(d.raw, undefined); // stripped and archived into raw_ref
  assert.equal(d.raw_ref.schema, 'raw_ref.v1');
  assert.equal(rawEvidence.readJson(d.raw_ref).data.stat.coin, 340);

  // 2. profile.get
  const prof = await execRequest(store, worker, {
    idempotency_key: 'bili-prof-1',
    platform: 'bili',
    operation: 'profile.get',
    targets: [{user_id: '123456'}],
  });
  assert.equal(prof.request.state, 'succeeded');
  assert.equal(prof.results[0].payload.data.followers, 98000);
  assert.equal(prof.results[0].payload.data.nickname, '测试UP主');

  // 3. profile.posts with published_after filter: not offered (Bilibili refuses it), the adapter itself works
  const offered = store.devices().find(d => d.id === 'headless:bili').capabilities;
  assert.deepEqual(offered.map(c => c.operation).sort(), ['link.resolve', 'post.detail', 'post.metrics', 'profile.get']);
  store.register({id: 'headless:bili', kind: 'headless', capabilities: [...offered, {platform: 'bili', operation: 'profile.posts'}]});
  const posts = await execRequest(store, worker, {
    idempotency_key: 'bili-posts-1',
    platform: 'bili',
    operation: 'profile.posts',
    targets: [{user_id: '123456'}],
    params: {max_items: 10, published_after: '2024-01-01T00:00:00Z'},
  });
  assert.equal(posts.request.state, 'succeeded');
  assert.equal(posts.results[0].payload.data.items.length, 1);
  assert.equal(posts.results[0].payload.data.items[0].platform_post_id, 'BV1xx411c7mD');

  // 4. link.resolve
  const link = await execRequest(store, worker, {
    idempotency_key: 'bili-link-1',
    platform: 'bili',
    operation: 'link.resolve',
    targets: [{url: 'https://b23.tv/abc123'}],
  });
  assert.equal(link.request.state, 'succeeded');
  assert.equal(link.results[0].payload.data.post_id, 'BV1xx411c7mD');
});

test('BiliAdapter emits structured error codes for deleted, rate-limited, and auth-required responses', async t => {
  const cases = [
    {resp: jsonRes({code: 62002, message: '稿件不可见'}), expected: 'VIDEO_PRIVATE_OR_DELETED', scope: 'item'},
    {resp: jsonRes({code: -412, message: 'rate limited'}), expected: 'RATE_LIMITED', scope: 'platform'},
    {resp: jsonRes({code: -352, message: 'risk control'}), expected: 'AUTH_REQUIRED', scope: 'platform'},
    {resp: textRes('server error', 503), expected: 'UPSTREAM_ERROR', scope: 'device'},
  ];
  for (let i = 0; i < cases.length; i++) {
    const adapter = new BiliAdapter({fetchImpl: async () => cases[i].resp});
    const ctx = {
      claim: {device_id: 'headless:bili', target: {post_id: 'BV1xx411c7mD'}, payload: {platform: 'bili', operation: 'post.detail', params: {}, limits: {}, cache: {mode: 'refresh'}}},
      resume: {binding: 'b', seen_ids: [], cursor: null},
      signal: new AbortController().signal,
      guard() {},
      input: async fn => fn(),
      commit() {},
      waitForDecision: async () => 'continue',
    };
    await assert.rejects(adapter.execute(ctx), err => err.code === cases[i].expected && err.scope === cases[i].scope);
  }
});

test('YouTubeAdapter collects post.metrics via yt-dlp AND falls back cleanly to watch page + RSS when yt-dlp is absent', async t => {
  // Part A: yt-dlp available
  const ytdlpExec = (_bin, args, _opts, cb) => {
    if (args.includes('--flat-playlist')) {
      return cb(null, JSON.stringify({
        channel_id: 'UC12345678901234567890ab',
        entries: [{id: 'dQw4w9WgXcQ', title: 'Video One', view_count: 99999, upload_date: '20261201', thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq.jpg'}],
      }), '');
    }
    if (args.includes('--playlist-items')) {
      return cb(null, JSON.stringify({
        channel_id: 'UC12345678901234567890ab',
        uploader_id: '@testcreator',
        channel: 'Test Creator',
        channel_follower_count: 45200,
        description: 'Channel bio',
      }), '');
    }
    return cb(null, JSON.stringify({
      id: 'dQw4w9WgXcQ',
      title: 'Food Review Tokyo',
      description: 'Great ramen',
      thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxres.jpg',
      timestamp: 1733600000,
      view_count: 88888,
      like_count: 4321,
      comment_count: 210,
      channel_id: 'UC12345678901234567890ab',
      channel: 'Test Creator',
    }), '');
  };

  const r1 = runWorker(t, {execFileImpl: ytdlpExec, fetchImpl: async () => { throw new Error('unexpected fetch'); }});
  const ym = await execRequest(r1.store, r1.worker, {
    idempotency_key: 'yt-metrics-1',
    platform: 'youtube',
    operation: 'post.metrics',
    targets: [{post_id: 'dQw4w9WgXcQ'}],
  });
  assert.equal(ym.request.state, 'succeeded');
  const yd = ym.results[0].payload.data;
  assert.equal(yd.platform_post_id, 'dQw4w9WgXcQ');
  assert.equal(yd.plays, 88888);
  assert.equal(yd.likes, 4321);
  assert.equal(yd.comments, 210);
  assert.equal(yd.source, 'yt-dlp');
  assert.equal(yd.raw_ref.schema, 'raw_ref.v1');

  const yp = await execRequest(r1.store, r1.worker, {
    idempotency_key: 'yt-prof-1',
    platform: 'youtube',
    operation: 'profile.get',
    targets: [{user_id: '@testcreator'}],
  });
  assert.equal(yp.request.state, 'succeeded');
  assert.equal(yp.results[0].payload.data.followers, 45200);

  // Part B: yt-dlp ENOENT -> fallback to watch page & RSS XML
  const noYtdlp = (_bin, _args, _opts, cb) => cb(Object.assign(new Error('spawn yt-dlp ENOENT'), {code: 'ENOENT'}), '', '');
  const fallbackFetch = async url => {
    if (url.includes('/watch?v=dQw4w9WgXcQ')) {
      const player = {
        playabilityStatus: {status: 'OK'},
        videoDetails: {videoId: 'dQw4w9WgXcQ', title: 'Fallback Title', viewCount: '123456', author: 'Fallback Creator', channelId: 'UC12345678901234567890ab', thumbnail: {thumbnails: [{url: 'https://i.ytimg.com/fb.jpg'}]}},
        microformat: {playerMicroformatRenderer: {publishDate: '2026-12-01'}},
      };
      const init = {likeCount: 555, commentCount: {simpleText: '1.2K'}};
      return textRes(`<script>var ytInitialPlayerResponse = ${JSON.stringify(player)}; var ytInitialData = ${JSON.stringify(init)};</script>`);
    }
    if (url.includes('/feeds/videos.xml?channel_id=UC12345678901234567890ab')) {
      return textRes(`<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
          <yt:channelId>UC12345678901234567890ab</yt:channelId>
          <author><name>Fallback Creator</name></author>
          <entry>
            <yt:videoId>abcDEF12345</yt:videoId>
            <title>RSS Video 1</title>
            <published>2026-12-05T08:00:00+00:00</published>
            <media:thumbnail url="https://i.ytimg.com/vi/abcDEF12345/hq.jpg"/>
            <media:statistics views="7777"/>
          </entry>
        </feed>`);
    }
    return textRes('not found', 404);
  };

  const r2 = runWorker(t, {execFileImpl: noYtdlp, fetchImpl: fallbackFetch});
  const fbDetail = await execRequest(r2.store, r2.worker, {
    idempotency_key: 'yt-fb-1',
    platform: 'youtube',
    operation: 'post.detail',
    targets: [{post_id: 'https://youtu.be/dQw4w9WgXcQ'}],
  });
  assert.equal(fbDetail.request.state, 'succeeded');
  assert.equal(fbDetail.results[0].payload.data.plays, 123456);
  assert.equal(fbDetail.results[0].payload.data.likes, 555);
  assert.equal(fbDetail.results[0].payload.data.comments, 1200);
  assert.equal(fbDetail.results[0].payload.data.source, 'watch_page');

  const fbPosts = await execRequest(r2.store, r2.worker, {
    idempotency_key: 'yt-fb-posts-1',
    platform: 'youtube',
    operation: 'profile.posts',
    targets: [{user_id: 'UC12345678901234567890ab'}],
  });
  assert.equal(fbPosts.request.state, 'succeeded');
  assert.equal(fbPosts.results[0].payload.data.source, 'rss');
  assert.equal(fbPosts.results[0].payload.data.items[0].platform_post_id, 'abcDEF12345');
  assert.equal(fbPosts.results[0].payload.data.items[0].plays, 7777);
});

test('YouTubeAdapter emits VIDEO_PRIVATE_OR_DELETED, AUTH_REQUIRED, and RATE_LIMITED cleanly', async () => {
  const noYtdlp = (_bin, _args, _opts, cb) => cb(Object.assign(new Error('ENOENT'), {code: 'ENOENT'}), '', '');
  const mkCtx = () => ({
    claim: {device_id: 'headless:youtube', target: {post_id: 'dQw4w9WgXcQ'}, payload: {platform: 'youtube', operation: 'post.detail', params: {}, limits: {}, cache: {mode: 'refresh'}}},
    resume: {binding: 'b', seen_ids: [], cursor: null},
    signal: new AbortController().signal,
    guard() {},
    input: async fn => fn(),
    commit() {},
    waitForDecision: async () => 'continue',
  });

  const privAdapter = new YouTubeAdapter({
    execFileImpl: noYtdlp,
    fetchImpl: async () => textRes('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"ERROR","reason":"This video is private"}};</script>'),
  });
  await assert.rejects(privAdapter.execute(mkCtx()), {code: 'VIDEO_PRIVATE_OR_DELETED', scope: 'item'});

  const authAdapter = new YouTubeAdapter({
    execFileImpl: noYtdlp,
    fetchImpl: async () => textRes('<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in"}};</script>'),
  });
  await assert.rejects(authAdapter.execute(mkCtx()), {code: 'AUTH_REQUIRED', scope: 'platform'});

  const rateAdapter = new YouTubeAdapter({
    execFileImpl: noYtdlp,
    fetchImpl: async () => textRes('Too Many Requests', 429),
  });
  await assert.rejects(rateAdapter.execute(mkCtx()), {code: 'RATE_LIMITED', scope: 'platform'});
});

test('headless Bili/YouTube dispatch runs without touching or blocking physical Android phones', async t => {
  const fetchImpl = async () => jsonRes({
    code: 0,
    data: {bvid: 'BV1xx411c7mD', title: 'Test', stat: {view: 10, like: 1, coin: 2, favorite: 3, reply: 4, share: 5}},
  });
  const {store, worker} = runWorker(t, {fetchImpl});
  store.register({id: 'android:phone1', kind: 'android', serial: 'phone1', capabilities: [{platform: 'xiaohongshu', operation: 'post.detail'}]});
  const phoneLease = store.externalLease('android:phone1', 'operator:busy');

  const res = await execRequest(store, worker, {
    idempotency_key: 'bili-no-phone-block',
    platform: 'bili',
    operation: 'post.metrics',
    targets: [{post_id: 'BV1xx411c7mD'}],
  });
  assert.equal(res.request.state, 'succeeded');
  assert.equal(res.results[0].payload.data.coins, 2);
  // Phone lease remained undisturbed
  assert.equal(store.assertLease(phoneLease).owner, 'operator:busy');
});
