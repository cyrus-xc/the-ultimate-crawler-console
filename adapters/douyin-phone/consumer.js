'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AndroidAdb } = require('./android_adb');
const { AndroidAdb: GatewayAdb, nodesFromXml } = require('../../android/android_adb');
const { harvest, resolve } = require('./harvest');
const { PhoneRuntime } = require('../xhs-phone/runtime');
const { DouyinObserverHost } = require('./capture');
const { projectDetailItem, projectProfileItem, projectProfilePostsItem, DEFAULT_MEDIA_HOSTS } = require('./projection');
const {
  VERIFICATION_TEXT,
  LOGIN_TEXT,
  DENIED_TEXT,
  FORBIDDEN_SCREEN_RE,
  FEED_CARD_RE,
  hasAuthOrRiskNode,
  tapBlock,
  stopsPhonePlatform,
} = require('../../service/auth_risk');

const DOUYIN_PACKAGE = 'com.ss.android.ugc.aweme';
const DEFAULT_CONTRACT_PATH = path.resolve(__dirname, '../../contracts/douyin-app.json');
const PASSIVE_OPS = new Set(['post.detail', 'profile.get', 'profile.posts']);
const ATTACH_RETRY_MS = 2000;
const APP_ONLY = new Set(['ProcessNotFound', 'ProcessNotFoundError', 'ProcessNotRespondingError']);

const HARMLESS_DISMISS_LABELS = new Set(['我知道了', '暂不开启', '以后再说', '暂不更新', '跳过', '同意并继续', '稍后再说']);

const failure = (code, scope = 'device') => Object.assign(Error(code), { code, scope });

const attachFailed = (err) =>
  err?.diagnostics?.stage === 'attachment' &&
  (['CAPTURE_FAILED', 'CAPTURE_OBSERVER_TIMEOUT'].includes(err.code) ||
    (err.code === 'APP_MAIN_PROCESS_MISMATCH' && err.diagnostics.exception_type === 'ProcessNotFound'));

function isNumericId(value) {
  return /^\d{1,25}$/.test(String(value || '').trim());
}

function isSecUid(value) {
  return /^[A-Za-z0-9_-]{8,160}$/.test(String(value || '').trim());
}

function profileDeepLink(userId) {
  const id = String(userId || '').trim();
  return isNumericId(id) ? `snssdk1128://user/profile/${id}` : `snssdk1128://user/profile?sec_uid=${id}`;
}

function profileQueryValues(userId) {
  const id = String(userId || '').trim();
  return isNumericId(id) ? { user_id: id } : { sec_user_id: id };
}

function makeDouyinTransport({ gateway, store, claim, context, cleanup = false, clipboardBrowser = null }) {
  const device = store.devices().find((d) => d.id === claim.device_id);
  if (!device?.serial) throw failure('DEVICE_REQUIRED');
  const execute = async (_, argv) => {
    const args = argv[0] === '-s' ? argv.slice(2) : argv;
    if (argv[0] === '-s' && argv[1] !== device.serial) throw failure('DEVICE_IDENTITY_MISMATCH');
    const release = args[0] === 'reverse' && args[1] === '--remove';
    if (!cleanup && !release) context.guard();
    const restartApp =
      args.length === 4 &&
      args[0] === 'shell' &&
      args[1] === "'am'" &&
      args[2] === "'force-stop'" &&
      args[3] === `'${DOUYIN_PACKAGE}'`;
    const trusted =
      restartApp ||
      cleanup ||
      release ||
      ['forward', 'push'].includes(args[0]) ||
      (args[0] === 'shell' && ['su', "'su'", 'pidof', "'pidof'"].includes(args[1])) ||
      (args[0] === 'shell' && args[1] === "'cat'" && /^'\/proc\/\d+\/cmdline'$/.test(args[2] || ''));
    const signal = cleanup || release ? undefined : context.signal;
    return trusted
      ? gateway.executeTrusted(claim.lease, { args, serial: device.serial }, { signal, cleanup: cleanup || release })
      : gateway.execute(claim.lease, { args, serial: device.serial }, { signal });
  };
  const adb = new GatewayAdb(device.serial, { execute, signal: cleanup ? undefined : context.signal });
  adb.devices = async () => {
    if (typeof store.assertLease === 'function') store.assertLease(claim.lease);
    return [{ serial: device.serial, state: device.health === 'disconnected' ? 'offline' : 'device' }];
  };
  adb.command = async (args) => {
    if (args[0] === 'forward' && args[1] === '--list') {
      const result = await execute('', ['-s', device.serial, ...args]);
      return String(result.stdout || '')
        .split('\n')
        .filter((line) => line.startsWith(device.serial + ' '))
        .join('\n');
    }
    const result = await execute('', ['-s', device.serial, ...args]);
    return String(result.stdout || '');
  };
  adb.clipboardPort = device.clipboard_port;
  adb.clipboardBrowser = clipboardBrowser || device.clipboard_browser || null;
  return adb;
}

async function readDisplaySize(adb) {
  if (adb.displaySize) return adb.displaySize;
  try {
    const out = String(await adb.shell('wm', 'size'));
    const matches = [...out.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)];
    const last = matches.at(-1);
    if (last) {
      adb.displaySize = { width: Number(last[1]), height: Number(last[2]) };
      return adb.displaySize;
    }
  } catch {}
  return { width: 1080, height: 2340 };
}

async function checkUiOverlays(adb, { allowDismiss = false } = {}) {
  try {
    const activity = String(await adb.shell('dumpsys', 'activity', 'activities'));
    const resumed = activity.match(/(?:topResumedActivity|mResumedActivity)[=:]\s*ActivityRecord\{[^\n}]*?\s([\w.]+\/[\w.$]+)/);
    const topAct = resumed ? resumed[1] : '';
    if (/verify|captcha/i.test(topAct)) {
      throw Object.assign(failure('VERIFICATION_REQUIRED', 'platform'), {
        diagnostics: { stage: 'navigation', detail: topAct },
      });
    }
  } catch (err) {
    if (err?.code === 'VERIFICATION_REQUIRED' || ['LEASE_LOST', 'DEVICE_CONTROL_LOST', 'STOP_REQUESTED'].includes(err?.code)) {
      throw err;
    }
  }

  let xml = '';
  try {
    const dumped = String((await adb.shell('uiautomator', 'dump', '/sdcard/handygadgets-ui.xml')) || '');
    if (/ERROR|could not get idle|null root node/i.test(dumped)) {
      return { readable: false, dismissed: false };
    }
    xml = String((await adb.shell('cat', '/sdcard/handygadgets-ui.xml')) || '');
  } catch (err) {
    if (['LEASE_LOST', 'DEVICE_CONTROL_LOST', 'STOP_REQUESTED'].includes(err?.code)) throw err;
    return { readable: false, dismissed: false };
  }
  if (!xml.includes('<hierarchy')) return { readable: false, dismissed: false };

  const nodes = nodesFromXml(xml);
  const labels = nodes
    .map((n) => String(n.text || n['content-desc'] || '').trim())
    .filter(Boolean);
  const packages = [...new Set(nodes.map((n) => n.package).filter(Boolean))];
  const diag = { stage: 'navigation', ui_labels: labels.slice(0, 20), ui_packages: packages.slice(0, 5) };

  const verifyHit = labels.find((lbl) => lbl.length <= 120 && !FEED_CARD_RE.test(lbl) && VERIFICATION_TEXT.test(lbl));
  if (verifyHit) {
    throw Object.assign(failure('VERIFICATION_REQUIRED', 'platform'), { diagnostics: diag });
  }

  const loginOrRestrictHit =
    hasAuthOrRiskNode(nodes) ||
    labels.some(
      (lbl) =>
        lbl.length <= 120 &&
        !FEED_CARD_RE.test(lbl) &&
        (LOGIN_TEXT.test(lbl) || DENIED_TEXT.test(lbl) || FORBIDDEN_SCREEN_RE.test(lbl)),
    );
  if (loginOrRestrictHit) {
    throw Object.assign(failure('LOGIN_OR_VERIFICATION_REQUIRED', 'platform'), { diagnostics: diag });
  }

  if (allowDismiss && !tapBlock(nodes)) {
    const dismissBtn = nodes.find((n) => {
      const lbl = String(n.text || n['content-desc'] || '').trim();
      return HARMLESS_DISMISS_LABELS.has(lbl) && Array.isArray(n.center);
    });
    if (dismissBtn) {
      await adb.tap(dismissBtn);
      await adb.wait(500);
      return { readable: true, dismissed: true, labels, packages };
    }
  }

  return { readable: true, dismissed: false, labels, packages };
}

class DouyinPhoneAdapter {
  constructor({
    gateway,
    store,
    deviceId = null,
    harvestImpl = harvest,
    python = null,
    binary = null,
    sha256 = null,
    contractPath = DEFAULT_CONTRACT_PATH,
    clipboardBrowser = null,
    stateFile = null,
    stateDir = null,
    timeoutSeconds = 45,
    observerFactory = null,
    capture = null,
    runtimeFactory = null,
    transportFactory = makeDouyinTransport,
    random = Math.random,
    now = () => Date.now(),
    pollIntervalMs = 250,
    overlayCheckAfterMs = 3500,
    maxTriggerWaitMs = 12000,
    scrollPauseRangeMs = [900, 1500],
    attachRetryMs = ATTACH_RETRY_MS,
  } = {}) {
    this.gateway = gateway;
    this.store = store;
    this.deviceId = deviceId;
    this.harvest = harvestImpl;
    this.version = 'douyin-phone-poi-queue-v1';

    this.python = python;
    this.binary = binary;
    this.sha256 = sha256;
    this.contractPath = contractPath || DEFAULT_CONTRACT_PATH;
    this.contract = null;
    this.clipboardBrowser = clipboardBrowser;
    this.stateFile = stateFile;
    this.stateDir = stateDir;
    this.timeoutSeconds = timeoutSeconds;
    this.observerFactory = observerFactory;
    this.observer = null;
    this.captureFn = capture;
    this.runtimeFactory = runtimeFactory;
    this.transportFactory = transportFactory;
    this.random = random;
    this.now = now;
    this.pollIntervalMs = pollIntervalMs;
    this.overlayCheckAfterMs = overlayCheckAfterMs;
    this.maxTriggerWaitMs = maxTriggerWaitMs;
    this.scrollPauseRangeMs = scrollPauseRangeMs;
    this.attachRetryMs = attachRetryMs;
    this.runtimeState = { forward: null, ownedServer: null };
    this.lastOpenedProfile = null;
  }

  loadContract() {
    if (!this.contract) {
      this.contract = JSON.parse(fs.readFileSync(this.contractPath, 'utf8'));
    }
    return this.contract;
  }

  resolveStateFile(serial) {
    if (this.stateFile) return this.stateFile;
    if (this.stateDir && serial) {
      return path.join(this.stateDir, 'douyin-phone-runtime-' + String(serial).replace(/[^\w.-]/g, '_') + '.json');
    }
    return null;
  }

  loadState(serial) {
    const file = this.resolveStateFile(serial);
    if (!file) return {};
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        forward: Number.isInteger(s.forward) ? s.forward : null,
        ownedServer:
          s.ownedServer && /^\d+$/.test(s.ownedServer.pid) && /^\d+$/.test(s.ownedServer.start) ? s.ownedServer : null,
      };
    } catch {
      return {};
    }
  }

  saveState(serial) {
    const file = this.resolveStateFile(serial);
    if (!file) return;
    try {
      const tmp = file + '.tmp';
      fs.writeFileSync(
        tmp,
        JSON.stringify({ forward: this.runtimeState.forward, ownedServer: this.runtimeState.ownedServer }),
        { mode: 0o600 },
      );
      fs.renameSync(tmp, file);
    } catch {}
  }

  ensureObserver() {
    if (this.captureFn) return null;
    if (!this.observer) {
      if (this.observerFactory) {
        this.observer = this.observerFactory();
      } else {
        if (!this.python) throw failure('INVALID_DOUYIN_RUNTIME_CONFIG');
        this.observer = new DouyinObserverHost({ python: this.python, contractPath: this.contractPath });
      }
    }
    return this.observer;
  }

  createRuntime(adb, cleanupAdb, contract) {
    if (this.runtimeFactory) {
      return this.runtimeFactory(adb, cleanupAdb, contract, this.runtimeState);
    }
    if (!this.binary || !/^[a-f0-9]{64}$/.test(this.sha256 || '')) {
      throw failure('INVALID_DOUYIN_RUNTIME_CONFIG');
    }
    return new PhoneRuntime(adb, {
      binary: this.binary,
      sha256: this.sha256,
      contract,
      cleanupAdb,
      state: this.runtimeState,
      preserveExistingServer: true,
    });
  }

  async execute(ctx) {
    const op = ctx.claim.payload.operation;
    if (op === 'place.posts') return this.executePlacePosts(ctx);
    if (PASSIVE_OPS.has(op)) return this.executePassive(ctx);
    throw failure('UNSUPPORTED_OPERATION');
  }

  async executePlacePosts(ctx) {
    const { params } = ctx.claim.payload;
    const locator = params.locator || {};
    if (
      !Array.isArray(locator.names) ||
      !locator.names.length ||
      locator.names.some((n) => typeof n !== 'string' || n.length > 200) ||
      locator.names.length > 20
    ) {
      throw failure('INVALID_PLACE_LOCATOR');
    }
    const device = this.store.devices().find((d) => d.id === ctx.claim.device_id);
    if (!device?.serial) throw failure('DEVICE_REQUIRED');
    const fetchImpl = (url, options = {}) =>
      fetch(url, { ...options, signal: AbortSignal.any([ctx.signal, ...(options.signal ? [options.signal] : [])]) });
    let video = locator.seed_post || '';
    if (video && !/^\d{15,22}$/.test(video)) {
      ctx.guard();
      video = (await resolve(video, fetchImpl))?.id;
      if (!video) throw failure('SEED_UNREADABLE');
    }
    const worker = {
      queue: true,
      client: {},
      clipboardPort: device.clipboard_port,
      clipboardBrowser: this.clipboardBrowser || device.clipboard_browser || null,
      command: async (serial, args) => {
        if (serial !== device.serial) throw failure('DEVICE_IDENTITY_MISMATCH');
        return ctx.input(() => this.gateway.execute(ctx.claim.lease, { serial, args }, { signal: ctx.signal }));
      },
    };
    const adb = new AndroidAdb(device.serial, { worker, env: { CRAWLER_DEVICE_LOCK_MODE: 'queue' }, signal: ctx.signal });
    const seen = new Set([...(locator.known_ids || []), ...(ctx.resume.seen_ids || [])]);
    let storeName = '';
    const checkpoint = () => ({
      binding: ctx.resume.binding,
      device_id: ctx.claim.device_id,
      adapter_version: this.version,
      cursor: null,
      seen_ids: [...seen],
    });
    try {
      await this.harvest(adb, {
        video,
        names: locator.names,
        max: params.max_items || 200,
        fetchImpl,
        since: params.published_after ? params.published_after.slice(0, 10) : '',
        knownIds: [...seen],
        emit: (event) => {
          ctx.guard();
          if (event.event === 'sheet') storeName = event.store;
          if (event.event === 'post') {
            seen.add(event.video_id);
            ctx.commit({
              items: [
                {
                  key: 'post:' + event.video_id,
                  value: {
                    phase: 'result',
                    transport: 'android_ui',
                    observed_at: new Date().toISOString(),
                    data: { ...event, store: storeName, evidence_kind: 'location_candidate_ui' },
                  },
                },
              ],
              checkpoint: checkpoint(),
            });
          }
          if (event.event === 'done') {
            ctx.commit({
              items: [{ key: 'completion', value: { phase: 'completion', data: event, observed_at: new Date().toISOString() } }],
              checkpoint: checkpoint(),
            });
          }
        },
      });
    } catch (e) {
      if (e.code) throw e;
      throw failure('DOUYIN_PHONE_COLLECTION_FAILED');
    }
  }

  async openDeepLink(adb, deepLink, control) {
    await adb.shell('am', 'start', '-a', 'android.intent.action.VIEW', '-d', deepLink, '-p', DOUYIN_PACKAGE);
    const start = this.now();
    let overlayChecked = false;
    while (this.now() - start < this.maxTriggerWaitMs) {
      control?.guard?.();
      if (control?.responseReady?.()) return true;
      await adb.wait(this.pollIntervalMs);
      control?.guard?.();
      if (control?.responseReady?.()) return true;
      if (!overlayChecked && this.now() - start >= this.overlayCheckAfterMs) {
        overlayChecked = true;
        await checkUiOverlays(adb, { allowDismiss: true });
      }
    }
    return Boolean(control?.responseReady?.());
  }

  async pullToRefresh(adb, control) {
    const { width, height } = await readDisplaySize(adb);
    const r = this.random;
    const x = Math.round(width * (0.44 + 0.12 * r()));
    const y1 = Math.round(height * (0.27 + 0.05 * r()));
    const y2 = Math.round(height * (0.70 + 0.06 * r()));
    const dur = Math.round(320 + 140 * r());
    await adb.shell('input', 'swipe', String(x), String(y1), String(x), String(y2), String(dur));
    const start = this.now();
    while (this.now() - start < Math.min(this.maxTriggerWaitMs, 6000)) {
      control?.guard?.();
      if (control?.responseReady?.()) return true;
      await adb.wait(this.pollIntervalMs);
    }
    return Boolean(control?.responseReady?.());
  }

  async scrollNextPage(adb, control, { maxSwipes = 8 } = {}) {
    const { width, height } = await readDisplaySize(adb);
    const r = this.random;
    const [minPause, maxPause] = this.scrollPauseRangeMs;
    for (let i = 0; i < maxSwipes; i++) {
      control?.guard?.();
      if (control?.responseReady?.()) return true;
      const x1 = Math.round(width * (0.42 + 0.16 * r()));
      const x2 = Math.round(x1 + width * (r() * 0.04 - 0.02));
      const y1 = Math.round(height * (0.72 + 0.06 * r()));
      const y2 = Math.round(height * (0.24 + 0.08 * r()));
      const dur = Math.round(280 + 180 * r());
      await adb.shell('input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(dur));
      const pauseMs = Math.round(minPause + (maxPause - minPause) * r());
      const deadline = this.now() + pauseMs;
      while (this.now() < deadline) {
        control?.guard?.();
        if (control?.responseReady?.()) return true;
        await adb.wait(Math.min(this.pollIntervalMs, Math.max(10, deadline - this.now())));
      }
      if (control?.responseReady?.()) return true;
    }
    throw failure('PHONE_PAGE_RESPONSE_UNOBSERVED', 'device');
  }

  async executePassive(ctx) {
    const { claim } = ctx;
    const { operation, params = {}, limits = {} } = claim.payload;
    const target = claim.target || {};

    if (operation === 'post.detail') {
      if (!isNumericId(target.post_id)) throw failure('INVALID_TARGET', 'item');
    } else if (operation === 'profile.get' || operation === 'profile.posts') {
      if (!isNumericId(target.user_id) && !isSecUid(target.user_id)) throw failure('INVALID_TARGET', 'item');
    }

    const device = this.store.devices().find((d) => d.id === claim.device_id);
    if (!device?.serial) throw failure('DEVICE_REQUIRED');

    const contract = this.loadContract();
    const allowedHosts = Array.isArray(contract.media_allowed_hosts) ? contract.media_allowed_hosts : DEFAULT_MEDIA_HOSTS;

    if (!this.runtimeState.forward && !this.runtimeState.ownedServer) {
      Object.assign(this.runtimeState, this.loadState(device.serial));
    }

    const observer = this.ensureObserver();
    const captureImpl = this.captureFn || ((opts) => observer.capture(opts));
    const adb = this.transportFactory({
      gateway: this.gateway,
      store: this.store,
      claim,
      context: ctx,
      clipboardBrowser: this.clipboardBrowser,
    });
    const cleanupAdb = this.transportFactory({
      gateway: this.gateway,
      store: this.store,
      claim,
      context: ctx,
      cleanup: true,
      clipboardBrowser: this.clipboardBrowser,
    });
    const runtime = this.createRuntime(adb, cleanupAdb, contract);

    let failureCaught = null;
    let sessionRef = null;
    try {
      let session;
      try {
        session = await runtime.ensure();
      } finally {
        this.saveState(device.serial);
      }
      ctx.guard();
      sessionRef = session;

      let attachmentRestarted = false;
      const runCapture = async (nativeOp, values, trigger, timeoutSeconds = this.timeoutSeconds) => {
        const read = () =>
          captureImpl({
            python: this.python,
            contractPath: this.contractPath,
            ...session,
            operation: nativeOp,
            values,
            privateMedia: true,
            trigger: (control) => ctx.input(() => trigger(control)),
            guard: ctx.guard,
            signal: ctx.signal,
            timeoutSeconds,
          });
        try {
          return await read();
        } catch (err) {
          if (attachmentRestarted || !attachFailed(err)) throw err;
          attachmentRestarted = true;
          ctx.guard();
          if (!APP_ONLY.has(err.diagnostics?.exception_type)) {
            await this.observer?.close();
            await runtime.close();
          }
          await adb.wait(Math.round(this.attachRetryMs * (1 + this.random())));
          ctx.guard();
          session = await runtime.restartApp();
          sessionRef = session;
          this.saveState(device.serial);
          ctx.guard();
          return read();
        }
      };

      const seen = new Set(ctx.resume?.seen_ids || []);
      const makeCheckpoint = (cursor = null) => ({
        binding: ctx.resume?.binding,
        device_id: claim.device_id,
        adapter_version: this.version,
        cursor,
        seen_ids: [...seen],
      });

      const openProfile = async (userId, control) => {
        if (this.lastOpenedProfile?.uid === userId) {
          await adb.shell('input', 'keyevent', '4');
          await adb.wait(400);
        }
        try {
          return await this.openDeepLink(adb, profileDeepLink(userId), control);
        } finally {
          this.lastOpenedProfile = { uid: userId, at: this.now() };
        }
      };

      const runWithOverlayFallback = async (fn, { allowRefresh = false, refreshArgs = null } = {}) => {
        try {
          return await fn();
        } catch (err) {
          if (err?.code === 'CAPTURE_TIMEOUT') {
            await ctx.input(() => checkUiOverlays(adb, { allowDismiss: false }));
            const observed = err.diagnostics?.observed_requests;
            if (allowRefresh && refreshArgs && (!Array.isArray(observed) || observed.length === 0)) {
              return await runCapture(refreshArgs.nativeOp, refreshArgs.values, (control) => this.pullToRefresh(adb, control));
            }
          }
          throw err;
        }
      };

      if (operation === 'post.detail') {
        const postId = String(target.post_id).trim();
        const deepLink = `snssdk1128://aweme/detail/${postId}`;
        const result = await runWithOverlayFallback(() =>
          runCapture('detail', { aweme_id: postId }, (control) => this.openDeepLink(adb, deepLink, control)),
        );
        const item = projectDetailItem(result, { post_id: postId }, { allowedHosts });
        seen.add(postId);
        ctx.commit({ items: [item], checkpoint: makeCheckpoint(null) });
        await ctx.waitForDecision?.();
        return;
      }

      if (operation === 'profile.get') {
        const userId = String(target.user_id).trim();
        const values = profileQueryValues(userId);
        const result = await runWithOverlayFallback(
          () => runCapture('user_profile', values, (control) => openProfile(userId, control)),
          { allowRefresh: true, refreshArgs: { nativeOp: 'user_profile', values } },
        );
        const item = projectProfileItem(result, { user_id: userId }, { allowedHosts });
        seen.add(userId);
        ctx.commit({ items: [item], checkpoint: makeCheckpoint(null) });
        await ctx.waitForDecision?.();
        return;
      }

      if (operation === 'profile.posts') {
        const userId = String(target.user_id).trim();
        const baseValues = profileQueryValues(userId);
        const maxItems = Number(params.max_items) || 20;
        const maxPages = Math.max(1, Number(limits.max_pages) || 10);

        const firstValues = { ...baseValues, max_cursor: '0', include_profile: true };
        const firstResult = await runWithOverlayFallback(
          () => runCapture('user_posts', firstValues, (control) => openProfile(userId, control)),
          { allowRefresh: true, refreshArgs: { nativeOp: 'user_posts', values: firstValues } },
        );
        const firstCaptures = [firstResult, ...(firstResult.related_pages || [])];
        const firstProjected = projectProfilePostsItem({
          profileCapture: firstResult.related?.user_profile || null,
          postsCaptures: firstCaptures,
          target: { user_id: userId },
          pageNo: 1,
          allowedHosts,
        });
        for (const id of firstProjected.awemeIds) seen.add(id);
        let cursor = firstProjected.cursor;
        let hasMore = firstProjected.hasMore;
        ctx.commit({
          items: [{ key: firstProjected.key, value: firstProjected.value }],
          checkpoint: makeCheckpoint(cursor),
        });
        const firstDecision = await ctx.waitForDecision?.();
        if (firstDecision === 'stop' || firstDecision?.action === 'stop') return;

        let pageNo = 1;
        let noGrowth = 0;
        while (
          hasMore &&
          cursor !== null &&
          cursor !== undefined &&
          String(cursor) !== '' &&
          String(cursor) !== '0' &&
          seen.size < maxItems &&
          pageNo < maxPages
        ) {
          ctx.guard();
          pageNo++;
          const pageValues = { ...baseValues, max_cursor: String(cursor) };
          let nextResult;
          try {
            nextResult = await runCapture(
              'user_posts',
              pageValues,
              (control) => this.scrollNextPage(adb, control),
              Math.max(this.timeoutSeconds, 60),
            );
          } catch (err) {
            if (err?.code === 'PHONE_PAGE_RESPONSE_UNOBSERVED' || err?.code === 'CAPTURE_TIMEOUT') {
              await ctx.input(() => checkUiOverlays(adb, { allowDismiss: false }));
              break;
            }
            throw err;
          }
          const pageCaptures = [nextResult, ...(nextResult.related_pages || [])];
          const projected = projectProfilePostsItem({
            postsCaptures: pageCaptures,
            target: { user_id: userId },
            pageNo,
            allowedHosts,
          });
          const beforeSize = seen.size;
          for (const id of projected.awemeIds) seen.add(id);
          noGrowth = seen.size > beforeSize ? 0 : noGrowth + 1;
          cursor = projected.cursor;
          hasMore = projected.hasMore;
          ctx.commit({
            items: [{ key: projected.key, value: projected.value }],
            checkpoint: makeCheckpoint(cursor),
          });
          const decision = await ctx.waitForDecision?.();
          if (decision === 'stop' || decision?.action === 'stop') break;
          if (noGrowth >= 2) break;
        }
      }
    } catch (err) {
      failureCaught = err;
      if (stopsPhonePlatform(err?.code)) err.scope = 'platform';
      throw err;
    } finally {
      try {
        if (typeof this.gateway?.drain === 'function') await this.gateway.drain(claim.lease);
        const leaves = !!failureCaught && failureCaught.scope !== 'item';
        const keep = !!this.observer && !!sessionRef && !leaves && this.observer.alive(sessionRef.endpoint, sessionRef.pid);
        if (!keep) await this.observer?.close();
        try {
          await runtime.close({ keep });
        } finally {
          this.saveState(device.serial);
        }
        if (typeof this.gateway?.drain === 'function') await this.gateway.drain(claim.lease);
      } catch (cleanupErr) {
        if (typeof this.store?.quarantine === 'function') {
          this.store.quarantine(claim.device_id, 'RUNTIME_CLEANUP_FAILED');
        }
        if (failureCaught) {
          failureCaught.cleanup_codes = cleanupErr.cleanup_codes || [cleanupErr.code];
        } else {
          throw cleanupErr;
        }
      }
    }
  }

  // Stops only our passive observer process; never kills a Frida server owned by other apps.
  async close() {
    await this.observer?.close();
  }

  async finishCleanup(lease) {
    const deviceId = this.deviceId || lease?.device_id;
    const device = deviceId ? this.store.devices().find((d) => d.id === deviceId) : null;
    await this.observer?.close();
    if (!device?.serial) return;
    if (!this.runtimeState.forward && !this.runtimeState.ownedServer) {
      Object.assign(this.runtimeState, this.loadState(device.serial));
    }
    if (!this.runtimeState.forward && !this.runtimeState.ownedServer) return;
    const adb = this.transportFactory({
      gateway: this.gateway,
      store: this.store,
      claim: { device_id: device.id, lease },
      context: { guard: () => {} },
      cleanup: true,
      clipboardBrowser: this.clipboardBrowser,
    });
    const contract = this.loadContract();
    const runtime = this.createRuntime(adb, adb, contract);
    try {
      await runtime.close();
    } finally {
      this.saveState(device.serial);
    }
  }
}

module.exports = {
  DouyinPhoneAdapter,
  makeDouyinTransport,
  checkUiOverlays,
  profileDeepLink,
  DOUYIN_PACKAGE,
  DEFAULT_CONTRACT_PATH,
  PASSIVE_OPS,
};
