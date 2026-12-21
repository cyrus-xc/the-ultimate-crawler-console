'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {BiliAdapter, wbiQuery, normalizeSearchItem, normalizeComment} = require('../adapters/bili/adapter');
const {YouTubeAdapter, pickSubtitleTracks, json3Segments, normalizeComment: ytComment} = require('../adapters/youtube/adapter');
const {MediaWebAdapter} = require('../adapters/media-web/adapter');
const {registerWebAdapters} = require('../service/web_adapters');
const {registerHeadlessAdapters} = require('../service/headless_adapters');

const jsonRes = body => ({ok: true, status: 200, json: async () => body, headers: {get: () => null}});

test('WBI signing matches the published example', async () => {
  const bili = new BiliAdapter({fetchImpl: async () => jsonRes({code: -101, data: {wbi_img: {
    img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'}}})});
  const key = await bili.mixinKey();
  assert.equal(key, 'ea1db124af3c7062474693fa704f4ff8');
  assert.equal(wbiQuery({foo: '114', bar: '514', zab: 1919810}, key, 1702204169), 'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4');
});

test('Bilibili cookies of the logged-in profile go on every request', () => {
  const bili = new BiliAdapter({});
  bili.setCookies([{name: 'SESSDATA', value: 's'}, {name: 'DedeUserID', value: '1'}]);
  assert.equal(bili.headers().cookie, 'SESSDATA=s; DedeUserID=1');
});

test('Bilibili search rows and comments are normalized', () => {
  const v = normalizeSearchItem({bvid: 'BV1', aid: 9, title: '<em class="keyword">咖啡</em>店', pic: '//i0.hdslb.com/a.jpg', play: 10, like: 3, favorites: 2, review: 1, danmaku: 4, duration: '3:05', mid: 7, author: 'up'});
  assert.equal(v.title, '咖啡店');
  assert.equal(v.cover_url, 'https://i0.hdslb.com/a.jpg');
  assert.equal(v.duration_seconds, 185);
  assert.deepEqual(v.metrics, {plays: 10, danmaku: 4}, 'a search row shows plays and danmaku only');
  const c = normalizeComment({rpid_str: '55', content: {message: '好看'}, like: 2, rcount: 1, ctime: 1700000000, mid: 8, member: {uname: 'a'}, reply_control: {location: 'IP属地：上海'}});
  assert.equal(c.comment_id, '55');
  assert.equal(c.ip_location, 'IP属地：上海');
});

test('Bilibili post.detail attaches the subtitle tracks once logged in', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    if (url.endsWith('/x/web-interface/nav')) return jsonRes({code: 0, data: {wbi_img: {img_url: 'https://x/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://x/4932caff0ff746eab6f01bf08b70ac45.png'}}});
    if (url.includes('/x/web-interface/view?')) return jsonRes({code: 0, data: {bvid: 'BV1xx411c7mD', aid: 9, cid: 11, stat: {view: 100, like: 5, coin: 4, favorite: 3, reply: 2, share: 1, danmaku: 6}}});
    if (url.includes('/x/player/wbi/v2?')) return jsonRes({code: 0, data: {subtitle: {subtitles: [{lan: 'ai-zh', lan_doc: '中文（自动生成）', subtitle_url: '//aisubtitle.hdslb.com/s.json'}]}}});
    if (url === 'https://aisubtitle.hdslb.com/s.json') return jsonRes({body: [{from: 0, to: 1.5, content: '大家好'}, {from: 1.5, to: 3, content: '今天'}]});
    throw new Error('unexpected ' + url);
  };
  const bili = new BiliAdapter({fetchImpl});
  bili.setCookies([{name: 'SESSDATA', value: 's'}]);
  const commits = [];
  await bili.execute({guard() {}, input: fn => fn(), commit: c => commits.push(c), waitForDecision: async () => 'continue', signal: new AbortController().signal,
    claim: {device_id: 'web:bili:default', target: {post_id: 'BV1xx411c7mD'}, payload: {operation: 'post.detail', params: {}, limits: {}, cache: {mode: 'refresh'}}}, resume: {binding: 'b', seen_ids: []}});
  const data = commits[0].items[0].value.data;
  assert.deepEqual([data.plays, data.coins, data.collects, data.likes, data.comments], [100, 4, 3, 5, 2]);
  assert.equal(data.subtitles[0].auto, true);
  assert.equal(data.subtitles[0].text, '大家好\n今天');
});

test('YouTube picks uploaded tracks and the original-language auto track', () => {
  const tracks = pickSubtitleTracks({language: 'en', subtitles: {de: [], 'en-US': [], live_chat: [], 'zh-Hans': []}, automatic_captions: {'en-orig': [], fr: [], 'zh-Hans': []}});
  assert.deepEqual(tracks.map(t => t.language), ['en-US', 'zh-Hans', 'de', 'en-orig']);
  assert.deepEqual(json3Segments({events: [{tStartMs: 1000, dDurationMs: 500, segs: [{utf8: 'hi '}, {utf8: 'there'}]}, {tStartMs: 2000, segs: [{utf8: '\n'}]}]}),
    [{start: 1, end: 1.5, text: 'hi there'}]);
  assert.equal(ytComment({id: 'c1', parent: 'root', text: 't', like_count: 3, timestamp: 1700000000, author: 'a', author_id: 'UC1'}).parent_id, null);
});

test('YouTube runs yt-dlp with the profile cookies and a JS runtime', async () => {
  let seen;
  const yt = new YouTubeAdapter({env: {}, execFileImpl: (bin, args, opts, cb) => { seen = args; cb(null, JSON.stringify({entries: [{id: 'v1', title: 't', view_count: 9, channel_id: 'UC1'}]}), ''); }});
  yt.setCookies([{name: 'LOGIN_INFO', value: 'x', domain: '.youtube.com', path: '/', secure: true, expires: 2000000000}]);
  const commits = [];
  await yt.execute({guard() {}, input: fn => fn(), commit: c => commits.push(c), waitForDecision: async () => 'continue', signal: new AbortController().signal,
    claim: {device_id: 'web:youtube:default', target: {keyword: 'cafe'}, payload: {operation: 'search.posts', params: {max_items: 5, sort: '最新'}, limits: {}, cache: {mode: 'refresh'}}}, resume: {binding: 'b', seen_ids: []}});
  assert.deepEqual(seen.slice(0, 4), ['--cookies', yt.cookieFile, '--js-runtimes', 'node']);
  assert.ok(seen.includes('ytsearchdate5:cafe'));
  assert.equal(commits[0].items[0].value.data.items[0].plays, 9);
  await yt.close();
});

function fakeWorker(answers) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {};
  child.stdin.on('data', line => { const {action} = JSON.parse(String(line)); if (action !== 'close') child.stdout.write(JSON.stringify(answers[action]) + '\n'); else child.emit('close'); });
  return child;
}

test('a logged-out web profile is a platform login fault, not a read', async () => {
  const adapter = new MediaWebAdapter({env: {}, platform: 'bili', spawnProcess: () => fakeWorker({cookies: {ok: true, result: {authenticated: false, cookies: []}}}),
    reader: {setCookies() { throw new Error('must not read'); }, execute() {}}});
  await assert.rejects(adapter.execute({guard() {}, input: fn => fn()}), err => err.code === 'LOGIN_REQUIRED' && err.scope === 'platform');
  await adapter.close();
});

test('web devices replace the anonymous headless readers', () => {
  const rows = new Map();
  const store = {register: d => rows.set(d.id, d)};
  const env = {CRAWLER_BILI_WEB_ENABLED: 'true', CRAWLER_YOUTUBE_WEB_ENABLED: 'true', CRAWLER_HEADLESS_ENABLED: 'true'};
  const adapters = registerWebAdapters(store, {env});
  registerHeadlessAdapters(store, {env, adapters});
  assert.equal(rows.get('web:bili:default').kind, 'web');
  assert.ok(rows.get('web:youtube:default').capabilities.some(c => c.operation === 'post.comments'));
  assert.deepEqual(rows.get('headless:bili').capabilities, []);
  assert.ok(!adapters.has('headless:bili'));
  assert.ok(adapters.get('web:bili:default') instanceof MediaWebAdapter);
});

test('YouTube writes the picked subtitle tracks (no --print, which would only simulate)', async () => {
  const fs = require('node:fs'), path = require('node:path');
  const calls = [];
  const execFileImpl = (bin, args, opts, cb) => {
    calls.push(args);
    if (args.includes('--load-info-json')) {
      const out = args[args.indexOf('-o') + 1];
      fs.writeFileSync(`${out}.en.json3`, JSON.stringify({events: [{tStartMs: 0, dDurationMs: 900, segs: [{utf8: 'hello'}]}]}));
      return cb(null, '', '');
    }
    cb(null, JSON.stringify({id: 'v1', view_count: 5, language: 'en', subtitles: {en: []}, automatic_captions: {}}), '');
  };
  const yt = new YouTubeAdapter({env: {}, execFileImpl});
  yt.setCookies([{name: 'LOGIN_INFO', value: 'x', domain: '.youtube.com'}]);
  const data = await yt.fetchVideoWithSubtitles('v1');
  assert.ok(!calls[1].includes('--print'));
  assert.deepEqual(data.subtitles, [{language: 'en', auto: false, segments: [{start: 0, end: 0.9, text: 'hello'}], text: 'hello'}]);
  await yt.close();
});

test('a Bilibili profile list row carries plays and danmaku, not detail-page counts', () => {
  const {normalizeSpaceItem} = require('../adapters/bili/adapter');
  const v = normalizeSpaceItem({bvid: 'BV1xx411c7mD', aid: 9, play: 1000, video_review: 30, comment: 7, created: 1700000000});
  assert.deepEqual(v.metrics, {plays: 1000, danmaku: 30});
  assert.equal(v.comments, undefined);
});

test('Bilibili normalizeSearchItem splits v.tag and post.metrics/post.detail attach best-effort /x/tag/archive/tags', async () => {
  const s = normalizeSearchItem({
    bvid: 'BV1tagtest01', aid: 42, title: '上海探店', tag: '上海美食,<em class="keyword">探店</em>,上海美食，日料',
    pic: '//i0.hdslb.com/a.jpg', play: 100, danmaku: 5, duration: '2:10', mid: 7, author: 'up',
  });
  assert.deepEqual(s.tags, ['上海美食', '探店', '日料']);
  assert.deepEqual(normalizeSearchItem({bvid: 'BV1empty0001', aid: 43, title: '无标签'}).tags, []);

  // post.metrics fetches /x/tag/archive/tags and deduplicates tag_name
  const okFetch = async url => {
    if (url.includes('/x/web-interface/view?')) return jsonRes({code: 0, data: {bvid: 'BV1xx411c7mD', aid: 9, cid: 11, stat: {view: 200, like: 10, coin: 4, favorite: 5, reply: 2, share: 1, danmaku: 3}}});
    if (url.includes('/x/tag/archive/tags?bvid=BV1xx411c7mD')) {
      return jsonRes({code: 0, data: [{tag_id: 1, tag_name: '上海探店'}, {tag_id: 2, tag_name: ' 美食 '}, {tag_id: 3, tag_name: '上海探店'}, {tag_id: 4, tag_name: ''}]});
    }
    throw new Error('unexpected ' + url);
  };
  const biliOk = new BiliAdapter({fetchImpl: okFetch});
  const okCommits = [];
  await biliOk.execute({guard() {}, input: fn => fn(), commit: c => okCommits.push(c), waitForDecision: async () => 'continue', signal: new AbortController().signal,
    claim: {device_id: 'web:bili:default', target: {post_id: 'BV1xx411c7mD'}, payload: {operation: 'post.metrics', params: {}, limits: {}, cache: {mode: 'refresh'}}}, resume: {binding: 'b', seen_ids: []}});
  assert.deepEqual(okCommits[0].items[0].value.data.tags, ['上海探店', '美食']);

  // Best-effort: failure on /x/tag/archive/tags never fails post.metrics
  const failTagFetch = async url => {
    if (url.includes('/x/web-interface/view?')) return jsonRes({code: 0, data: {bvid: 'BV1xx411c7mD', aid: 9, cid: 11, stat: {view: 200, like: 10, coin: 4, favorite: 5, reply: 2, share: 1, danmaku: 3}}});
    if (url.includes('/x/tag/archive/tags?')) return {ok: false, status: 412, json: async () => ({code: -412}), headers: {get: () => null}};
    throw new Error('unexpected ' + url);
  };
  const biliFailTag = new BiliAdapter({fetchImpl: failTagFetch});
  const failTagCommits = [];
  await biliFailTag.execute({guard() {}, input: fn => fn(), commit: c => failTagCommits.push(c), waitForDecision: async () => 'continue', signal: new AbortController().signal,
    claim: {device_id: 'web:bili:default', target: {post_id: 'BV1xx411c7mD'}, payload: {operation: 'post.metrics', params: {}, limits: {}, cache: {mode: 'refresh'}}}, resume: {binding: 'b', seen_ids: []}});
  assert.equal(failTagCommits[0].items[0].value.data.likes, 10);
  assert.deepEqual(failTagCommits[0].items[0].value.data.tags, []);
});
