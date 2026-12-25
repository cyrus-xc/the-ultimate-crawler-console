'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/store');
const { LocalWorker } = require('../service/worker');
const { Pacer } = require('../service/pacer');
const { validateCommand } = require('../service/device_gateway');
const {
  phoneConfig,
  registerMultiPlatformPhones,
  createPhoneMultiplexer,
  normalizeDevicePlatforms,
  SUPPORTED_PHONE_OPS,
} = require('../service/phone_adapters');
const { DouyinPhoneAdapter } = require('../adapters/douyin-phone/consumer');
const { BiliPhoneAdapter } = require('../adapters/bili-phone/consumer');
const { gather } = require('../tools/watcher/checkup');

const REPO_ROOT = path.resolve(__dirname, '..');
const XHS_CONTRACT = path.resolve(REPO_ROOT, 'contracts/xhs-app-9.51.0.json');

function tempConfig(t, obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-multiplatform-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'phone-config.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return {
    CRAWLER_PHONE_ENABLED: '1',
    CRAWLER_PHONE_CONFIG_FILE: file,
  };
}

const baseRuntime = {
  python: 'python3',
  binary: '/tmp/frida-server',
  sha256: 'a'.repeat(64),
  contractPath: XHS_CONTRACT,
};

// Both phones as the live file has them. That file is not in git: in a worktree, and in the copy in which the fixer tests its
// drafts (tools/fixer/draft.js), one of the same shape stands in.
function bothPhones(t) {
  const file = path.resolve(REPO_ROOT, 'runtime/phone-config.json');
  if (fs.existsSync(file)) return { CRAWLER_PHONE_ENABLED: '1', CRAWLER_PHONE_CONFIG_FILE: file };
  const phone = { operations: ['search.posts', 'profile.get', 'profile.posts', 'post.detail', 'post.comments'], sorts: ['general', 'time_descending'], douyin_poi: true };
  return tempConfig(t, { ...baseRuntime, devices: [
    { ...phone, serial: 'c7dee0b3', ui_capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }] },
    { ...phone, serial: '7e9c701e', search_input: 'clipboard', clipboard_browser: 'com.android.browser' },
  ] });
}

// ---- 1. DeviceGateway Bilibili allowlist ----------------------------------------------------

test('DeviceGateway allows tv.danmaku.bili lifecycle commands and safe bilibili:// + web URLs', (t) => {
  const store = new Store();
  t.after(() => store.close());
  store.register({ id: 'android:p1', kind: 'android', serial: 'SERIAL1' });
  const device = store.devices()[0];

  // pm / dumpsys / monkey
  assert.ok(validateCommand(['shell', 'pm', 'list', 'packages', 'tv.danmaku.bili'], device).args[1].includes('tv.danmaku.bili'));
  assert.ok(validateCommand(['shell', 'pm', 'path', 'tv.danmaku.bili'], device).args[1].includes('tv.danmaku.bili'));
  assert.ok(validateCommand(['shell', 'dumpsys', 'package', 'tv.danmaku.bili'], device).args[1].includes('tv.danmaku.bili'));
  assert.ok(
    validateCommand(['shell', 'monkey', '-p', 'tv.danmaku.bili', '-c', 'android.intent.category.LAUNCHER', '1'], device).args[1].includes('tv.danmaku.bili'),
  );

  // Safe bilibili:// deep links & Bili web URLs
  const openBili = (url) =>
    validateCommand(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, '-p', 'tv.danmaku.bili'], device);
  for (const okUrl of [
    'bilibili://video/170001',
    'bilibili://video/BV1xx411c7mD',
    'bilibili://space/12345678',
    'bilibili://search?keyword=%E4%B8%8A%E6%B5%B7%E6%8E%A2%E5%BA%97',
    'bilibili://search/?keyword=shanghai',
    'bilibili://bangumi/play/ep123456',
    'bilibili://bangumi/play/ss78901',
    'https://www.bilibili.com/video/BV1xx411c7mD',
    'https://m.bilibili.com/space/12345678',
    'https://space.bilibili.com/12345678',
    'https://b23.tv/abc123',
    'http://bilibili.com/video/BV1xx411c7mD',
  ]) {
    const out = openBili(okUrl);
    assert.ok(out.args[1].includes(`'${okUrl}'`), `expected allowed URL: ${okUrl}`);
  }
});

test('DeviceGateway rejects unsafe bilibili:// deep links, query smuggling, and mismatched hosts/packages', (t) => {
  const store = new Store();
  t.after(() => store.close());
  store.register({ id: 'android:p1', kind: 'android', serial: 'SERIAL1' });
  const device = store.devices()[0];

  const openBili = (url) =>
    validateCommand(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, '-p', 'tv.danmaku.bili'], device);

  const badUrls = [
    'bilibili://webview?url=https://evil.test',
    'bilibili://browser?url=https://evil.test',
    'bilibili://video/BV1xx411c7mD?from=smuggle',
    'bilibili://video/BV1xx411c7mD#frag',
    'bilibili://video:80/170001',
    'bilibili://user:pass@video/170001',
    'bilibili://video/BVshort',
    'bilibili://video/170001/../space/1',
    'bilibili://space/notnumeric',
    'bilibili://space/123?tab=1',
    'bilibili://search',
    'bilibili://search?keyword=',
    'bilibili://search?keyword=%20',
    'bilibili://search?keyword=food&from=evil',
    'bilibili://search?keyword=a&keyword=b',
    'bilibili://search/extra?keyword=food',
    'bilibili://bangumi/play/av12345',
    'bilibili://bangumi/play/ep123?p=1',
    'https://evil.test/video/BV1xx411c7mD',
    'https://www.xiaohongshu.com/explore/' + 'a'.repeat(24),
    'https://user:pass@www.bilibili.com/video/BV1xx411c7mD',
    'https://www.bilibili.com:8443/video/BV1xx411c7mD',
  ];
  for (const url of badUrls) {
    assert.throws(() => openBili(url), { code: 'ADB_COMMAND_UNSUPPORTED' }, `expected rejected URL: ${url}`);
  }

  // bilibili:// scheme must not be accepted under another package
  assert.throws(
    () => validateCommand(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'bilibili://video/170001', '-p', 'com.xingin.xhs'], device),
    { code: 'ADB_COMMAND_UNSUPPORTED' },
  );
});

// ---- 2. Multi-platform phoneConfig validation -----------------------------------------------

test('phoneConfig accepts legacy config, declarative platforms, and live runtime/phone-config.json', (t) => {
  // Real runtime/phone-config.json loads cleanly with douyin_poi enabled on both phones
  const liveCfg = phoneConfig(bothPhones(t));
  assert.ok(liveCfg);
  const bySerial = new Map(liveCfg.devices.map((d) => [d.serial, d]));
  assert.equal(bySerial.get('c7dee0b3')?.douyin_poi, true);
  assert.equal(bySerial.get('7e9c701e')?.douyin_poi, true);

  // Pure declarative platforms config (no top-level operations) including built-in douyin & bili ops
  const declEnv = tempConfig(t, {
    ...baseRuntime,
    devices: [
      {
        serial: 'S1',
        platforms: {
          xiaohongshu: { operations: ['search.posts', 'profile.posts'], sorts: ['general', 'time_descending'] },
          douyin: { operations: ['place.posts', 'post.detail', 'profile.get', 'profile.posts'] },
          bili: { operations: ['post.detail', 'post.metrics', 'profile.get', 'profile.posts'] },
        },
        ui_capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }],
      },
    ],
  });
  const decl = phoneConfig(declEnv);
  assert.ok(decl.douyinContractPath.endsWith(path.join('contracts', 'douyin-app.json')));
  assert.ok(decl.biliContractPath.endsWith(path.join('contracts', 'bili-app.json')));
  const norm = normalizeDevicePlatforms(decl.devices[0]);
  assert.deepEqual(norm.platforms.xiaohongshu.operations, ['search.posts', 'profile.posts']);
  assert.deepEqual(norm.platforms.douyin.operations, ['place.posts', 'post.detail', 'profile.get', 'profile.posts']);
  assert.deepEqual(norm.platforms.bili.operations, ['post.detail', 'post.metrics', 'profile.get', 'profile.posts']);
  assert.equal(norm.ui_capabilities.length, 1);

  assert.deepEqual(SUPPORTED_PHONE_OPS.douyin, ['place.posts', 'post.detail', 'profile.get', 'profile.posts']);
  assert.deepEqual(SUPPORTED_PHONE_OPS.bili, ['post.detail', 'post.metrics', 'profile.get', 'profile.posts']);

  // Hybrid legacy + declarative merges cleanly without duplicates
  const merged = normalizeDevicePlatforms({
    serial: 'S2',
    operations: ['post.detail'],
    douyin_poi: true,
    platforms: {
      xiaohongshu: { operations: ['post.detail', 'profile.get'] },
      douyin: { operations: ['place.posts', 'post.detail', 'profile.get'] },
      bili: { operations: ['post.detail', 'profile.get'] },
    },
  });
  assert.deepEqual(merged.platforms.xiaohongshu.operations, ['post.detail', 'profile.get']);
  assert.deepEqual(merged.platforms.douyin.operations, ['place.posts', 'post.detail', 'profile.get']);
  assert.deepEqual(merged.platforms.bili.operations, ['post.detail', 'profile.get']);
});

test('phoneConfig rejects unimplemented platform operations unless verified extraPlatformOps are supplied', (t) => {
  const invalidConfigs = [
    // Unimplemented Douyin phone op
    { ...baseRuntime, devices: [{ serial: 'S1', platforms: { douyin: { operations: ['search.posts'] } } }] },
    // Unimplemented Bili phone op
    { ...baseRuntime, devices: [{ serial: 'S1', platforms: { bili: { operations: ['search.posts'] } } }] },
    // Valid platform with no built-in phone adapter
    { ...baseRuntime, devices: [{ serial: 'S1', platforms: { tiktok: { operations: ['post.detail'] } } }] },
    // Unknown platform
    { ...baseRuntime, devices: [{ serial: 'S1', platforms: { notaplatform: { operations: ['post.detail'] } } }] },
    // Empty platforms object with no legacy operations
    { ...baseRuntime, devices: [{ serial: 'S1', platforms: {} }] },
    // Non-boolean douyin_poi
    { ...baseRuntime, devices: [{ serial: 'S1', operations: ['post.detail'], douyin_poi: 'yes' }] },
  ];
  for (const cfg of invalidConfigs) {
    assert.throws(() => phoneConfig(tempConfig(t, cfg)), { code: 'INVALID_PHONE_CAPABILITIES' });
  }
  assert.throws(
    () => phoneConfig(tempConfig(t, { ...baseRuntime, douyinContractPath: '', devices: [{ serial: 'S1', operations: ['post.detail'] }] })),
    { code: 'INVALID_PHONE_RUNTIME_CONFIG' },
  );
  assert.throws(
    () => phoneConfig(tempConfig(t, { ...baseRuntime, biliContractPath: '', devices: [{ serial: 'S1', operations: ['post.detail'] }] })),
    { code: 'INVALID_PHONE_RUNTIME_CONFIG' },
  );

  // With verified extraPlatformOps supplied, declared ops pass while unverified ops still fail
  const extraEnv = tempConfig(t, {
    ...baseRuntime,
    devices: [
      {
        serial: 'S1',
        platforms: {
          xiaohongshu: { operations: ['profile.posts'] },
          douyin: { operations: ['place.posts', 'post.detail'] },
          bili: { operations: ['post.detail', 'post.metrics'] },
          tiktok: { operations: ['post.detail', 'search.posts'] },
        },
      },
    ],
  });
  assert.throws(() => phoneConfig(extraEnv), { code: 'INVALID_PHONE_CAPABILITIES' });
  const loaded = phoneConfig(extraEnv, { extraPlatformOps: { tiktok: ['post.detail', 'search.posts'] } });
  assert.equal(loaded.devices[0].serial, 'S1');
  assert.throws(
    () => phoneConfig(extraEnv, { extraPlatformOps: { tiktok: ['post.detail'] } }),
    { code: 'INVALID_PHONE_CAPABILITIES' },
  );
});

// ---- 3. Phone multiplexer routing, metadata, cleanup & close --------------------------------

test('createPhoneMultiplexer dispatches xhs, douyin, bili, android-ui, and extraPlatforms while preserving hooks', async () => {
  const calls = [];
  const makeStub = (name, extra = {}) => ({
    version: `${name}-v1`,
    execute: async (ctx) => {
      calls.push([name, ctx.claim.payload.platform, ctx.claim.payload.operation]);
      return { handledBy: name };
    },
    finishCleanup: async (lease) => calls.push([`${name}:cleanup`, lease]),
    close: async () => calls.push([`${name}:close`]),
    ...extra,
  });

  const xhs = makeStub('xhs', {
    textInput: false,
    activity: async (route, body) => {
      calls.push(['xhs:activity', route, body]);
      return { ok: true };
    },
  });
  const douyin = makeStub('douyin');
  const bili = makeStub('bili');
  const utility = makeStub('utility');
  const tiktok = makeStub('tiktok');

  const mux = createPhoneMultiplexer({ xhs, douyin, bili, utility, extraPlatforms: { tiktok }, activityEnabled: true });
  assert.equal(mux.phoneMultiplex, true);
  assert.equal(mux.textInput, false);
  assert.deepEqual(mux.platforms, ['xiaohongshu', 'douyin', 'bili', 'tiktok']);
  assert.equal(typeof mux.activity, 'function');

  await mux.execute({ claim: { payload: { platform: 'xiaohongshu', operation: 'profile.posts', params: {} } } });
  await mux.execute({ claim: { payload: { platform: 'douyin', operation: 'post.detail', params: {} } } });
  await mux.execute({ claim: { payload: { platform: 'bili', operation: 'post.detail', params: {} } } });
  await mux.execute({ claim: { payload: { platform: 'bili', operation: 'post.metrics', params: {} } } });
  await mux.execute({ claim: { payload: { platform: 'tiktok', operation: 'post.detail', params: {} } } });
  await mux.execute({ claim: { payload: { platform: 'xiaohongshu', operation: 'place.search', params: {} } } });
  await mux.execute({
    claim: { payload: { platform: 'xiaohongshu', operation: 'post.detail', params: { native_request: { representation: 'ui_identity' } } } },
  });
  await mux.execute({
    claim: { payload: { platform: 'xiaohongshu', operation: 'place.posts', params: { native_request: { kind: 'location_page' } } } },
  });
  await mux.activity('/follow', { user_id: 'u1' });
  await mux.finishCleanup('lease-1');
  await mux.close();

  assert.deepEqual(calls, [
    ['xhs', 'xiaohongshu', 'profile.posts'],
    ['douyin', 'douyin', 'post.detail'],
    ['bili', 'bili', 'post.detail'],
    ['bili', 'bili', 'post.metrics'],
    ['tiktok', 'tiktok', 'post.detail'],
    ['utility', 'xiaohongshu', 'place.search'],
    ['utility', 'xiaohongshu', 'post.detail'],
    ['utility', 'xiaohongshu', 'place.posts'],
    ['xhs:activity', '/follow', { user_id: 'u1' }],
    ['xhs:cleanup', 'lease-1'],
    ['douyin:cleanup', 'lease-1'],
    ['bili:cleanup', 'lease-1'],
    ['utility:cleanup', 'lease-1'],
    ['tiktok:cleanup', 'lease-1'],
    ['xhs:close'],
    ['douyin:close'],
    ['bili:close'],
    ['utility:close'],
    ['tiktok:close'],
  ]);

  // Backward compatibility: passing bili via extraPlatforms still works
  const legacyMux = createPhoneMultiplexer({ xhs, douyin, extraPlatforms: { bili }, activityEnabled: false });
  assert.deepEqual(legacyMux.platforms, ['xiaohongshu', 'douyin', 'bili']);
  assert.equal(legacyMux.activity, undefined);
  await legacyMux.execute({ claim: { payload: { platform: 'bili', operation: 'profile.get', params: {} } } });

  // Missing bili throws UNSUPPORTED_OPERATION
  const muxNoBili = createPhoneMultiplexer({ xhs, douyin, activityEnabled: false });
  assert.throws(
    () => muxNoBili.execute({ claim: { payload: { platform: 'bili', operation: 'post.detail', params: {} } } }),
    { code: 'UNSUPPORTED_OPERATION' },
  );
});

// ---- 4. Store multi-platform dispatch, shared pacing/brake state & checkup cleanliness ------

test('registerMultiPlatformPhones registers built-in xhs + douyin + bili ops on one device_id sharing one pacing/brake state', async (t) => {
  let now = Date.UTC(2026, 11, 25, 6, 0, 0); // 14:00 CST
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());

  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [] });
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [] });

  const handled = [];
  const factoryOpts = { douyin: [], bili: [] };
  const makeFactory = (tag) => (opts) => {
    if (factoryOpts[tag]) factoryOpts[tag].push(opts);
    return {
      version: `${tag}-mock-v1`,
      textInput: true,
      execute: async (ctx) => {
        handled.push([ctx.claim.device_id, tag, ctx.claim.payload.platform, ctx.claim.payload.operation]);
        ctx.commit({
          items: [{ key: `${tag}:${ctx.claim.payload.operation}:item`, value: { phase: 'result', data: { ok: true, by: tag }, observed_at: new Date(now).toISOString() } }],
          checkpoint: { binding: ctx.resume.binding, device_id: ctx.claim.device_id },
        });
      },
      finishCleanup: async () => {},
      close: async () => {},
    };
  };

  const adapters = new Map();
  const gateway = { drain: async () => {} };
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-mp-state-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const config = {
    ...baseRuntime,
    devices: [
      {
        serial: '7e9c701e',
        clipboard_browser: 'com.android.browser',
        platforms: {
          xiaohongshu: { operations: ['profile.posts'] },
          douyin: { operations: ['place.posts', 'post.detail', 'profile.get', 'profile.posts'] },
          bili: { operations: ['post.detail', 'post.metrics', 'profile.get', 'profile.posts'] },
        },
        ui_capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }],
      },
      {
        serial: 'c7dee0b3',
        operations: ['profile.posts'],
        douyin_poi: true,
      },
    ],
  };

  store.coalesceRegistrations(() => {
    registerMultiPlatformPhones({
      store,
      gateway,
      adapters,
      config,
      stateDir,
      adapterFactories: { xhs: makeFactory('xhs'), douyin: makeFactory('douyin'), bili: makeFactory('bili'), utility: makeFactory('utility') },
      phoneActivity: (id) => id === 'android:7e9c701e',
    });
  });

  // Verify Frida runtime options forwarded to Douyin and Bili factories
  assert.equal(factoryOpts.douyin[0].python, baseRuntime.python);
  assert.equal(factoryOpts.douyin[0].binary, baseRuntime.binary);
  assert.equal(factoryOpts.douyin[0].sha256, baseRuntime.sha256);
  assert.equal(factoryOpts.douyin[0].stateDir, stateDir);
  assert.equal(factoryOpts.douyin[0].clipboardBrowser, 'com.android.browser');
  assert.ok(factoryOpts.douyin[0].contractPath.endsWith(path.join('contracts', 'douyin-app.json')));

  assert.equal(factoryOpts.bili[0].python, baseRuntime.python);
  assert.equal(factoryOpts.bili[0].binary, baseRuntime.binary);
  assert.equal(factoryOpts.bili[0].sha256, baseRuntime.sha256);
  assert.equal(factoryOpts.bili[0].stateDir, stateDir);
  assert.ok(factoryOpts.bili[0].contractPath.endsWith(path.join('contracts', 'bili-app.json')));
  assert.deepEqual(factoryOpts.bili[0].verifiedOperations, ['post.detail', 'post.metrics', 'profile.get', 'profile.posts']);

  const redmi = store.devices().find((d) => d.id === 'android:7e9c701e');
  const oppo = store.devices().find((d) => d.id === 'android:c7dee0b3');
  assert.equal(adapters.get('android:7e9c701e').phoneMultiplex, true);
  assert.equal(adapters.get('android:c7dee0b3').phoneMultiplex, true);
  assert.deepEqual(adapters.get('android:7e9c701e').platforms, ['xiaohongshu', 'douyin', 'bili']);
  assert.equal(redmi.capabilities.length, 10);
  assert.equal(oppo.capabilities.length, 2);

  // Coalesced registration wrote exactly one additional device.registered event per device (1 initial + 1 multi-platform)
  for (const id of ['android:7e9c701e', 'android:c7dee0b3']) {
    const regEvents = store.db
      .prepare("SELECT count(*) n FROM events WHERE type='device.registered' AND json_extract(payload,'$.device_id')=?")
      .get(id).n;
    assert.equal(regEvents, 2);
  }

  // Dispatch across XHS, all 4 Douyin ops, all 4 Bili ops, and android-ui on the SAME device_id sharing ONE pacer row
  const pacer = new Pacer(
    store,
    {
      android: {
        daily_cap: 100,
        gap_s: { median: 5, sigma: 0.1, min: 5, max: 6 },
        burst: [20, 30],
        break_s: [60, 120],
        start_stagger_s: [0, 0],
      },
      web: { daily_cap: 100, gap_s: { median: 5, sigma: 0.1, min: 5, max: 6 }, burst: [20, 30], break_s: [60, 120], start_stagger_s: [0, 0] },
      brake: { codes: ['VERIFICATION_REQUIRED'], first_hours: [6, 12], repeat_hours: [18, 24], repeat_window_h: 24 },
    },
    { now: () => now, random: () => 0.5 },
  );

  const worker = new LocalWorker(store, adapters, { heartbeatMs: 10, pacer });
  t.after(() => worker.close());

  const routing = { device_ids: ['android:7e9c701e'], kinds: ['android'] };
  const reqs = [
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-xhs', platform: 'xiaohongshu', operation: 'profile.posts', targets: [{ user_id: 'u1' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-dy-poi', platform: 'douyin', operation: 'place.posts', targets: [{ place_id: 'shop1' }], params: { locator: { names: ['Shop One'] } }, routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-dy-det', platform: 'douyin', operation: 'post.detail', targets: [{ post_id: '7711030097416049594' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-dy-prof', platform: 'douyin', operation: 'profile.get', targets: [{ user_id: 'MS4wLjABAAAAtestuser123' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-dy-posts', platform: 'douyin', operation: 'profile.posts', targets: [{ user_id: 'MS4wLjABAAAAtestuser123' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-bili-det', platform: 'bili', operation: 'post.detail', targets: [{ post_id: 'BV1xECTzxEiS' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-bili-met', platform: 'bili', operation: 'post.metrics', targets: [{ post_id: 'BV1xECTzxEiS' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-bili-prof', platform: 'bili', operation: 'profile.get', targets: [{ user_id: '273831140' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-bili-posts', platform: 'bili', operation: 'profile.posts', targets: [{ user_id: '273831140' }], routing }),
    store.submit({ schema_version: 'crawler.request.v1', idempotency_key: 'mp-ui', platform: 'xiaohongshu', operation: 'post.detail', targets: [{ post_id: 'a'.repeat(24) }], params: { native_request: { representation: 'ui_identity' } }, routing }),
  ];

  for (const r of reqs) {
    worker.dispatch();
    await Promise.all(worker.active.values());
    assert.equal(store.request(r.id).state, 'succeeded');
    now += 15000; // advance past gap floor for next op on same device
  }

  assert.deepEqual(handled, [
    ['android:7e9c701e', 'xhs', 'xiaohongshu', 'profile.posts'],
    ['android:7e9c701e', 'douyin', 'douyin', 'place.posts'],
    ['android:7e9c701e', 'douyin', 'douyin', 'post.detail'],
    ['android:7e9c701e', 'douyin', 'douyin', 'profile.get'],
    ['android:7e9c701e', 'douyin', 'douyin', 'profile.posts'],
    ['android:7e9c701e', 'bili', 'bili', 'post.detail'],
    ['android:7e9c701e', 'bili', 'bili', 'post.metrics'],
    ['android:7e9c701e', 'bili', 'bili', 'profile.get'],
    ['android:7e9c701e', 'bili', 'bili', 'profile.posts'],
    ['android:7e9c701e', 'utility', 'xiaohongshu', 'post.detail'],
  ]);

  // Single device_pacing row accumulates all 10 multi-platform ops on android:7e9c701e
  const pacingRows = store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').all('android:7e9c701e');
  assert.equal(pacingRows.length, 1);
  assert.equal(pacingRows[0].count, 10);

  // Braking android:7e9c701e gates ALL platforms on that device_id (shared brake granularity)
  pacer.finished('android:7e9c701e', 'VERIFICATION_REQUIRED', now, 'post.detail');
  assert.equal(pacer.ready('android:7e9c701e', now + 60000), false);
  assert.equal(pacer.view('android:7e9c701e', now + 60000).state, 'brake');
});

test('service/main.js automatically instantiates real DouyinPhoneAdapter and BiliPhoneAdapter with Frida runtime config', async (t) => {
  const { start } = require('../service/main');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-mp-main-'));
  const p = (name) => path.join(root, name);
  fs.writeFileSync(p('token'), 'synthetic-fleet-credential-not-real-1234567890');
  fs.writeFileSync(p('frida'), 'x');
  fs.writeFileSync(
    p('adb'),
    `#!${process.execPath}\nif(process.argv[2]!=='devices')process.exit(2);process.stdout.write('List of devices attached\\n7e9c701e device model:test\\n');\n`,
    { mode: 0o700 },
  );
  fs.writeFileSync(
    p('phones.json'),
    JSON.stringify({
      python: 'python3',
      binary: p('frida'),
      sha256: 'a'.repeat(64),
      devices: [
        {
          serial: '7e9c701e',
          operations: ['profile.get', 'post.detail'],
          douyin_poi: true,
          clipboard_browser: 'com.android.browser',
          platforms: {
            douyin: { operations: ['post.detail', 'profile.get', 'profile.posts'] },
            bili: { operations: ['post.detail', 'post.metrics', 'profile.get', 'profile.posts'] },
          },
        },
      ],
    }),
  );

  const service = await start({
    listen: false,
    env: {
      PATH: process.env.PATH,
      CRAWLER_RUNTIME_DIR: root,
      CRAWLER_SERVICE_TOKEN_FILE: p('token'),
      ADB_PATH: p('adb'),
      CRAWLER_DEVICE_GATEWAY_ENABLED: 'true',
      CRAWLER_LEGACY_ANDROID_LOCK_DIR: p('locks'),
      CRAWLER_PHONE_ENABLED: '1',
      CRAWLER_PHONE_CONFIG_FILE: p('phones.json'),
      CRAWLER_PHONE_WARMUP: '0',
      CRAWLER_WEB_ACTIVITY: '0',
      XHS_RAW_EVIDENCE_ROOT: p('evidence'),
      XHS_RAW_EVIDENCE_MOUNT: '',
      ENABLE_LLM_NETWORK: '0',
      ENABLE_TIKHUB_NETWORK: '0',
    },
  });
  t.after(async () => {
    await service.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mux = service.scheduler.worker.adapters.get('android:7e9c701e');
  assert.ok(mux?.phoneMultiplex);
  assert.deepEqual(mux.platforms, ['xiaohongshu', 'douyin', 'bili']);

  const dy = mux.adapters.douyin;
  assert.ok(dy instanceof DouyinPhoneAdapter);
  assert.equal(dy.deviceId, 'android:7e9c701e');
  assert.equal(dy.python, 'python3');
  assert.equal(dy.binary, p('frida'));
  assert.equal(dy.sha256, 'a'.repeat(64));
  assert.equal(dy.stateDir, root);
  assert.equal(dy.clipboardBrowser, 'com.android.browser');
  assert.ok(dy.contractPath.endsWith(path.join('contracts', 'douyin-app.json')));

  const bili = mux.adapters.bili;
  assert.ok(bili instanceof BiliPhoneAdapter);
  assert.equal(bili.deviceId, 'android:7e9c701e');
  assert.equal(bili.python, 'python3');
  assert.equal(bili.binary, p('frida'));
  assert.equal(bili.sha256, 'a'.repeat(64));
  assert.equal(bili.stateFile, path.join(root, 'bili-phone-runtime-7e9c701e.json'));
  assert.ok(bili.contractPath.endsWith(path.join('contracts', 'bili-app.json')));
  assert.deepEqual([...bili.verifiedOperations], ['post.detail', 'post.metrics', 'profile.get', 'profile.posts']);

  const dev = service.store.devices().find((d) => d.id === 'android:7e9c701e');
  const capKeys = dev.capabilities.map((c) => `${c.platform}:${c.operation}`);
  for (const expected of [
    'xiaohongshu:profile.get',
    'xiaohongshu:post.detail',
    'douyin:place.posts',
    'douyin:post.detail',
    'douyin:profile.get',
    'douyin:profile.posts',
    'bili:post.detail',
    'bili:post.metrics',
    'bili:profile.get',
    'bili:profile.posts',
  ]) {
    assert.ok(capKeys.includes(expected), `missing capability ${expected}`);
  }
});

test('registering Douyin and Bilibili alongside XHS on both Android phones creates zero spurious checkup faults or auth alerts', (t) => {
  const now = Date.UTC(2026, 11, 25, 6, 0, 0);
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());

  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [] });
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [] });

  const liveCfg = phoneConfig(bothPhones(t));
  const withBili = {
    ...liveCfg,
    devices: liveCfg.devices.map((d) => ({
      ...d,
      platforms: {
        ...(d.platforms || {}),
        douyin: { operations: ['place.posts', 'post.detail', 'profile.get', 'profile.posts'] },
        bili: { operations: ['post.detail', 'post.metrics', 'profile.get', 'profile.posts'] },
      },
    })),
  };
  const adapters = new Map();
  const stub = () => ({ version: 'stub', execute: async () => {}, close: async () => {} });
  store.coalesceRegistrations(() => {
    registerMultiPlatformPhones({
      store,
      gateway: { drain: async () => {} },
      adapters,
      config: withBili,
      adapterFactories: { xhs: stub, douyin: stub, bili: stub, utility: stub },
    });
  });

  // Both phones have XHS + Douyin + Bilibili accounts seeded as 'unknown'
  const accs = store.accounts();
  for (const id of ['android:c7dee0b3', 'android:7e9c701e']) {
    for (const plat of ['xiaohongshu', 'douyin', 'bili']) {
      assert.ok(accs.some((a) => a.device_id === id && a.platform === plat && a.auth_state === 'unknown'), `missing ${id} ${plat}`);
    }
  }

  // Watcher checkup gather() reports zero spurious auth/fault alerts
  const facts = gather(store.db, { now, from: now - 3 * 3600e3, units: [] });
  assert.deepEqual(
    facts.findings.filter((f) => ['device_auth_fault', 'account_auth', 'xhs_android_exhausted'].includes(f.kind)),
    [],
  );
});
