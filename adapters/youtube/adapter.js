'use strict';

const {execFile} = require('node:child_process');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VERSION = 'youtube-headless-v1';

function fail(code, scope = 'device') {
  return Object.assign(new Error(code), {code, scope});
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
  const cleaned = String(v).replace(/,/g, '').trim();
  if (/^\d+$/.test(cleaned)) return Number(cleaned);
  return null;
}

function parseCompactCount(text) {
  if (typeof text !== 'string') return numOrNull(text);
  const direct = numOrNull(text);
  if (direct !== null) return direct;
  const m = text.match(/([\d,.]+)\s*([KMBkmb万亿])?/);
  if (!m) return null;
  const base = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(base) || base < 0) return null;
  const unit = (m[2] || '').toUpperCase();
  const mult = unit === 'K' ? 1e3 : unit === 'M' ? 1e6 : unit === 'B' ? 1e9 : m[2] === '万' ? 1e4 : m[2] === '亿' ? 1e8 : 1;
  return Math.round(base * mult);
}

function isoFromYtDlp(info) {
  if (Number.isFinite(info?.timestamp) && info.timestamp > 0) {
    return new Date(info.timestamp * 1000).toISOString();
  }
  if (typeof info?.upload_date === 'string' && /^\d{8}$/.test(info.upload_date)) {
    const d = info.upload_date;
    return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00.000Z`;
  }
  return null;
}

function parseYouTubeVideoId(postId, observedUrl) {
  const candidates = [postId, observedUrl].filter(x => typeof x === 'string' && x.trim());
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
    const patterns = [
      /[?&]v=([A-Za-z0-9_-]{11})/,
      /youtu\.be\/([A-Za-z0-9_-]{11})/,
      /youtube\.com\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/,
    ];
    for (const re of patterns) {
      const m = trimmed.match(re);
      if (m) return m[1];
    }
  }
  return null;
}

function parseYouTubeChannel(userId, observedUrl) {
  const candidates = [userId, observedUrl].filter(x => typeof x === 'string' && x.trim());
  for (const raw of candidates) {
    const trimmed = raw.trim();
    const ch = trimmed.match(/youtube\.com\/channel\/(UC[A-Za-z0-9_-]{20,})/i);
    if (ch) return {channel_id: ch[1], handle: null, url: `https://www.youtube.com/channel/${ch[1]}`};
    const at = trimmed.match(/youtube\.com\/(@[A-Za-z0-9._-]+)/i);
    if (at) return {channel_id: null, handle: at[1], url: `https://www.youtube.com/${at[1]}`};
    if (/^UC[A-Za-z0-9_-]{20,}$/.test(trimmed)) {
      return {channel_id: trimmed, handle: null, url: `https://www.youtube.com/channel/${trimmed}`};
    }
    if (/^@[A-Za-z0-9._-]+$/.test(trimmed)) {
      return {channel_id: null, handle: trimmed, url: `https://www.youtube.com/${trimmed}`};
    }
  }
  return null;
}

function extractAssignedJson(html, varName) {
  const idx = html.indexOf(varName);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx);
  if (start < 0) return null;
  let depth = 0, inStr = false, escape = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function decodeXml(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseAtomFeed(xml) {
  const channelId = xml.match(/<yt:channelId>([^<]+)<\/yt:channelId>/)?.[1]?.trim() || null;
  const channelName = decodeXml(xml.match(/<author>\s*<name>([^<]+)<\/name>/)?.[1] || '');
  const entries = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const videoId = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1]?.trim() || null;
    const title = decodeXml(block.match(/<title>([^<]*)<\/title>/)?.[1] || '');
    const published = block.match(/<published>([^<]+)<\/published>/)?.[1]?.trim() || null;
    const cover = block.match(/<media:thumbnail[^>]+url="([^"]+)"/)?.[1] || null;
    const viewsRaw = block.match(/<media:statistics[^>]+views="(\d+)"/)?.[1] || null;
    const likesRaw = block.match(/<media:starRating[^>]+count="(\d+)"/)?.[1] || null;
    if (!videoId) continue;
    entries.push({
      platform: 'youtube',
      platform_post_id: videoId,
      title: title || null,
      cover_url: cover,
      published_at: published,
      plays: numOrNull(viewsRaw),
      likes: numOrNull(likesRaw),
      url: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
  return {channel_id: channelId, nickname: channelName || null, items: entries};
}

const fsx = require('node:fs'), pathx = require('node:path'), osx = require('node:os');
const isoFromEpoch = sec => Number.isFinite(sec) ? new Date(sec * 1000).toISOString() : null;
function normalizeComment(c) {
  return {
    comment_id: typeof c?.id === 'string' ? c.id : null,
    parent_id: c?.parent && c.parent !== 'root' ? c.parent : null,
    text: typeof c?.text === 'string' ? c.text : null,
    likes: numOrNull(c?.like_count),
    published_at: isoFromEpoch(c?.timestamp),
    pinned: !!c?.is_pinned,
    author: {user_id: typeof c?.author_id === 'string' ? c.author_id : null, nickname: typeof c?.author === 'string' ? c.author : null},
  };
}
function normalizeSearchEntry(e) {
  const id = typeof e?.id === 'string' ? e.id : null;
  return {
    platform: 'youtube',
    platform_post_id: id,
    title: typeof e?.title === 'string' ? e.title : null,
    description: typeof e?.description === 'string' ? e.description : null,
    duration_seconds: numOrNull(e?.duration),
    published_at: isoFromEpoch(e?.timestamp),
    author: {user_id: typeof e?.channel_id === 'string' ? e.channel_id : null, nickname: typeof (e?.channel || e?.uploader) === 'string' ? (e.channel || e.uploader) : null},
    metrics: {plays: numOrNull(e?.view_count)},
    plays: numOrNull(e?.view_count),
    url: id ? `https://www.youtube.com/watch?v=${id}` : null,
  };
}
// Uploaded tracks first (original language, Chinese, English), then the original-language auto track.
function pickSubtitleTracks(info) {
  const manual = Object.keys(info?.subtitles || {}).filter(k => k !== 'live_chat');
  const rank = k => (info?.language && k.startsWith(info.language) ? 0 : /^zh/.test(k) ? 1 : /^en/.test(k) ? 2 : 3);
  const picked = manual.sort((a, b) => rank(a) - rank(b)).slice(0, 4).map(language => ({language, auto: false}));
  const auto = Object.keys(info?.automatic_captions || {});
  const orig = auto.find(k => k.endsWith('-orig')) || (info?.language && auto.includes(info.language) ? info.language : null);
  if (orig && !picked.some(t => t.language === orig.replace(/-orig$/, ''))) picked.push({language: orig, auto: true});
  return picked;
}
function json3Segments(body) {
  return (body?.events || []).filter(e => Array.isArray(e.segs)).map(e => ({
    start: (e.tStartMs || 0) / 1000, end: ((e.tStartMs || 0) + (e.dDurationMs || 0)) / 1000, text: e.segs.map(s => s.utf8 || '').join('').trim(),
  })).filter(s => s.text);
}

function mapYtDlpError(stderr = '', code = null) {
  const msg = String(stderr || '');
  if (/private video|video unavailable|has been removed|account associated with this video has been terminated|members-only/i.test(msg)) {
    return fail('VIDEO_PRIVATE_OR_DELETED', 'item');
  }
  if (/not found|404|incomplete youtube id/i.test(msg)) return fail('NOT_FOUND', 'item');
  if (/429|too many requests|rate limit/i.test(msg)) return fail('RATE_LIMITED', 'platform');
  if (/sign in to confirm|login required|cookies/i.test(msg)) return fail('AUTH_REQUIRED', 'platform');
  if (code === 'ENOENT') return fail('YTDLP_UNAVAILABLE', 'device');
  return fail('UPSTREAM_ERROR', 'device');
}

function mapHttpError(status) {
  if (status === 404) return fail('NOT_FOUND', 'item');
  if (status === 401 || status === 403) return fail('AUTH_REQUIRED', 'platform');
  if (status === 429) return fail('RATE_LIMITED', 'platform');
  return fail('UPSTREAM_ERROR', 'device');
}

function normalizeFromYtDlp(info) {
  const id = typeof info?.id === 'string' ? info.id : null;
  const plays = numOrNull(info?.view_count);
  const likes = numOrNull(info?.like_count);
  const comments = numOrNull(info?.comment_count);
  return {
    platform: 'youtube',
    platform_post_id: id,
    title: typeof info?.title === 'string' ? info.title : null,
    description: typeof info?.description === 'string' ? info.description : null,
    cover_url: typeof info?.thumbnail === 'string' ? info.thumbnail : null,
    published_at: isoFromYtDlp(info),
    duration_seconds: numOrNull(info?.duration),
    author: {
      user_id: typeof info?.channel_id === 'string' ? info.channel_id : null,
      handle: typeof info?.uploader_id === 'string' && info.uploader_id.startsWith('@') ? info.uploader_id : null,
      nickname: typeof (info?.channel || info?.uploader) === 'string' ? (info.channel || info.uploader) : null,
      followers: numOrNull(info?.channel_follower_count),
    },
    metrics: {plays, likes, comments},
    plays,
    likes,
    comments,
    url: id ? `https://www.youtube.com/watch?v=${id}` : (info?.webpage_url || null),
    source: 'yt-dlp',
    raw: info,
  };
}

function normalizeFromWatchPage(videoId, player, initialData, oembed) {
  const status = player?.playabilityStatus?.status;
  if (status === 'LOGIN_REQUIRED') throw fail('AUTH_REQUIRED', 'platform');
  if (status === 'ERROR' || status === 'UNPLAYABLE') {
    const reason = String(player?.playabilityStatus?.reason || '');
    if (/private|unavailable|removed|terminated/i.test(reason)) throw fail('VIDEO_PRIVATE_OR_DELETED', 'item');
    throw fail('NOT_FOUND', 'item');
  }
  const vd = player?.videoDetails || {};
  const mf = player?.microformat?.playerMicroformatRenderer || {};
  const thumbs = vd.thumbnail?.thumbnails || mf.thumbnail?.thumbnails || [];
  const cover = thumbs.length ? thumbs[thumbs.length - 1]?.url : (oembed?.thumbnail_url || null);

  let likes = null;
  let comments = null;
  const rawStr = initialData ? JSON.stringify(initialData) : '';
  const likeMatch = rawStr.match(/"likeCount":(\d+)/) || rawStr.match(/"accessibilityText":"([\d,]+)\s+likes?"/i);
  if (likeMatch) likes = numOrNull(likeMatch[1]);
  const commentMatch = rawStr.match(/"commentCount":\{"simpleText":"([^"]+)"\}/);
  if (commentMatch) comments = parseCompactCount(commentMatch[1]);

  const plays = numOrNull(vd.viewCount ?? mf.viewCount);
  const pubRaw = mf.publishDate || mf.uploadDate || null;
  const published_at = pubRaw && Number.isFinite(Date.parse(pubRaw)) ? new Date(Date.parse(pubRaw)).toISOString() : null;
  return {
    platform: 'youtube',
    platform_post_id: vd.videoId || videoId,
    title: vd.title || oembed?.title || null,
    description: vd.shortDescription ?? null,
    cover_url: cover,
    published_at,
    duration_seconds: numOrNull(vd.lengthSeconds),
    author: {
      user_id: vd.channelId || mf.externalChannelId || null,
      nickname: vd.author || mf.ownerChannelName || oembed?.author_name || null,
    },
    metrics: {plays, likes, comments},
    plays,
    likes,
    comments,
    url: `https://www.youtube.com/watch?v=${vd.videoId || videoId}`,
    source: player ? 'watch_page' : 'oembed',
    raw: {player: player || null, oembed: oembed || null},
  };
}

class YouTubeAdapter {
  constructor({env = process.env, fetchImpl = globalThis.fetch, execFileImpl = execFile, ytDlpBin = null} = {}) {
    this.env = {...env};
    this.fetchImpl = fetchImpl;
    this.execFileImpl = execFileImpl;
    this.ytDlpBin = ytDlpBin || env.YTDLP_BIN || 'yt-dlp';
    this.version = VERSION;
  }

  // Cookies of the logged-in browser profile (web:youtube:default), as a private Netscape file.
  setCookies(cookies) {
    this.cookieDir ??= fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'crawler-youtube-'));
    const file = pathx.join(this.cookieDir, 'cookies.txt');
    const lines = (cookies || []).filter(c => c?.name && c.domain).map(c => [c.domain, c.domain.startsWith('.') ? 'TRUE' : 'FALSE', c.path || '/',
      c.secure ? 'TRUE' : 'FALSE', Math.max(0, Math.floor(c.expires > 0 ? c.expires : 0)), c.name, c.value].join('\t'));
    fsx.writeFileSync(file, ['# Netscape HTTP Cookie File', ...lines].join('\n') + '\n', {mode: 0o600});
    this.cookieFile = file;
  }

  ytDlpBase() {
    const runtimes = this.env.YTDLP_JS_RUNTIMES ?? (this.cookieFile ? 'node' : '');
    return [...(this.cookieFile ? ['--cookies', this.cookieFile] : []), ...(runtimes ? ['--js-runtimes', runtimes] : []), '--ignore-no-formats-error'];
  }

  runYtDlp(args, signal, timeout = 45000) {
    return new Promise((resolve, reject) => {
      this.execFileImpl(
        this.ytDlpBin,
        [...this.ytDlpBase(), ...args],
        {timeout, maxBuffer: 16 * 1024 * 1024, signal},
        (err, stdout, stderr) => {
          if (err) {
            if (signal?.aborted) return reject(fail('STOP_REQUESTED', 'device'));
            return reject(mapYtDlpError(stderr || err.message, err.code));
          }
          try {
            resolve(JSON.parse(String(stdout || '').trim()));
          } catch {
            reject(fail('UPSTREAM_ERROR', 'device'));
          }
        },
      );
    });
  }

  // post.detail: metadata, then the picked subtitle tracks from the same extraction.
  async fetchVideoWithSubtitles(videoId, signal) {
    const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'crawler-yt-subs-'));
    try {
      const info = await this.runYtDlp(['--dump-single-json', '--no-warnings', '--skip-download', `https://www.youtube.com/watch?v=${videoId}`], signal);
      const data = normalizeFromYtDlp(info);
      const tracks = pickSubtitleTracks(info);
      data.subtitles = [];
      if (tracks.length) {
        const infoFile = pathx.join(dir, 'info.json');
        fsx.writeFileSync(infoFile, JSON.stringify(info));
        try {
          await this.runYtDlp(['--load-info-json', infoFile, '--skip-download', '--write-subs', '--write-auto-subs', '--sub-format', 'json3',
            '--sub-langs', tracks.map(t => t.language).join(','), '-o', pathx.join(dir, 'sub')], signal, 90000).catch(err => {
            if (err.code !== 'UPSTREAM_ERROR') throw err;  // nothing is printed (not JSON): success lands here
          });
        } catch (err) {
          if (signal?.aborted) throw err;
        }
        for (const track of tracks) {
          const file = pathx.join(dir, `sub.${track.language}.json3`);
          let segments = null;
          try { segments = json3Segments(JSON.parse(fsx.readFileSync(file, 'utf8'))); } catch { /* track not delivered */ }
          data.subtitles.push({language: track.language.replace(/-orig$/, ''), auto: track.auto, segments, text: segments ? segments.map(s => s.text).join(track.auto ? ' ' : '\n') : null});
        }
      }
      return data;
    } finally {
      fsx.rmSync(dir, {recursive: true, force: true});
    }
  }

  async fetchText(url, signal) {
    let res;
    try {
      res = await this.fetchImpl(url, {method: 'GET', headers: {'user-agent': UA, 'accept-language': 'en-US,en;q=0.9'}, signal});
    } catch {
      if (signal?.aborted) throw fail('STOP_REQUESTED', 'device');
      throw fail('UPSTREAM_ERROR', 'device');
    }
    if (!res.ok) throw mapHttpError(res.status);
    return res.text();
  }

  async fetchOEmbed(videoId, signal) {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    let res;
    try {
      res = await this.fetchImpl(url, {method: 'GET', headers: {'user-agent': UA, accept: 'application/json'}, signal});
    } catch {
      if (signal?.aborted) throw fail('STOP_REQUESTED', 'device');
      throw fail('UPSTREAM_ERROR', 'device');
    }
    if (!res.ok) throw mapHttpError(res.status);
    return res.json();
  }

  async fetchVideoDetail(videoId, signal) {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    try {
      const info = await this.runYtDlp(['--dump-single-json', '--no-warnings', '--skip-download', watchUrl], signal);
      return normalizeFromYtDlp(info);
    } catch (err) {
      if (err.code !== 'YTDLP_UNAVAILABLE') throw err;
    }
    // Fallback when yt-dlp is not installed: watch page ytInitialPlayerResponse + oEmbed
    let html = null;
    let player = null;
    let initialData = null;
    try {
      html = await this.fetchText(`${watchUrl}&hl=en`, signal);
      player = extractAssignedJson(html, 'ytInitialPlayerResponse');
      initialData = extractAssignedJson(html, 'ytInitialData');
    } catch (err) {
      if (err.scope === 'item' || err.scope === 'platform') throw err;
    }
    if (player) {
      return normalizeFromWatchPage(videoId, player, initialData, null);
    }
    const oembed = await this.fetchOEmbed(videoId, signal);
    return normalizeFromWatchPage(videoId, null, null, oembed);
  }

  async fetchProfile(channel, signal) {
    try {
      const info = await this.runYtDlp(['--dump-single-json', '--no-warnings', '--playlist-items', '0', channel.url], signal);
      const channelId = info.channel_id || channel.channel_id || null;
      return {
        platform: 'youtube',
        user_id: channelId,
        handle: info.uploader_id?.startsWith?.('@') ? info.uploader_id : channel.handle,
        nickname: info.channel || info.uploader || info.title || null,
        bio: info.description || null,
        avatar_url: Array.isArray(info.thumbnails) && info.thumbnails.length ? info.thumbnails[info.thumbnails.length - 1]?.url : null,
        followers: numOrNull(info.channel_follower_count),
        url: info.channel_url || channel.url,
        source: 'yt-dlp',
        raw: info,
      };
    } catch (err) {
      if (err.code !== 'YTDLP_UNAVAILABLE') throw err;
    }
    const html = await this.fetchText(`${channel.url}?hl=en`, signal);
    const initial = extractAssignedJson(html, 'ytInitialData');
    if (!initial) throw fail('UPSTREAM_ERROR', 'device');
    const meta = initial?.metadata?.channelMetadataRenderer || {};
    const header = initial?.header?.c4TabbedHeaderRenderer || initial?.header?.pageHeaderRenderer || {};
    const channelId = meta.externalId || channel.channel_id || html.match(/"externalId":"(UC[A-Za-z0-9_-]{20,})"/)?.[1] || null;
    if (!channelId && !meta.title) throw fail('NOT_FOUND', 'item');
    const subText = header?.subscriberCountText?.simpleText ||
      JSON.stringify(header).match(/"content":"([\d.,]+\s*[KMBkmb万亿]?\s*subscribers?)"/i)?.[1] || null;
    const avatars = meta.avatar?.thumbnails || [];
    return {
      platform: 'youtube',
      user_id: channelId,
      handle: channel.handle || (meta.vanityChannelUrl?.match(/\/(@[A-Za-z0-9._-]+)/)?.[1] ?? null),
      nickname: meta.title || null,
      bio: meta.description || null,
      avatar_url: avatars.length ? avatars[avatars.length - 1]?.url : null,
      followers: parseCompactCount(subText),
      url: meta.channelUrl || channel.url,
      source: 'channel_page',
      raw: {metadata: meta},
    };
  }

  async fetchProfilePosts(channel, {maxItems = 30, publishedAfter = null, publishedBefore = null}, signal) {
    try {
      const info = await this.runYtDlp(
        ['--dump-single-json', '--no-warnings', '--flat-playlist', '--playlist-end', String(maxItems), `${channel.url}/videos`],
        signal,
      );
      const entries = Array.isArray(info?.entries) ? info.entries : [];
      const items = entries.map(e => ({
        platform: 'youtube',
        platform_post_id: e.id || null,
        title: e.title || null,
        cover_url: Array.isArray(e.thumbnails) && e.thumbnails.length ? e.thumbnails[e.thumbnails.length - 1]?.url : (e.thumbnail || null),
        published_at: isoFromYtDlp(e),
        plays: numOrNull(e.view_count),
        duration_seconds: numOrNull(e.duration),
        url: e.id ? `https://www.youtube.com/watch?v=${e.id}` : (e.url || null),
      })).filter(it => it.platform_post_id);
      return {channel_id: info.channel_id || channel.channel_id, items, source: 'yt-dlp', raw: info};
    } catch (err) {
      if (err.code !== 'YTDLP_UNAVAILABLE') throw err;
    }
    let channelId = channel.channel_id;
    if (!channelId) {
      const prof = await this.fetchProfile(channel, signal);
      channelId = prof.user_id;
    }
    if (!channelId) throw fail('NOT_FOUND', 'item');
    const xml = await this.fetchText(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, signal);
    const parsed = parseAtomFeed(xml);
    const afterMs = publishedAfter ? Date.parse(publishedAfter) : null;
    const beforeMs = publishedBefore ? Date.parse(publishedBefore) : null;
    const filtered = parsed.items.filter(it => {
      const pubMs = it.published_at ? Date.parse(it.published_at) : null;
      if (afterMs !== null && pubMs !== null && pubMs < afterMs) return false;
      if (beforeMs !== null && pubMs !== null && pubMs > beforeMs) return false;
      return true;
    }).slice(0, maxItems);
    return {channel_id: parsed.channel_id || channelId, items: filtered, source: 'rss', raw: {channel_id: parsed.channel_id || channelId, items: parsed.items}};
  }

  async execute(ctx) {
    ctx.guard();
    if (ctx.claim.payload.cache.mode === 'only') throw fail('CACHE_MISS', 'item');
    const {operation, params = {}} = ctx.claim.payload;
    const target = ctx.claim.target || {};
    const cp = (seen = []) => ({
      binding: ctx.resume.binding,
      device_id: ctx.claim.device_id,
      adapter_version: this.version,
      cursor: null,
      seen_ids: [...seen],
    });

    if (operation === 'link.resolve') {
      const vid = parseYouTubeVideoId(null, target.url);
      const ch = parseYouTubeChannel(null, target.url);
      const resolvedUrl = vid ? `https://www.youtube.com/watch?v=${vid}` : ch ? ch.url : target.url;
      if (!vid && !ch) throw fail('NOT_FOUND', 'item');
      const data = {
        platform: 'youtube',
        resolved_url: resolvedUrl,
        post_id: vid,
        user_id: ch?.channel_id || ch?.handle || null,
        raw: {input_url: target.url, resolved_url: resolvedUrl},
      };
      ctx.commit({items: [{key: 'result', value: {phase: 'result', data, observed_at: new Date().toISOString()}}], checkpoint: cp()});
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'post.detail' || operation === 'post.metrics') {
      const videoId = parseYouTubeVideoId(target.post_id, target.observed_url);
      if (!videoId) throw fail('NOT_FOUND', 'item');
      const data = await ctx.input(() => operation === 'post.detail' && this.cookieFile ? this.fetchVideoWithSubtitles(videoId, ctx.signal) : this.fetchVideoDetail(videoId, ctx.signal));
      ctx.commit({
        items: [{key: `post:${data.platform_post_id || videoId}`, value: {phase: 'result', data, observed_at: new Date().toISOString()}}],
        checkpoint: cp([data.platform_post_id || videoId]),
      });
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'profile.get') {
      const channel = parseYouTubeChannel(target.user_id, target.observed_url);
      if (!channel) throw fail('NOT_FOUND', 'item');
      const data = await ctx.input(() => this.fetchProfile(channel, ctx.signal));
      ctx.commit({
        items: [{key: `profile:${data.user_id || target.user_id}`, value: {phase: 'result', data, observed_at: new Date().toISOString()}}],
        checkpoint: cp([data.user_id || target.user_id]),
      });
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'profile.posts') {
      const channel = parseYouTubeChannel(target.user_id, target.observed_url);
      if (!channel) throw fail('NOT_FOUND', 'item');
      const maxItems = params.max_items || 30;
      const out = await ctx.input(() => this.fetchProfilePosts(channel, {
        maxItems,
        publishedAfter: params.published_after || null,
        publishedBefore: params.published_before || null,
      }, ctx.signal));
      const seen = out.items.map(i => i.platform_post_id);
      ctx.commit({
        items: [{
          key: 'page:1',
          value: {
            phase: 'page',
            data: {platform: 'youtube', user_id: out.channel_id || target.user_id, items: out.items, source: out.source, end_observed: true, raw: out.raw},
            observed_at: new Date().toISOString(),
          },
        }],
        checkpoint: cp(seen),
      });
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'post.comments') {
      const videoId = parseYouTubeVideoId(target.post_id, target.observed_url);
      if (!videoId) throw fail('NOT_FOUND', 'item');
      const max = Math.min(params.max_items || 50, 2000), replies = params.include_replies ? 10 : 0;
      const info = await ctx.input(() => this.runYtDlp(['--dump-single-json', '--no-warnings', '--skip-download', '--write-comments',
        '--extractor-args', `youtube:max_comments=${max},all,${replies ? max : 0},${replies};comment_sort=top`, `https://www.youtube.com/watch?v=${videoId}`], ctx.signal, 180000));
      const items = (info.comments || []).map(normalizeComment).filter(c => c.comment_id).slice(0, max);
      ctx.commit({items: [{key: 'page:1', value: {phase: 'page', data: {platform: 'youtube', post_id: videoId, items, total_count: numOrNull(info.comment_count), end_observed: true}, observed_at: new Date().toISOString()}}],
        checkpoint: cp(items.map(c => c.comment_id))});
      await ctx.waitForDecision();
      return;
    }

    if (operation === 'search.posts') {
      const keyword = String(target.keyword || '').trim();
      if (!keyword) throw fail('NOT_FOUND', 'item');
      const max = Math.min(params.max_items || 20, 200);
      const info = await ctx.input(() => this.runYtDlp(['--dump-single-json', '--flat-playlist', '--no-warnings',
        `${params.sort === '最新' ? 'ytsearchdate' : 'ytsearch'}${max}:${keyword}`], ctx.signal, 90000));
      const items = (info.entries || []).map(normalizeSearchEntry).filter(i => i.platform_post_id);
      ctx.commit({items: [{key: 'page:1', value: {phase: 'page', data: {platform: 'youtube', keyword, sort: params.sort || '综合', items, end_observed: true}, observed_at: new Date().toISOString()}}],
        checkpoint: cp(items.map(i => i.platform_post_id))});
      await ctx.waitForDecision();
      return;
    }

    throw fail('UNSUPPORTED_OPERATION', 'item');
  }

  async close() {
    if (this.cookieDir) fsx.rmSync(this.cookieDir, {recursive: true, force: true});
    this.cookieDir = this.cookieFile = null;
  }
}

module.exports = {YouTubeAdapter, normalizeComment, normalizeSearchEntry, pickSubtitleTracks, json3Segments, parseYouTubeVideoId, parseYouTubeChannel, parseAtomFeed, extractAssignedJson, parseCompactCount};
