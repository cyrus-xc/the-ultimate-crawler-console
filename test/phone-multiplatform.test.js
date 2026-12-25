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
} = require('../service/phone_adapters');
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

  // Pure declarative platforms config (no top-level operations)
  const declEnv = tempConfig(t, {
    ...baseRuntime,
    devices: [
      {
        serial: 'S1',
        platforms: {
          xiaohongshu: { operations: ['search.posts', 'profile.posts'], sorts: ['general', 'time_descending'] },
          douyin: { operations: ['place.posts'] },
        },
        ui_capabilities: [{ platform: 'xiaohongshu', operation: 'post.detail' }],
      },
    ],
  });
  const decl = phoneConfig(declEnv);
  const norm = normalizeDevicePlatforms(decl.devices[0]);
  assert.deepEqual(norm.platforms.xiaohongshu.operations, ['search.posts', 'profile.posts']);
  assert.deepEqual(norm.platforms.douyin.operations, ['place.posts']);
  assert.equal(norm.ui_capabilities.length, 1);

  // Hybrid legacy + declarative merges cleanly without duplicates
  const merged = normalizeDevicePlatforms({
    serial: 'S2',
    operations: ['post.detail'],
    douyin_poi: true,
    platforms: {
      xiaohongshu: { operations: ['post.detail', 'profile.get'] },
      douyin: { operations: ['place.posts'] },
    },
  });
  assert.deepEqual(merged.platforms.xiaohongshu.operations, ['post.detail', 'profile.get']);
  assert.deepEqual(merged.platforms.douyin.operations, ['place.posts']);
});

test('phoneConfig rejects unimplemented platform operations unless verified extraPlatformOps are supplied', (t) => {
  const invalidConfigs = [
    // Unimplemented Douyin phone op
    { ...baseRuntime, devices: [{ serial: 'S1', platforms: { douyin: { operations: ['profile.posts'] } } }] },
    // Bili configured without an installed bili adapter factory/ops
    { ...baseRuntime, devices: [{ serial: 'S1', platforms: { bili: { operations: ['post.detail'] } } }] },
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

  // With verified bili extraPlatformOps supplied, declared ops pass while unverified ops still fail
  const biliEnv = tempConfig(t, {
    ...baseRuntime,
    devices: [
      {
        serial: 'S1',
        platforms: {
          xiaohongshu: { operations: ['profile.posts'] },
          douyin: { operations: ['place.posts'] },
          bili: { operations: ['post.detail', 'search.posts'] },
        },
      },
    ],
  });
  assert.throws(() => phoneConfig(biliEnv), { code: 'INVALID_PHONE_CAPABILITIES' });
  const loaded = phoneConfig(biliEnv, { extraPlatformOps: { bili: ['post.detail', 'search.posts'] } });
  assert.equal(loaded.devices[0].serial, 'S1');
  assert.throws(
    () => phoneConfig(biliEnv, { extraPlatformOps: { bili: ['post.detail'] } }),
    { code: 'INVALID_PHONE_CAPABILITIES' },
  );
});

// ---- 3. Phone multiplexer routing, metadata, cleanup & close --------------------------------

test('createPhoneMultiplexer dispatches xhs, douyin, android-ui, and extraPlatforms (bili) while preserving hooks', async () => {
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
  const utility = makeStub('utility');
  const bili = makeStub('bili');

  const mux = createPhoneMultiplexer({ xhs, douyin, utility, extraPlatforms: { bili }, activityEnabled: true });
  assert.equal(mux.phoneMultiplex, true);
  assert.equal(mux.textInput, false);
  assert.deepEqual(mux.platforms, ['xiaohongshu', 'douyin', 'bili']);
  assert.equal(typeof mux.activity, 'function');

  await mux.execute({ claim: { payload: { platform: 'xiaohongshu', operation: 'profile.posts', params: {} } } });
  await mux.execute({ claim: { payload: { platform: 'douyin', operation: 'place.posts', params: {} } } });
  await mux.execute({ claim: { payload: { platform: 'bili', operation: 'post.detail', params: {} } } });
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
    ['douyin', 'douyin', 'place.posts'],
    ['bili', 'bili', 'post.detail'],
    ['utility', 'xiaohongshu', 'place.search'],
    ['utility', 'xiaohongshu', 'post.detail'],
    ['utility', 'xiaohongshu', 'place.posts'],
    ['xhs:activity', '/follow', { user_id: 'u1' }],
    ['xhs:cleanup', 'lease-1'],
    ['douyin:cleanup', 'lease-1'],
    ['utility:cleanup', 'lease-1'],
    ['bili:cleanup', 'lease-1'],
    ['xhs:close'],
    ['douyin:close'],
    ['utility:close'],
    ['bili:close'],
  ]);

  // Activity disabled hides activity hook; unknown platform throws UNSUPPORTED_OPERATION
  const muxNoAct = createPhoneMultiplexer({ xhs, douyin, activityEnabled: false });
  assert.equal(muxNoAct.activity, undefined);
  assert.throws(
    () => muxNoAct.execute({ claim: { payload: { platform: 'bili', operation: 'post.detail', params: {} } } }),
    { code: 'UNSUPPORTED_OPERATION' },
  );
});

// ---- 4. Store multi-platform dispatch, shared pacing/brake state & checkup cleanliness ------

test('registerMultiPlatformPhones registers xhs + douyin + mock bili on one device_id sharing one pacing/brake state', async (t) => {
  let now = Date.UTC(2026, 11, 25, 6, 0, 0); // 14:00 CST
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());

  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [] });
  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [] });

  const handled = [];
  const makeFactory = (tag) => () => ({
    version: `${tag}-mock-v1`,
    textInput: true,
    execute: async (ctx) => {
      handled.push([ctx.claim.device_id, tag, ctx.claim.payload.platform, ctx.claim.payload.operation]);
      ctx.commit({
        items: [{ key: `${tag}:item`, value: { phase: 'result', data: { ok: true, by: tag }, observed_at: new Date(now).toISOString() } }],
        checkpoint: { binding: ctx.resume.binding, device_id: ctx.claim.device_id },
      });
    },
    finishCleanup: async () => {},
    close: async () => {},
  });

  const adapters = new Map();
  const gateway = { drain: async () => {} };
  const config = {
    ...baseRuntime,
    devices: [
      {
        serial: '7e9c701e',
        platforms: {
          xiaohongshu: { operations: ['profile.posts'] },
          douyin: { operations: ['place.posts'] },
          bili: { operations: ['post.detail'] },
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
      extraPlatforms: { bili: { operations: ['post.detail'], create: makeFactory('bili') } },
      adapterFactories: { xhs: makeFactory('xhs'), douyin: makeFactory('douyin'), utility: makeFactory('utility') },
      phoneActivity: (id) => id === 'android:7e9c701e',
    });
  });

  const redmi = store.devices().find((d) => d.id === 'android:7e9c701e');
  const oppo = store.devices().find((d) => d.id === 'android:c7dee0b3');
  assert.equal(adapters.get('android:7e9c701e').phoneMultiplex, true);
  assert.equal(adapters.get('android:c7dee0b3').phoneMultiplex, true);
  assert.equal(redmi.capabilities.length, 4);
  assert.equal(oppo.capabilities.length, 2);

  // Coalesced registration wrote exactly one additional device.registered event per device (1 initial + 1 multi-platform)
  for (const id of ['android:7e9c701e', 'android:c7dee0b3']) {
    const regEvents = store.db
      .prepare("SELECT count(*) n FROM events WHERE type='device.registered' AND json_extract(payload,'$.device_id')=?")
      .get(id).n;
    assert.equal(regEvents, 2);
  }

  // Dispatch across XHS, Douyin, Bili, and android-ui on the SAME device_id sharing ONE pacer row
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

  const reqs = [
    store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: 'mp-xhs',
      platform: 'xiaohongshu',
      operation: 'profile.posts',
      targets: [{ user_id: 'u1' }],
      routing: { device_ids: ['android:7e9c701e'], kinds: ['android'] },
    }),
    store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: 'mp-dy',
      platform: 'douyin',
      operation: 'place.posts',
      targets: [{ place_id: 'shop1' }],
      params: { locator: { names: ['Shop One'] } },
      routing: { device_ids: ['android:7e9c701e'], kinds: ['android'] },
    }),
    store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: 'mp-bili',
      platform: 'bili',
      operation: 'post.detail',
      targets: [{ post_id: 'BV1xx411c7mD' }],
      routing: { device_ids: ['android:7e9c701e'], kinds: ['android'] },
    }),
    store.submit({
      schema_version: 'crawler.request.v1',
      idempotency_key: 'mp-ui',
      platform: 'xiaohongshu',
      operation: 'post.detail',
      targets: [{ post_id: 'a'.repeat(24) }],
      params: { native_request: { representation: 'ui_identity' } },
      routing: { device_ids: ['android:7e9c701e'], kinds: ['android'] },
    }),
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
    ['android:7e9c701e', 'bili', 'bili', 'post.detail'],
    ['android:7e9c701e', 'utility', 'xiaohongshu', 'post.detail'],
  ]);

  // Single device_pacing row accumulates all 4 multi-platform ops on android:7e9c701e
  const pacingRows = store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').all('android:7e9c701e');
  assert.equal(pacingRows.length, 1);
  assert.equal(pacingRows[0].count, 4);

  // Braking android:7e9c701e gates ALL platforms on that device_id (shared brake granularity)
  pacer.finished('android:7e9c701e', 'VERIFICATION_REQUIRED', now, 'post.detail');
  assert.equal(pacer.ready('android:7e9c701e', now + 60000), false);
  assert.equal(pacer.view('android:7e9c701e', now + 60000).state, 'brake');
});

test('registering Douyin alongside XHS on both Android phones creates zero spurious checkup faults or auth alerts', (t) => {
  const now = Date.UTC(2026, 11, 25, 6, 0, 0);
  const store = new Store(':memory:', { now: () => now });
  t.after(() => store.close());

  store.register({ id: 'android:c7dee0b3', kind: 'android', serial: 'c7dee0b3', capabilities: [] });
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', capabilities: [] });

  const liveCfg = phoneConfig(bothPhones(t));
  const adapters = new Map();
  const stub = () => ({ version: 'stub', execute: async () => {}, close: async () => {} });
  store.coalesceRegistrations(() => {
    registerMultiPlatformPhones({
      store,
      gateway: { drain: async () => {} },
      adapters,
      config: liveCfg,
      adapterFactories: { xhs: stub, douyin: stub, utility: stub },
    });
  });

  // Both phones have XHS + Douyin accounts seeded as 'unknown'
  const accs = store.accounts();
  assert.ok(accs.some((a) => a.device_id === 'android:c7dee0b3' && a.platform === 'douyin' && a.auth_state === 'unknown'));
  assert.ok(accs.some((a) => a.device_id === 'android:7e9c701e' && a.platform === 'douyin' && a.auth_state === 'unknown'));

  // Watcher checkup gather() reports zero spurious auth/fault alerts
  const facts = gather(store.db, { now, from: now - 3 * 3600e3, units: [] });
  assert.deepEqual(
    facts.findings.filter((f) => ['device_auth_fault', 'account_auth', 'xhs_android_exhausted'].includes(f.kind)),
    [],
  );
});
