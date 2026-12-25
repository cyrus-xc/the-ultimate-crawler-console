'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AndroidAdb, nodesFromXml } = require('../../android/android_adb');
const { PhoneRuntime } = require('../xhs-phone/runtime');
const { BiliObserverHost } = require('./capture');
const { VERIFICATION_TEXT, stopsPhonePlatform } = require('../../service/auth_risk');
const { redactLog } = require('../../service/redact');

const BILI_PACKAGE = 'tv.danmaku.bili';
const VERSION = 'bili_phone_passive_v1';
const BILI_PHONE_OPS = Object.freeze(['post.detail', 'post.metrics', 'profile.get', 'profile.posts']);
const DEFAULT_CONTRACT_PATH = path.resolve(__dirname, '../../contracts/bili-app.json');
const ATTACH_RETRY_MS = 2000;
const CRASHED = new Set(['OBSERVER_DETACHED', 'APP_MAIN_PROCESS_MISMATCH', 'CAPTURE_FAILED']);
const APP_ONLY = new Set(['ProcessNotFound', 'ProcessNotFoundError', 'ProcessNotRespondingError']);

// Harmless onboarding / youth-mode / PiP dismiss labels (exact text/content-desc match).
// Never matches verification/captcha or login submission actions.
const SAFE_DISMISS_LABELS = [
  '我知道了',
  'Got it',
  '不再提醒',
  "Don't remind again",
  '暂不开启',
  'Not now',
  '以后再说',
  '下次再说',
  '暂不更新',
  '同意并继续',
  '同意并进入',
  'Accept',
  'Agree and continue',
  '跳过',
  'Skip',
  '先逛逛',
  '暂不登录',
];

const failure = (code, scope = 'device') => Object.assign(Error(code), { code, scope });
const attachFailed = (error) =>
  error?.diagnostics?.stage === 'attachment' &&
  (['CAPTURE_FAILED', 'CAPTURE_OBSERVER_TIMEOUT'].includes(error.code) ||
    (error.code === 'APP_MAIN_PROCESS_MISMATCH' && error.diagnostics.exception_type === 'ProcessNotFound'));

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function textOrNull(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function httpsUrl(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('http://')) return `https://${s.slice(7)}`;
  return s;
}

function isoFromSec(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

function parseBiliVideoId(postId, observedUrl) {
  const candidates = [postId, observedUrl].filter((x) => typeof x === 'string' && x.trim());
  for (const raw of candidates) {
    const bv = raw.match(/\b(BV[0-9A-Za-z]{10})\b/);
    if (bv) return { bvid: bv[1], aid: null };
    const av = raw.match(/\bav(\d+)\b/i);
    if (av) return { bvid: null, aid: av[1] };
  }
  if (typeof postId === 'string' && /^\d{1,20}$/.test(postId.trim())) {
    return { bvid: null, aid: postId.trim() };
  }
  return null;
}

function parseBiliMid(userId, observedUrl) {
  const candidates = [userId, observedUrl].filter((x) => typeof x === 'string' && x.trim());
  for (const raw of candidates) {
    const m = raw.match(/space\.bilibili\.com\/(\d{1,20})/i);
    if (m) return m[1];
    const dm = raw.match(/bilibili:\/\/space\/(\d{1,20})/i);
    if (dm) return dm[1];
    if (/^\d{1,20}$/.test(raw.trim())) return raw.trim();
  }
  return null;
}

// Strip any accidental signed subtitle URLs or auth_key before committing results.
function sanitizeSubtitles(rawSubtitles) {
  if (!Array.isArray(rawSubtitles)) return [];
  const out = [];
  for (const track of rawSubtitles) {
    if (!track || typeof track !== 'object') continue;
    const segments = Array.isArray(track.segments)
      ? track.segments
          .filter((s) => s && typeof s === 'object' && s.text != null)
          .map((s) => ({
            start: typeof s.start === 'number' && Number.isFinite(s.start) ? s.start : null,
            end: typeof s.end === 'number' && Number.isFinite(s.end) ? s.end : null,
            text: String(s.text),
          }))
      : null;
    const text =
      typeof track.text === 'string' && track.text.trim()
        ? track.text.trim()
        : segments
          ? segments
              .map((s) => s.text.trim())
              .filter(Boolean)
              .join('\n')
          : null;
    if (!text) continue;
    out.push({
      language: textOrNull(track.language),
      label: textOrNull(track.label),
      auto: Boolean(track.auto),
      segments,
      text,
    });
  }
  return out;
}

function normalizeVideoPayload(decoded, fallbackVid = null) {
  const d = decoded && typeof decoded === 'object' ? decoded : {};
  const bvid = textOrNull(d.bvid) || fallbackVid?.bvid || null;
  const aid = d.aid != null && String(d.aid).trim() ? String(d.aid).trim() : fallbackVid?.aid || null;
  const platform_post_id = textOrNull(d.platform_post_id) || bvid || (aid ? `av${aid}` : null);
  const m = d.metrics && typeof d.metrics === 'object' ? d.metrics : {};
  const plays = numOrNull(d.plays ?? m.plays);
  const likes = numOrNull(d.likes ?? m.likes);
  const coins = numOrNull(d.coins ?? m.coins);
  const collects = numOrNull(d.collects ?? m.collects);
  const comments = numOrNull(d.comments ?? m.comments);
  const shares = numOrNull(d.shares ?? m.shares);
  const danmaku = numOrNull(d.danmaku ?? m.danmaku);
  const author = d.author && typeof d.author === 'object' ? d.author : {};
  const tags = Array.isArray(d.tags) ? [...new Set(d.tags.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean))] : [];

  // Ensure raw evidence never carries subtitle_url or auth_key.
  const raw = d.raw && typeof d.raw === 'object' ? { ...d.raw } : { endpoint: '/bilibili.app.viewunite.v1.View/View' };
  delete raw.subtitle_url;
  delete raw.subtitle_urls;

  return {
    platform: 'bili',
    platform_post_id,
    bvid,
    aid,
    title: typeof d.title === 'string' ? d.title : null,
    description: typeof d.description === 'string' ? d.description : null,
    dynamic: textOrNull(d.dynamic),
    tname: textOrNull(d.tname),
    tname_v2: textOrNull(d.tname_v2),
    tags,
    pub_location: textOrNull(d.pub_location),
    cover_url: httpsUrl(d.cover_url),
    published_at: textOrNull(d.published_at),
    duration_seconds: numOrNull(d.duration_seconds),
    author: {
      user_id: author.user_id != null && String(author.user_id).trim() ? String(author.user_id).trim() : null,
      nickname: textOrNull(author.nickname),
      avatar_url: httpsUrl(author.avatar_url),
    },
    metrics: { plays, likes, coins, collects, comments, shares, danmaku },
    plays,
    likes,
    coins,
    collects,
    comments,
    shares,
    danmaku,
    subtitles: sanitizeSubtitles(d.subtitles),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : aid ? `https://www.bilibili.com/video/av${aid}` : null,
    raw,
  };
}

function normalizeSpaceProfile(body, fallbackMid = null) {
  const data = body?.data && typeof body.data === 'object' ? body.data : {};
  const card = data.card && typeof data.card === 'object' ? data.card : {};
  const archive = data.archive && typeof data.archive === 'object' ? data.archive : {};
  const mid = card.mid != null && String(card.mid).trim() ? String(card.mid).trim() : fallbackMid ? String(fallbackMid) : null;
  const official = card.official_verify || card.Official || {};
  const spaceTags = Array.isArray(card.space_tag) ? card.space_tag : [];
  const locTag = spaceTags.find((t) => t && typeof t === 'object' && t.type === 'location' && typeof t.title === 'string' && t.title.trim());

  return {
    platform: 'bili',
    user_id: mid,
    nickname: typeof card.name === 'string' ? card.name : null,
    bio: typeof card.sign === 'string' ? card.sign : null,
    avatar_url: httpsUrl(card.face),
    followers: numOrNull(card.fans ?? data.follower),
    following: numOrNull(card.attention),
    post_count: numOrNull(archive.count ?? data.archive_count),
    likes_total: numOrNull(card.likes?.like_num ?? data.like_num),
    official_role: numOrNull(official.role),
    official_title: textOrNull(official.title || official.desc),
    ip_location: locTag ? locTag.title.trim() : null,
    url: mid ? `https://space.bilibili.com/${mid}` : null,
    raw: body,
  };
}

function normalizeSpaceArchiveItem(v, fallbackMid = null) {
  const bvid = textOrNull(v?.bvid);
  const aidRaw = v?.param ?? v?.aid;
  const aid = aidRaw != null && /^\d+$/.test(String(aidRaw).trim()) ? String(aidRaw).trim() : null;
  const plays = numOrNull(v?.play);
  const danmaku = numOrNull(v?.danmaku ?? v?.video_review);
  return {
    platform: 'bili',
    platform_post_id: bvid || (aid ? `av${aid}` : null),
    bvid,
    aid,
    title: typeof v?.title === 'string' ? v.title : null,
    description: textOrNull(v?.description) ?? textOrNull(v?.subtitle),
    tname: textOrNull(v?.tname),
    cover_url: httpsUrl(v?.cover || v?.pic),
    published_at: isoFromSec(v?.ctime ?? v?.created ?? v?.pubdate),
    duration_seconds: numOrNull(v?.duration),
    is_top: Boolean(v?.is_top),
    author: {
      user_id: fallbackMid ? String(fallbackMid) : null,
      nickname: textOrNull(v?.author),
    },
    metrics: { plays, danmaku },
    plays,
    danmaku,
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : aid ? `https://www.bilibili.com/video/av${aid}` : null,
  };
}

function makeTransport({ gateway, store, claim, context, cleanup = false }) {
  const device = store.devices().find((d) => d.id === claim.device_id);
  if (!device?.serial) throw failure('DEVICE_REQUIRED');
  const execute = async (_, argv) => {
    const args = argv[0] === '-s' ? argv.slice(2) : argv;
    if (argv[0] === '-s' && argv[1] !== device.serial) throw failure('DEVICE_IDENTITY_MISMATCH');
    if (!cleanup) context.guard();
    const restartApp =
      args.length === 4 &&
      args[0] === 'shell' &&
      args[1] === "'am'" &&
      args[2] === "'force-stop'" &&
      args[3] === `'${BILI_PACKAGE}'`;
    const trusted =
      restartApp ||
      cleanup ||
      ['forward', 'push'].includes(args[0]) ||
      (args[0] === 'shell' && ['su', "'su'", 'pidof', "'pidof'"].includes(args[1])) ||
      (args[0] === 'shell' && args[1] === "'cat'" && /^'\/proc\/\d+\/cmdline'$/.test(args[2] || ''));
    return trusted
      ? gateway.executeTrusted(claim.lease, { args, serial: device.serial }, { signal: cleanup ? undefined : context.signal, cleanup })
      : gateway.execute(claim.lease, { args, serial: device.serial }, { signal: context.signal });
  };
  const adb = new AndroidAdb(device.serial, { execute, signal: cleanup ? undefined : context.signal });
  adb.humanize = context.random || Math.random;
  adb.logIncident = (event) => {
    gateway.inputLog?.(device.id, event);
    if (['dialog_dismissed', 'platform_signal', 'crash_tail'].includes(event.kind)) {
      try {
        store.event(null, 'device.incident', { device_id: device.id, ...event });
      } catch {}
    }
  };
  adb.crashTail = async () =>
    redactLog(
      (
        await gateway.executeTrusted(
          claim.lease,
          { args: ['logcat', '-d', '-t', '80'], serial: device.serial },
          { cleanup: true, timeoutMs: 3000 },
        )
      ).stdout,
    )
      .trim()
      .slice(-4000);
  adb.devices = async () => {
    store.assertLease(claim.lease);
    return [{ serial: device.serial, state: device.health === 'disconnected' ? 'offline' : 'device' }];
  };
  adb.command = async (args) => {
    if (args[0] === 'forward' && args[1] === '--list') {
      const result = await execute('', ['-s', device.serial, ...args]);
      return result.stdout
        .split('\n')
        .filter((line) => line.startsWith(device.serial + ' '))
        .join('\n');
    }
    const result = await execute('', ['-s', device.serial, ...args]);
    return String(result.stdout || '');
  };
  adb.clipboardPort = device.clipboard_port;
  return adb;
}

// Read Bilibili UI without triggering XHS's guest-mode LOGIN_TEXT error (Bilibili public pages
// work logged-out and display normal login buttons). Still enforces VERIFICATION_TEXT.
async function readBiliUi(adb) {
  const dumped = String((await adb.shell('uiautomator', 'dump', '/sdcard/handygadgets-ui.xml')) ?? '');
  if (/ERROR|could not get idle|null root node/i.test(dumped)) return null;
  const xml = await adb.shell('cat', '/sdcard/handygadgets-ui.xml');
  const nodes = nodesFromXml(xml);
  const texts = nodes.map((n) => String(n.text || n['content-desc'] || '').trim()).filter(Boolean);
  if (texts.some((t) => VERIFICATION_TEXT.test(t))) {
    throw failure('VERIFICATION_REQUIRED', 'platform');
  }
  return nodes;
}

async function dismissBiliOverlays(adb, { maxRounds = 3 } = {}) {
  const dismissed = [];
  for (let round = 0; round < maxRounds; round++) {
    let nodes;
    try {
      nodes = await readBiliUi(adb);
    } catch (error) {
      if (error.code === 'VERIFICATION_REQUIRED') throw error;
      break;
    }
    if (!nodes || !nodes.length) break;
    let tapped = false;
    for (const label of SAFE_DISMISS_LABELS) {
      const match = nodes.find((n) => {
        const txt = String(n.text || '').trim();
        const desc = String(n['content-desc'] || '').trim();
        return (txt === label || desc === label) && Array.isArray(n.center);
      });
      if (match) {
        await adb.tap(match);
        dismissed.push(label);
        adb.logIncident?.({ kind: 'dialog_dismissed', platform: 'bili', label });
        await adb.wait(800);
        tapped = true;
        break;
      }
    }
    if (!tapped) break;
  }
  return dismissed;
}

async function screenSize(adb) {
  try {
    const out = String((await adb.shell('wm', 'size')) || '');
    const m = out.match(/(\d+)\s*x\s*(\d+)/);
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  } catch {}
  return { width: 1080, height: 2340 };
}

async function waitForReadyOrDismiss(adb, control, { deepLink, waitMs = 6000, checkOverlayAtMs = 2500, pollMs = 250 } = {}) {
  let elapsed = 0;
  let checkedOverlay = false;
  while (elapsed < waitMs) {
    control?.guard?.();
    if (control?.responseReady?.()) return true;
    if (!checkedOverlay && elapsed >= checkOverlayAtMs) {
      checkedOverlay = true;
      const dismissed = await dismissBiliOverlays(adb, { maxRounds: 2 });
      control?.guard?.();
      if (control?.responseReady?.()) return true;
      if (dismissed.length && deepLink) {
        await adb.shell('am', 'start', '-a', 'android.intent.action.VIEW', '-d', deepLink, '-p', BILI_PACKAGE);
      }
    }
    await adb.wait(pollMs);
    elapsed += pollMs;
  }
  return Boolean(control?.responseReady?.());
}

class BiliPhoneAdapter {
  constructor({
    store,
    gateway,
    deviceId,
    device,
    serial,
    config,
    deviceConfig,
    platformConfig,
    python,
    contractPath,
    binary,
    sha256,
    stateDir = null,
    stateFile = null,
    verifiedOperations,
    runtimeFactory,
    observerFactory,
    capture,
    transportFactory = makeTransport,
    timeoutSeconds = 45,
    subtitleGraceSeconds = 4.0,
    random = Math.random,
    now = () => Date.now(),
  } = {}) {
    if (!store || !gateway) throw failure('INVALID_BILI_PHONE_CONFIG');
    this.store = store;
    this.gateway = gateway;
    this.deviceId = deviceId || device?.id || (serial ? `android:${serial}` : null);
    this.python = python || config?.python || null;
    this.binary = binary || config?.binary || null;
    this.sha256 = sha256 || config?.sha256 || null;
    this.contractPath = contractPath || platformConfig?.contractPath || DEFAULT_CONTRACT_PATH;
    this.contract = JSON.parse(fs.readFileSync(this.contractPath, 'utf8'));
    this.verifiedOperations = new Set(verifiedOperations || platformConfig?.operations || BILI_PHONE_OPS);
    const resolvedSerial =
      serial || device?.serial || deviceConfig?.serial || (this.deviceId?.startsWith('android:') ? this.deviceId.slice(8) : null);
    this.stateFile =
      stateFile ||
      (stateDir && resolvedSerial ? path.join(stateDir, 'bili-phone-runtime-' + resolvedSerial.replace(/[^\w.-]/g, '_') + '.json') : null);
    this.runtimeState = { forward: null, ownedServer: null, ...this.loadState() };
    this.observer = capture ? null : (observerFactory || (() => new BiliObserverHost({ python: this.python, contractPath: this.contractPath })))();
    this.capture = capture || ((options) => this.observer.capture(options));
    this.transportFactory = transportFactory;
    this.runtimeFactory =
      runtimeFactory ||
      ((adb, cleanup) =>
        new PhoneRuntime(adb, {
          binary: this.binary,
          sha256: this.sha256,
          contract: this.contract,
          cleanupAdb: cleanup,
          state: this.runtimeState,
          preserveExistingServer: true,
        }));
    this.timeoutSeconds = timeoutSeconds;
    this.subtitleGraceSeconds = subtitleGraceSeconds;
    this.random = random;
    this.now = now;
    this.lastTargetKey = null;
    this.version = VERSION;
  }

  async execute(context) {
    const { claim } = context;
    const { operation, params = {}, limits = {} } = claim.payload;
    const target = claim.target || {};
    if (claim.payload.cache?.mode === 'only') throw failure('CACHE_MISS', 'item');
    if (!BILI_PHONE_OPS.includes(operation)) throw failure('UNSUPPORTED_OPERATION', 'item');
    if (!this.verifiedOperations.has(operation)) throw failure('PHONE_CAPABILITY_NOT_VERIFIED', 'item');

    const deviceId = this.deviceId || claim.device_id;
    const adb = this.transportFactory({ gateway: this.gateway, store: this.store, claim, context });
    const cleanup = this.transportFactory({ gateway: this.gateway, store: this.store, claim, context, cleanup: true });
    const runtime = this.runtimeFactory(adb, cleanup);

    const cp = (seen = [], cursor = null) => ({
      binding: context.resume.binding,
      device_id: claim.device_id,
      adapter_version: this.version,
      cursor,
      seen_ids: [...seen],
    });

    let failureCaught = null;
    let sessionRef = () => null;
    try {
      let session;
      try {
        session = await runtime.ensure();
      } finally {
        this.saveState();
      }
      context.guard();
      sessionRef = () => session;

      let attachmentRestarted = false;
      const runPassive = async (nativeOp, values, trigger, timeoutSeconds = this.timeoutSeconds) => {
        const read = () =>
          this.capture({
            python: this.python,
            contractPath: this.contractPath,
            ...session,
            operation: nativeOp,
            values,
            trigger: (control) => context.input(() => trigger(control)),
            guard: context.guard,
            signal: context.signal,
            timeoutSeconds,
          });
        try {
          return await read();
        } catch (error) {
          if (attachmentRestarted || !attachFailed(error)) throw error;
          attachmentRestarted = true;
          context.guard();
          if (!APP_ONLY.has(error.diagnostics?.exception_type)) {
            await this.observer?.close();
            await runtime.close();
          }
          await adb.wait(Math.round(ATTACH_RETRY_MS * (1 + this.random())));
          context.guard();
          session = await runtime.restartApp();
          this.saveState();
          context.guard();
          return read();
        }
      };

      const openDeepLink = async (targetKey, deepLink) => {
        // Navigating to the exact same activity already on screen can hit in-memory cache with no RPC.
        if (this.lastTargetKey === targetKey) {
          await adb.shell('input', 'keyevent', '4');
          await adb.wait(500);
        }
        await adb.shell('am', 'start', '-a', 'android.intent.action.VIEW', '-d', deepLink, '-p', BILI_PACKAGE);
        this.lastTargetKey = targetKey;
      };

      if (operation === 'post.detail' || operation === 'post.metrics') {
        const vid = parseBiliVideoId(target.post_id, target.observed_url);
        if (!vid) throw failure('NOT_FOUND', 'item');
        const idToken = vid.bvid || vid.aid;
        const deepLink = `bilibili://video/${idToken}`;
        const result = await runPassive(
          'video_detail',
          {
            bvid: vid.bvid,
            aid: vid.aid,
            subtitle_grace_seconds: this.subtitleGraceSeconds,
          },
          async (control) => {
            await openDeepLink(`video:${idToken}`, deepLink);
            const ready = await waitForReadyOrDismiss(adb, control, { deepLink, waitMs: 6500, checkOverlayAtMs: 2500 });
            if (!ready) {
              // One gentle back + reopen if Bilibili kept a cached video page without firing ViewReply.
              await adb.shell('input', 'keyevent', '4');
              await adb.wait(500);
              await adb.shell('am', 'start', '-a', 'android.intent.action.VIEW', '-d', deepLink, '-p', BILI_PACKAGE);
              await waitForReadyOrDismiss(adb, control, { deepLink, waitMs: 4000, checkOverlayAtMs: 2500 });
            }
          },
        );
        const data = normalizeVideoPayload(result.data, vid);
        const commitId = data.bvid || data.aid || idToken;
        context.commit({
          items: [
            {
              key: `video:${commitId}`,
              value: {
                phase: 'result',
                transport: 'android_passive',
                observed_at: new Date(this.now()).toISOString(),
                data,
              },
            },
          ],
          checkpoint: cp([data.platform_post_id || commitId]),
        });
        await context.waitForDecision();
        return;
      }

      if (operation === 'profile.get') {
        const mid = parseBiliMid(target.user_id, target.observed_url);
        if (!mid) throw failure('NOT_FOUND', 'item');
        const deepLink = `bilibili://space/${mid}`;
        const result = await runPassive(
          'space_profile',
          { mid },
          async (control) => {
            await openDeepLink(`space:${mid}`, deepLink);
            await waitForReadyOrDismiss(adb, control, { deepLink, waitMs: 6500, checkOverlayAtMs: 2500 });
          },
        );
        if (!result.body?.data?.card) throw failure('NOT_FOUND', 'item');
        const data = normalizeSpaceProfile(result.body, mid);
        context.commit({
          items: [
            {
              key: `profile:${mid}`,
              value: {
                phase: 'result',
                transport: 'android_passive',
                observed_at: new Date(this.now()).toISOString(),
                data,
              },
            },
          ],
          checkpoint: cp([mid]),
        });
        await context.waitForDecision();
        return;
      }

      if (operation === 'profile.posts') {
        const mid = parseBiliMid(target.user_id, target.observed_url);
        if (!mid) throw failure('NOT_FOUND', 'item');
        const deepLink = `bilibili://space/${mid}`;
        const maxItems = Number(params.max_items) || 30;
        const maxPages = Math.min(Number(limits.max_pages) || 10, 20);
        const afterMs = params.published_after ? Date.parse(params.published_after) : null;
        const beforeMs = params.published_before ? Date.parse(params.published_before) : null;
        const seen = new Set(context.resume.seen_ids || []);
        let collected = seen.size;
        let lastCursor = context.resume.cursor || null;
        let lastEndpoint = null;
        let noGrowth = 0;

        for (let pageNo = 1; pageNo <= maxPages && collected < maxItems; pageNo++) {
          context.guard();
          let result;
          try {
            result = await runPassive(
              'space_archive',
              {
                mid,
                page: pageNo,
                allow_space_fallback: pageNo === 1,
                ...(lastCursor ? { prev_cursor: lastCursor } : {}),
              },
              async (control) => {
                if (pageNo === 1) {
                  await openDeepLink(`space:${mid}`, deepLink);
                  await waitForReadyOrDismiss(adb, control, { deepLink, waitMs: 6500, checkOverlayAtMs: 2500 });
                  return;
                }
                // If page 1 came from /x/v2/space (Home tab), try tapping the "投稿" tab first.
                if (lastEndpoint === '/x/v2/space') {
                  try {
                    const nodes = await readBiliUi(adb);
                    const tab = (nodes || []).find((n) => {
                      const lbl = String(n.text || n['content-desc'] || '').trim();
                      return lbl.startsWith('投稿') && Array.isArray(n.center);
                    });
                    if (tab) {
                      await adb.tap(tab);
                      await adb.wait(1200);
                      if (control?.responseReady?.()) return;
                    }
                  } catch (err) {
                    if (err.code === 'VERIFICATION_REQUIRED') throw err;
                  }
                }
                // Bounded humanized vertical scrolls to load next /x/v2/space/archive/cursor page.
                const { width, height } = await screenSize(adb);
                const x = Math.round(width * (0.45 + 0.1 * this.random()));
                const yStart = Math.round(height * 0.78);
                const yEnd = Math.round(height * 0.25);
                for (let swipe = 0; swipe < 6; swipe++) {
                  control?.guard?.();
                  if (control?.responseReady?.()) return;
                  const dur = Math.round(350 + 180 * this.random());
                  await adb.shell('input', 'swipe', String(x), String(yStart), String(x), String(yEnd), String(dur));
                  for (let step = 0; step < 6; step++) {
                    await adb.wait(300);
                    control?.guard?.();
                    if (control?.responseReady?.()) return;
                  }
                }
              },
            );
          } catch (error) {
            if (pageNo > 1 && error.code === 'CAPTURE_TIMEOUT') {
              error.code = 'PHONE_PAGE_RESPONSE_UNOBSERVED';
            }
            throw error;
          }

          lastEndpoint = result.endpoint || '/x/v2/space/archive/cursor';
          const body = result.body || {};
          const payloadData = body.data && typeof body.data === 'object' ? body.data : {};
          const isFallbackSpace = lastEndpoint === '/x/v2/space';
          const rawItems = isFallbackSpace
            ? Array.isArray(payloadData.archive?.item)
              ? payloadData.archive.item
              : []
            : Array.isArray(payloadData.item)
              ? payloadData.item
              : [];
          const totalCount = numOrNull(isFallbackSpace ? payloadData.archive?.count : payloadData.count);
          const hasNext = isFallbackSpace
            ? totalCount !== null && rawItems.length > 0 && seen.size + rawItems.length < totalCount
            : Boolean(payloadData.has_next);
          if (!isFallbackSpace && payloadData.next_cursor != null) {
            lastCursor = payloadData.next_cursor;
          }

          const filtered = [];
          let reachedOlder = false;
          for (const item of rawItems) {
            const norm = normalizeSpaceArchiveItem(item, mid);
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

          noGrowth = filtered.length ? 0 : noGrowth + 1;
          const endObserved =
            !hasNext || !rawItems.length || reachedOlder || (totalCount !== null && seen.size >= totalCount) || noGrowth >= 2;

          context.commit({
            items: [
              {
                key: `page:${pageNo}`,
                value: {
                  phase: 'page',
                  transport: 'android_passive',
                  observed_at: new Date(this.now()).toISOString(),
                  data: {
                    platform: 'bili',
                    user_id: mid,
                    page: pageNo,
                    items: filtered,
                    total_count: totalCount,
                    end_observed: endObserved,
                    raw: body,
                  },
                },
              },
            ],
            checkpoint: cp(seen, lastCursor || pageNo + 1),
          });
          const decision = await context.waitForDecision();
          const action = typeof decision === 'object' ? decision?.action : decision;
          if (action === 'stop' || endObserved || collected >= maxItems) break;
        }
        return;
      }

      throw failure('UNSUPPORTED_OPERATION', 'item');
    } catch (error) {
      failureCaught = error;
      if (stopsPhonePlatform(error.code)) error.scope = 'platform';
      if (CRASHED.has(error.code)) {
        try {
          const logcat_tail = await cleanup.crashTail();
          if (logcat_tail) adb.logIncident({ kind: 'crash_tail', code: error.code, logcat_tail });
        } catch {}
      }
      throw error;
    } finally {
      try {
        await this.gateway.drain(claim.lease);
        const leaves = Boolean(failureCaught && failureCaught.scope !== 'item');
        const last = sessionRef();
        const keep = Boolean(this.observer && last && !leaves && this.observer.alive(last.endpoint, last.pid));
        if (!keep) await this.observer?.close();
        try {
          await runtime.close({ keep });
        } finally {
          this.saveState();
        }
        await this.gateway.drain(claim.lease);
      } catch (error) {
        this.store.quarantine(deviceId, 'RUNTIME_CLEANUP_FAILED');
        if (failureCaught) failureCaught.cleanup_codes = error.cleanup_codes || [error.code];
        else throw error;
      }
    }
  }

  loadState() {
    if (!this.stateFile) return {};
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return {
        forward: Number.isInteger(s.forward) ? s.forward : null,
        ownedServer: s.ownedServer && /^\d+$/.test(s.ownedServer.pid) && /^\d+$/.test(s.ownedServer.start) ? s.ownedServer : null,
      };
    } catch {
      return {};
    }
  }

  saveState() {
    if (!this.stateFile) return;
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ forward: this.runtimeState.forward, ownedServer: this.runtimeState.ownedServer }), { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  async close() {
    await this.observer?.close();
  }

  async finishCleanup(lease) {
    const deviceId = this.deviceId || lease?.device_id;
    if (!deviceId) return;
    const adb = this.transportFactory({
      gateway: this.gateway,
      store: this.store,
      claim: { device_id: deviceId, lease },
      context: { guard: () => {} },
      cleanup: true,
    });
    await this.observer?.close();
    try {
      await this.runtimeFactory(adb, adb).close();
    } finally {
      this.saveState();
    }
  }
}

module.exports = {
  BiliPhoneAdapter,
  BILI_PHONE_OPS,
  BILI_PACKAGE,
  DEFAULT_CONTRACT_PATH,
  VERSION,
  makeTransport,
  parseBiliVideoId,
  parseBiliMid,
  sanitizeSubtitles,
  normalizeVideoPayload,
  normalizeSpaceProfile,
  normalizeSpaceArchiveItem,
  dismissBiliOverlays,
  readBiliUi,
};
