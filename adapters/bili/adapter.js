'use strict';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VERSION = 'bili-headless-v1';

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
    url: mid ? `https://space.bilibili.com/${mid}` : null,
    raw,
  };
}

function normalizeSpaceItem(v) {
  const bvid = typeof v?.bvid === 'string' ? v.bvid : null;
  const plays = numOrNull(v?.play);
  const comments = numOrNull(v?.comment);
  return {
    platform: 'bili',
    platform_post_id: bvid || (v?.aid != null ? `av${v.aid}` : null),
    bvid,
    aid: v?.aid != null ? String(v.aid) : null,
    title: typeof v?.title === 'string' ? v.title : null,
    description: typeof v?.description === 'string' ? v.description : null,
    cover_url: typeof v?.pic === 'string' ? v.pic : null,
    published_at: isoFromSec(v?.created),
    plays,
    comments,
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : null,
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
    if (this.env.BILI_COOKIE) h.cookie = this.env.BILI_COOKIE;
    return h;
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
        const url = `https://api.bilibili.com/x/space/arc/search?mid=${encodeURIComponent(mid)}&pn=${page}&ps=${ps}&order=pubdate`;
        const json = await ctx.input(() => this.fetchJson(url, ctx.signal));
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

    throw fail('UNSUPPORTED_OPERATION', 'item');
  }

  async close() {}
}

module.exports = {BiliAdapter, parseBiliVideoId, parseBiliMid, normalizeVideo, normalizeProfile, normalizeSpaceItem};
