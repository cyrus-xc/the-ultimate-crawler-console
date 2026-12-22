'use strict';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VERSION = 'bili-headless-v1';
const crypto = require('node:crypto');
// WBI request signing (the web player's own scheme): key from /nav, md5 over the sorted query.
const MIXIN = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
function wbiQuery(params, mixinKey, nowSec) {
  const all = {...params, wts: nowSec};
  const query = Object.keys(all).sort().map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`).join('&');
  return `${query}&w_rid=${crypto.createHash('md5').update(query + mixinKey).digest('hex')}`;
}
const stripTags = v => typeof v === 'string' ? v.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null;
const textOrNull = v => typeof v === 'string' && v.trim() ? v.trim() : null;
const https = v => typeof v === 'string' ? (v.startsWith('//') ? `https:${v}` : v.replace(/^http:/, 'https:')) : null;

function fail(code, scope = 'device') {
  return Object.assign(new Error(code), {code, scope});
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function isoFromSec(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

function parseBiliVideoId(postId, observedUrl) {
  const candidates = [postId, observedUrl].filter(x => typeof x === 'string' && x.trim());
  for (const raw of candidates) {
    const bv = raw.match(/\b(BV[0-9A-Za-z]{10})\b/);
    if (bv) return {bvid: bv[1], aid: null};
    const av = raw.match(/\bav(\d+)\b/i);
    if (av) return {bvid: null, aid: av[1]};
  }
  if (typeof postId === 'string' && /^\d+$/.test(postId.trim())) {
    return {bvid: null, aid: postId.trim()};
  }
  return null;
}

function parseBiliMid(userId, observedUrl) {
  const candidates = [userId, observedUrl].filter(x => typeof x === 'string' && x.trim());
  for (const raw of candidates) {
    const m = raw.match(/space\.bilibili\.com\/(\d+)/i);
    if (m) return m[1];
    if (/^\d+$/.test(raw.trim())) return raw.trim();
  }
  return null;
}

function mapBiliApiError(code) {
  if (code === -412 || code === -509 || code === -799) return fail('RATE_LIMITED', 'platform');
  if (code === -101 || code === -352 || code === -111) return fail('AUTH_REQUIRED', 'platform');
  if (code === -404 || code === 62002 || code === 62004 || code === 62012 || code === 62003) {
    return fail('VIDEO_PRIVATE_OR_DELETED', 'item');
  }
  if (code === -400 || code === -403) return fail('NOT_FOUND', 'item');
  return fail('UPSTREAM_ERROR', 'device');
}

function mapHttpError(status) {
  if (status === 404) return fail('NOT_FOUND', 'item');
  if (status === 401 || status === 403) return fail('AUTH_REQUIRED', 'platform');
  if (status === 412 || status === 429) return fail('RATE_LIMITED', 'platform');
  return fail('UPSTREAM_ERROR', 'device');
}

// `raw` is externalized to raw_ref before a consumer reads the result, so any field a
// consumer needs must sit at the top level here (same for normalizeProfile).
function normalizeVideo(data, raw) {
  const stat = data?.stat || {};
  const bvid = data?.bvid || null;
  const plays = numOrNull(stat.view);
  const likes = numOrNull(stat.like);
  const coins = numOrNull(stat.coin);
  const collects = numOrNull(stat.favorite);
  const comments = numOrNull(stat.reply);
  const shares = numOrNull(stat.share);
  const danmaku = numOrNull(stat.danmaku);
  const published_at = isoFromSec(data?.pubdate ?? data?.ctime);
  return {
    platform: 'bili',
    platform_post_id: bvid || (data?.aid != null ? `av${data.aid}` : null),
    bvid,
    aid: data?.aid != null ? String(data.aid) : null,
    title: typeof data?.title === 'string' ? data.title : null,
    description: typeof data?.desc === 'string' ? data.desc : null,
    dynamic: textOrNull(data?.dynamic),
    tname: textOrNull(data?.tname),
    tname_v2: textOrNull(data?.tname_v2),
    pub_location: textOrNull(data?.pub_location),
    cover_url: typeof data?.pic === 'string' ? data.pic : null,
    published_at,
    duration_seconds: numOrNull(data?.duration),
    author: {
      user_id: data?.owner?.mid != null ? String(data.owner.mid) : null,
      nickname: typeof data?.owner?.name === 'string' ? data.owner.name : null,
      avatar_url: typeof data?.owner?.face === 'string' ? data.owner.face : null,
    },
    metrics: {plays, likes, coins, collects, comments, shares, danmaku},
    plays,
    likes,
    coins,
    collects,
    comments,
    shares,
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : null,
    raw,
  };
}

function normalizeProfile(data, raw) {
  const card = data?.card || {};
  const mid = card.mid != null ? String(card.mid) : null;
  return {
    platform: 'bili',
    user_id: mid,
    nickname: typeof card.name === 'string' ? card.name : null,
    bio: typeof card.sign === 'string' ? card.sign : null,
    avatar_url: typeof card.face === 'string' ? card.face : null,
    followers: numOrNull(data?.follower ?? card.fans),
    following: numOrNull(card.attention),
    post_count: numOrNull(data?.archive_count),
    likes_total: numOrNull(data?.like_num),
    official_role: numOrNull(card.Official?.role),
    official_title: textOrNull(card.Official?.title),
    url: mid ? `https://space.bilibili.com/${mid}` : null,
    raw,
  };
}

// Bilibili's search and profile lists show plays and danmaku only; likes, coins,
// favorites and comments are detail-page data (post.detail / post.metrics).
function normalizeSpaceItem(v) {
  const bvid = typeof v?.bvid === 'string' ? v.bvid : null;
  const plays = numOrNull(v?.play);
  const danmaku = numOrNull(v?.video_review);
  return {
    platform: 'bili',
    platform_post_id: bvid || (v?.aid != null ? `av${v.aid}` : null),
    bvid,
    aid: v?.aid != null ? String(v.aid) : null,
    title: typeof v?.title === 'string' ? v.title : null,
    description: typeof v?.description === 'string' ? v.description : null,
    cover_url: typeof v?.pic === 'string' ? v.pic : null,
    published_at: isoFromSec(v?.created),
    metrics: {plays, danmaku},
    plays,
    danmaku,
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : null,
  };
}

function normalizeSearchItem(v) {
  const bvid = typeof v?.bvid === 'string' ? v.bvid : null;
  const [m, sec] = String(v?.duration || '').split(':').map(Number);
  const tags = typeof v?.tag === 'string'
    ? [...new Set(v.tag.split(/[,，]/).map(s => stripTags(s)?.trim()).filter(Boolean))]
    : [];
  return {
    platform: 'bili',
    platform_post_id: bvid || (v?.aid != null ? `av${v.aid}` : null),
    bvid,
    aid: v?.aid != null ? String(v.aid) : null,
    title: stripTags(v?.title),
    description: typeof v?.description === 'string' ? v.description : null,
    tags,
    cover_url: https(v?.pic),
    published_at: isoFromSec(v?.pubdate),
    duration_seconds: Number.isFinite(m) && Number.isFinite(sec) ? m * 60 + sec : null,
    author: {user_id: v?.mid != null ? String(v.mid) : null, nickname: typeof v?.author === 'string' ? v.author : null},
    metrics: {plays: numOrNull(v?.play), danmaku: numOrNull(v?.danmaku)},
    plays: numOrNull(v?.play),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : null,
  };
}

function normalizeComment(r) {
  return {
    comment_id: r?.rpid_str || (r?.rpid != null ? String(r.rpid) : null),
    text: typeof r?.content?.message === 'string' ? r.content.message : null,
    likes: numOrNull(r?.like),
    reply_count: numOrNull(r?.rcount),
    published_at: isoFromSec(r?.ctime),
    ip_location: typeof r?.reply_control?.location === 'string' ? r.reply_control.location : null,
    author: {user_id: r?.mid != null ? String(r.mid) : null, nickname: typeof r?.member?.uname === 'string' ? r.member.uname : null},
  };
}

class BiliAdapter {
  constructor({env = process.env, fetchImpl = globalThis.fetch} = {}) {
    this.env = {...env};
    this.fetchImpl = fetchImpl;
    this.version = VERSION;
  }

  headers() {
    const h = {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      referer: 'https://www.bilibili.com/',
    };
    if (this.cookieHeader) h.cookie = this.cookieHeader;
    else if (this.env.BILI_COOKIE) h.cookie = this.env.BILI_COOKIE;
    return h;
  }

  // Cookies of the logged-in browser profile (web:bili:default).
  setCookies(cookies) {
    this.cookieHeader = (cookies || []).filter(c => c?.name && c.value != null).map(c => `${c.name}=${c.value}`).join('; ');
  }

  async mixinKey(signal) {
    if (this.wbi && Date.now() - this.wbi.at < 3600e3) return this.wbi.key;
    let body;
    try {
      const res = await this.fetchImpl('https://api.bilibili.com/x/web-interface/nav', {method: 'GET', headers: this.headers(), signal});
      body = await res.json();
    } catch {
      if (signal?.aborted) throw fail('STOP_REQUESTED', 'device');
      throw fail('UPSTREAM_ERROR', 'device');
    }
    const img = body?.data?.wbi_img;  // also present while logged out (code -101)
    if (!img?.img_url || !img?.sub_url) throw fail('UPSTREAM_ERROR', 'device');
    const raw = [img.img_url, img.sub_url].map(u => u.slice(u.lastIndexOf('/') + 1).split('.')[0]).join('');
    this.wbi = {key: MIXIN.map(i => raw[i]).join('').slice(0, 32), at: Date.now()};
    return this.wbi.key;
  }

  async wbiJson(base, params, signal) {
    const key = await this.mixinKey(signal);
    return this.fetchJson(`${base}?${wbiQuery(params, key, Math.floor(Date.now() / 1000))}`, signal);
  }

  // Every subtitle track of the first part: uploaded ones and the AI ones (needs a login).
  async subtitles(video, ctx) {
    const player = await ctx.input(() => this.wbiJson('https://api.bilibili.com/x/player/wbi/v2', {aid: video.aid, cid: video.cid}, ctx.signal));
    const out = [];
    for (const track of (player.data?.subtitle?.subtitles || []).slice(0, 6)) {
      const url = https(track.subtitle_url);
      if (!url) continue;
      let body = null;
      try {
        const res = await ctx.input(() => this.fetchImpl(url, {method: 'GET', headers: {'user-agent': UA, referer: 'https://www.bilibili.com/'}, signal: ctx.signal}));
        if (res.ok) body = await res.json();
      } catch {
        if (ctx.signal?.aborted) throw fail('STOP_REQUESTED', 'device');
      }
      const segments = Array.isArray(body?.body) ? body.body.map(s => ({start: s.from, end: s.to, text: s.content})) : null;
      out.push({language: track.lan || null, label: track.lan_doc || null, auto: String(track.lan || '').startsWith('ai-') || !!track.ai_type,
        segments, text: segments ? segments.map(s => s.text).join('\n') : null});
    }
    return out;
  }

  // Best-effort video tags from /x/tag/archive/tags (never fails post.detail/post.metrics).
  async archiveTags(vid, ctx) {
    const query = vid?.bvid ? `bvid=${encodeURIComponent(vid.bvid)}` : (vid?.aid ? `aid=${encodeURIComponent(vid.aid)}` : null);
    if (!query) return [];
    try {
      const json = await ctx.input(() => this.fetchJson(`https://api.bilibili.com/x/tag/archive/tags?${query}`, ctx.signal));
      if (!Array.isArray(json?.data)) return [];
      return [...new Set(json.data.map(t => (typeof t?.tag_name === 'string' ? t.tag_name.trim() : '')).filter(Boolean))];
    } catch (err) {
      if (ctx.signal?.aborted || err?.code === 'STOP_REQUESTED') throw fail('STOP_REQUESTED', 'device');
      return [];
    }
  }

  async fetchJson(url, signal) {
    let res;
    try {
      res = await this.fetchImpl(url, {method: 'GET', headers: this.headers(), signal});
    } catch (err) {
      if (signal?.aborted) throw fail('STOP_REQUESTED', 'device');
      throw fail('UPSTREAM_ERROR', 'device');
    }
    if (!res.ok) throw mapHttpError(res.status);
    let body;
    try {
      body = await res.json();
    } catch {
      throw fail('UPSTREAM_ERROR', 'device');
    }
    if (!body || typeof body !== 'object') throw fail('UPSTREAM_ERROR', 'device');
    if (body.code !== 0) throw mapBiliApiError(body.code);
    return body;
  }

  async resolveShortLink(url, signal) {
    let current = url;
    for (let hop = 0; hop < 5; hop++) {
      let res;
      try {
        res = await this.fetchImpl(current, {method: 'GET', headers: this.headers(), redirect: 'manual', signal});
      } catch {
        if (signal?.aborted) throw fail('STOP_REQUESTED', 'device');
        throw fail('UPSTREAM_ERROR', 'device');
      }
      const loc = res.headers?.get?.('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        current = new URL(loc, current).toString();
        continue;
      }
      if (res.status === 404) throw fail('NOT_FOUND', 'item');
      if (res.status === 412 || res.status === 429) throw fail('RATE_LIMITED', 'platform');
      if (res.status >= 500) throw fail('UPSTREAM_ERROR', 'device');
      return current;
    }
    return current;
  }

  async execute(ctx) {
    ctx.guard();
    if (ctx.claim.payload.cache.mode === 'only') throw fail('CACHE_MISS', 'item');
    const {operation, params = {}, limits = {}} = ctx.claim.payload;
    const target = ctx.claim.target || {};
    const cp = (seen = [], cursor = null) => ({
      binding: ctx.resume.binding,
      device_id: ctx.claim.device_id,
      adapter_version: this.version,
      cursor,
      seen_ids: [...seen],
    });

    if (operation === 'link.resolve') {
      const resolvedUrl = await ctx.input(() => this.resolveShortLink(target.url, ctx.signal));
      const vid = parseBiliVideoId(null, resolvedUrl);
      const mid = parseBiliMid(null, resolvedUrl);
      const data = {
        platform: 'bili',
        resolved_url: resolvedUrl,
        post_id: vid?.bvid || (vid?.aid ? `av${vid.aid}` : null),
        user_id: mid,
        raw: {input_url: target.url, resolved_url: resolvedUrl},
      };
      ctx.commit({items: [{key: 'result', value: {phase: 'result', data, observed_at: new Date().toISOString()}}], checkpoint: cp()});
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'post.detail' || operation === 'post.metrics') {
      let vid = parseBiliVideoId(target.post_id, target.observed_url);
      if (!vid && target.observed_url && /b23\.tv/i.test(target.observed_url)) {
        const resolved = await ctx.input(() => this.resolveShortLink(target.observed_url, ctx.signal));
        vid = parseBiliVideoId(null, resolved);
      }
      if (!vid) throw fail('NOT_FOUND', 'item');
      const query = vid.bvid ? `bvid=${encodeURIComponent(vid.bvid)}` : `aid=${encodeURIComponent(vid.aid)}`;
      const json = await ctx.input(() => this.fetchJson(`https://api.bilibili.com/x/web-interface/view?${query}`, ctx.signal));
      if (!json.data) throw fail('VIDEO_PRIVATE_OR_DELETED', 'item');
      const data = normalizeVideo(json.data, json);
      data.tags = await this.archiveTags({bvid: json.data.bvid || vid.bvid, aid: json.data.aid || vid.aid}, ctx);
      if (operation === 'post.detail' && this.cookieHeader && json.data.cid) data.subtitles = await this.subtitles(json.data, ctx);
      ctx.commit({
        items: [{key: `post:${data.platform_post_id || target.post_id}`, value: {phase: 'result', data, observed_at: new Date().toISOString()}}],
        checkpoint: cp([data.platform_post_id || target.post_id]),
      });
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'profile.get') {
      const mid = parseBiliMid(target.user_id, target.observed_url);
      if (!mid) throw fail('NOT_FOUND', 'item');
      const json = await ctx.input(() => this.fetchJson(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(mid)}`, ctx.signal));
      if (!json.data?.card) throw fail('NOT_FOUND', 'item');
      const data = normalizeProfile(json.data, json);
      ctx.commit({
        items: [{key: `profile:${mid}`, value: {phase: 'result', data, observed_at: new Date().toISOString()}}],
        checkpoint: cp([mid]),
      });
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'profile.posts') {
      const mid = parseBiliMid(target.user_id, target.observed_url);
      if (!mid) throw fail('NOT_FOUND', 'item');
      const maxItems = params.max_items || 30;
      const maxPages = Math.min(limits.max_pages || 10, 20);
      const afterMs = params.published_after ? Date.parse(params.published_after) : null;
      const beforeMs = params.published_before ? Date.parse(params.published_before) : null;
      const seen = new Set(ctx.resume.seen_ids || []);
      let page = Number(ctx.resume.cursor) || 1;
      let collected = seen.size;
      const ps = Math.min(30, maxItems);

      for (let step = 0; step < maxPages && collected < maxItems; step++, page++) {
        ctx.guard();
        const json = await ctx.input(() => this.wbiJson('https://api.bilibili.com/x/space/wbi/arc/search', {mid, pn: page, ps, order: 'pubdate',
          platform: 'web', web_location: 1550101, dm_img_list: '[]', dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
          dm_cover_img_str: 'QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwICgweDAwMDAzRTlCKSBEaXJlY3QzRDExIHZzXzVfMCBwc181XzApR29vZ2xlIEluYy4gKEludGVsKQ',
          dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}'}, ctx.signal));
        const vlist = json.data?.list?.vlist;
        if (!Array.isArray(vlist)) throw fail('UPSTREAM_ERROR', 'device');
        const filtered = [];
        let reachedOlder = false;
        for (const item of vlist) {
          const norm = normalizeSpaceItem(item);
          const pubMs = norm.published_at ? Date.parse(norm.published_at) : null;
          if (beforeMs !== null && pubMs !== null && pubMs > beforeMs) continue;
          if (afterMs !== null && pubMs !== null && pubMs < afterMs) {
            reachedOlder = true;
            continue;
          }
          if (norm.platform_post_id && !seen.has(norm.platform_post_id)) {
            seen.add(norm.platform_post_id);
            filtered.push(norm);
            collected++;
            if (collected >= maxItems) break;
          }
        }
        const totalCount = numOrNull(json.data?.page?.count);
        const endObserved = vlist.length < ps || reachedOlder || (totalCount !== null && page * ps >= totalCount);
        ctx.commit({
          items: [{
            key: `page:${page}`,
            value: {
              phase: 'page',
              data: {platform: 'bili', user_id: mid, page, items: filtered, total_count: totalCount, end_observed: endObserved, raw: json},
              observed_at: new Date().toISOString(),
            },
          }],
          checkpoint: cp(seen, page + 1),
        });
        const decision = await ctx.waitForDecision();
        const action = typeof decision === 'object' ? decision.action : decision;
        if (action === 'stop' || endObserved) break;
      }
      return;
    }

    const decided = async () => { const d = await ctx.waitForDecision(); return typeof d === 'object' ? d.action : d; };
    if (operation === 'search.posts') {
      const keyword = String(target.keyword || '').trim();
      if (!keyword) throw fail('NOT_FOUND', 'item');
      const order = {'综合': 'totalrank', '最新': 'pubdate', '最多播放': 'click', '最多收藏': 'stow', '最多弹幕': 'dm'}[params.sort] || 'totalrank';
      const maxItems = params.max_items || 20, maxPages = Math.min(limits.max_pages || 5, 50);
      const seen = new Set(ctx.resume.seen_ids || []);
      for (let page = Number(ctx.resume.cursor) || 1, step = 0; step < maxPages && seen.size < maxItems; step++, page++) {
        ctx.guard();
        const json = await ctx.input(() => this.wbiJson('https://api.bilibili.com/x/web-interface/wbi/search/type', {search_type: 'video', keyword, page, order}, ctx.signal));
        const rows = Array.isArray(json.data?.result) ? json.data.result : [];
        const items = [];
        for (const it of rows.map(normalizeSearchItem)) if (it.platform_post_id && !seen.has(it.platform_post_id) && seen.size < maxItems) { seen.add(it.platform_post_id); items.push(it); }
        const end = !rows.length || page >= (Number(json.data?.numPages) || page);
        ctx.commit({items: [{key: `page:${page}`, value: {phase: 'page', data: {platform: 'bili', keyword, sort: params.sort || '综合', page, items, end_observed: end, raw: json}, observed_at: new Date().toISOString()}}],
          checkpoint: cp(seen, page + 1)});
        if (await decided() === 'stop' || end) break;
      }
      return;
    }

    if (operation === 'post.comments') {
      const vid = parseBiliVideoId(target.post_id, target.observed_url);
      if (!vid) throw fail('NOT_FOUND', 'item');
      let aid = vid.aid;
      if (!aid) aid = (await ctx.input(() => this.fetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(vid.bvid)}`, ctx.signal))).data?.aid;
      if (!aid) throw fail('VIDEO_PRIVATE_OR_DELETED', 'item');
      const maxItems = params.max_items || 50, maxPages = Math.min(limits.max_pages || 10, 100);
      const seen = new Set(ctx.resume.seen_ids || []);
      let offset = ctx.resume.cursor || '';
      for (let step = 0; step < maxPages && seen.size < maxItems; step++) {
        ctx.guard();
        const json = await ctx.input(() => this.wbiJson('https://api.bilibili.com/x/v2/reply/wbi/main', {oid: aid, type: 1, mode: 3, pagination_str: JSON.stringify({offset}), plat: 1, web_location: 1315875}, ctx.signal));
        const rows = [...(offset ? [] : json.data?.top_replies || []), ...(json.data?.replies || [])];
        const items = [];
        for (const row of rows) {
          const c = normalizeComment(row);
          if (!c.comment_id || seen.has(c.comment_id) || seen.size >= maxItems) continue;
          seen.add(c.comment_id); items.push(c);
          if (params.include_replies) for (const sub of (row.replies || []).map(normalizeComment)) if (sub.comment_id && !seen.has(sub.comment_id)) { seen.add(sub.comment_id); items.push({...sub, parent_id: c.comment_id}); }
        }
        const next = json.data?.cursor?.pagination_reply?.next_offset || null, end = !!json.data?.cursor?.is_end || !next;
        ctx.commit({items: [{key: `page:${offset || 'first'}`, value: {phase: 'page', data: {platform: 'bili', post_id: vid.bvid || `av${aid}`, items, total_count: numOrNull(json.data?.cursor?.all_count), end_observed: end, raw: json}, observed_at: new Date().toISOString()}}],
          checkpoint: cp(seen, next)});
        if (await decided() === 'stop' || end) break;
        offset = next;
      }
      return;
    }

    throw fail('UNSUPPORTED_OPERATION', 'item');
  }

  async close() {}
}

module.exports = {BiliAdapter, parseBiliVideoId, parseBiliMid, normalizeVideo, normalizeProfile, normalizeSpaceItem, normalizeSearchItem, normalizeComment, wbiQuery};
