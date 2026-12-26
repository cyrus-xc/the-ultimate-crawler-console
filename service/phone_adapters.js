'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { PhoneConsumer, NATIVE } = require('../adapters/xhs-phone/consumer');
const { resolvePhoneObserverMode } = require('../adapters/xhs-phone/observer_mode');
const { SORT_LABELS } = require('../adapters/xhs-phone/navigation');
const { PLATFORMS, OPERATIONS } = require('./contract');

const fail = (code) => Object.assign(Error(code), { code });
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const DEFAULT_XHS_CONTRACT = path.resolve(__dirname, '../contracts/xhs-app-9.51.0.json');
const DEFAULT_DOUYIN_CONTRACT = path.resolve(__dirname, '../contracts/douyin-app.json');
const DEFAULT_BILI_CONTRACT = path.resolve(__dirname, '../contracts/bili-app.json');

// Operations actually implemented by built-in phone adapters. Discovery or config
// alone never advertises an unimplemented platform/operation.
const SUPPORTED_PHONE_OPS = Object.freeze({
  xiaohongshu: Object.freeze(Object.keys(NATIVE)),
  douyin: Object.freeze(['place.posts', 'post.detail', 'profile.get', 'profile.posts']),
  bili: Object.freeze(['post.detail', 'post.metrics', 'profile.get', 'profile.posts']),
});

// A deployment-owned file lists serials and their actually verified operations.
// Discovery alone does not advertise an unverified collector capability.
function uiCapabilities(device) {
  const requested =
    device.ui_capabilities ??
    (device.ui_helpers === true
      ? [
          { platform: 'xiaohongshu', operation: 'place.search' },
          { platform: 'xiaohongshu', operation: 'post.detail' },
          { platform: 'douyin', operation: 'post.detail' },
        ]
      : []);
  if (
    !Array.isArray(requested) ||
    requested.some(
      (c) =>
        !c ||
        !['xiaohongshu', 'douyin'].includes(c.platform) ||
        !['post.detail', 'place.search', 'place.posts'].includes(c.operation) ||
        (['place.search', 'place.posts'].includes(c.operation) && c.platform !== 'xiaohongshu'),
    )
  ) {
    throw fail('INVALID_PHONE_CAPABILITIES');
  }
  return requested.map((c) => ({
    platform: c.platform,
    operation: c.operation,
    ...(c.operation === 'post.detail'
      ? { representations: ['ui_identity'] }
      : c.operation === 'place.posts'
        ? { native_kinds: ['location_page'] }
        : {}),
  }));
}

function allowedOpsFor(platform, extraPlatformOps = {}) {
  if (!PLATFORMS.includes(platform)) return null;
  const extra = extraPlatformOps && Object.prototype.hasOwnProperty.call(extraPlatformOps, platform) ? extraPlatformOps[platform] : null;
  let ops = null;
  if (extra !== null) {
    if (Array.isArray(extra)) ops = extra;
    else if (extra instanceof Set) ops = [...extra];
    else if (isPlainObject(extra) && Array.isArray(extra.operations)) ops = extra.operations;
    else return null;
  } else if (Object.prototype.hasOwnProperty.call(SUPPORTED_PHONE_OPS, platform)) {
    ops = SUPPORTED_PHONE_OPS[platform];
  } else {
    return null;
  }
  if (!ops.length || ops.some((o) => typeof o !== 'string' || !OPERATIONS.includes(o))) return null;
  return ops;
}

function normalizeDevicePlatforms(device, { extraPlatformOps = {} } = {}) {
  if (!isPlainObject(device) || !/^[\w.:-]+$/.test(device.serial || '')) throw fail('INVALID_PHONE_CAPABILITIES');
  const utilityCapabilities = uiCapabilities(device);
  // A phone without the Chrome clipboard helper searches through XHS's own link.
  if (device.clipboard_browser !== undefined && !['com.android.chrome', 'com.android.browser'].includes(device.clipboard_browser)) {
    throw fail('INVALID_PHONE_CAPABILITIES');
  }
  if (device.search_input !== undefined && !['clipboard', 'deeplink'].includes(device.search_input)) {
    throw fail('INVALID_PHONE_CAPABILITIES');
  }
  if (device.douyin_poi !== undefined && typeof device.douyin_poi !== 'boolean') {
    throw fail('INVALID_PHONE_CAPABILITIES');
  }
  if (device.sorts !== undefined && (!Array.isArray(device.sorts) || device.sorts.some((s) => !SORT_LABELS[s]))) {
    throw fail('INVALID_PHONE_CAPABILITIES');
  }
  if (device.contractPath !== undefined && (typeof device.contractPath !== 'string' || !device.contractPath)) {
    throw fail('INVALID_PHONE_CAPABILITIES');
  }

  const platforms = {};
  if (device.operations !== undefined) {
    if (!Array.isArray(device.operations) || !device.operations.length || device.operations.some((o) => !NATIVE[o])) {
      throw fail('INVALID_PHONE_CAPABILITIES');
    }
    platforms.xiaohongshu = {
      operations: [...new Set(device.operations)],
      ...(device.sorts !== undefined ? { sorts: [...device.sorts] } : {}),
      ...(device.contractPath ? { contractPath: device.contractPath } : {}),
    };
  }
  if (device.douyin_poi === true) {
    platforms.douyin = { operations: ['place.posts'] };
  }

  if (device.platforms !== undefined) {
    if (!isPlainObject(device.platforms) || !Object.keys(device.platforms).length) {
      throw fail('INVALID_PHONE_CAPABILITIES');
    }
    for (const [plat, pcfg] of Object.entries(device.platforms)) {
      const allowed = allowedOpsFor(plat, extraPlatformOps);
      if (
        !allowed ||
        !isPlainObject(pcfg) ||
        !Array.isArray(pcfg.operations) ||
        !pcfg.operations.length ||
        pcfg.operations.some((o) => typeof o !== 'string' || !allowed.includes(o))
      ) {
        throw fail('INVALID_PHONE_CAPABILITIES');
      }
      if (plat === 'xiaohongshu') {
        if (pcfg.sorts !== undefined && (!Array.isArray(pcfg.sorts) || pcfg.sorts.some((s) => !SORT_LABELS[s]))) {
          throw fail('INVALID_PHONE_CAPABILITIES');
        }
      } else if (pcfg.sorts !== undefined) {
        if (!Array.isArray(pcfg.sorts) || !pcfg.sorts.length || pcfg.sorts.some((s) => typeof s !== 'string' || !s.trim())) {
          throw fail('INVALID_PHONE_CAPABILITIES');
        }
      }
      if (pcfg.contractPath !== undefined && (typeof pcfg.contractPath !== 'string' || !pcfg.contractPath)) {
        throw fail('INVALID_PHONE_CAPABILITIES');
      }
      const prev = platforms[plat];
      platforms[plat] = {
        ...(prev || {}),
        ...pcfg,
        operations: [...new Set([...(prev?.operations || []), ...pcfg.operations])],
        ...(pcfg.sorts !== undefined ? { sorts: [...pcfg.sorts] } : prev?.sorts !== undefined ? { sorts: [...prev.sorts] } : {}),
        ...(pcfg.contractPath ? { contractPath: pcfg.contractPath } : prev?.contractPath ? { contractPath: prev.contractPath } : {}),
      };
    }
  }

  if (!Object.keys(platforms).length) throw fail('INVALID_PHONE_CAPABILITIES');
  return { platforms, ui_capabilities: utilityCapabilities };
}

function phoneConfig(env = process.env, { extraPlatformOps = {} } = {}) {
  if (!['1', 'true'].includes(env.CRAWLER_PHONE_ENABLED)) return null;
  if (!env.CRAWLER_PHONE_CONFIG_FILE) throw fail('PHONE_CONFIG_REQUIRED');
  const config = JSON.parse(fs.readFileSync(env.CRAWLER_PHONE_CONFIG_FILE, 'utf8'));
  if (!Array.isArray(config.devices) || !config.devices.length) throw fail('INVALID_PHONE_CONFIG');
  if (typeof config.python !== 'string') {
    throw fail('INVALID_PHONE_RUNTIME_CONFIG');
  }
  if (config.douyinContractPath !== undefined && (typeof config.douyinContractPath !== 'string' || !config.douyinContractPath)) {
    throw fail('INVALID_PHONE_RUNTIME_CONFIG');
  }
  if (config.biliContractPath !== undefined && (typeof config.biliContractPath !== 'string' || !config.biliContractPath)) {
    throw fail('INVALID_PHONE_RUNTIME_CONFIG');
  }
  let needsFrida = false;
  for (const d of config.devices) {
    const normalized = normalizeDevicePlatforms(d, { extraPlatformOps });
    const plats = Object.keys(normalized.platforms);
    if (normalized.platforms.xiaohongshu && resolvePhoneObserverMode(d.serial, env) !== 'lsposed') {
      needsFrida = true;
    }
    if (plats.some((p) => p !== 'xiaohongshu')) {
      needsFrida = true;
    }
  }
  if (needsFrida && (typeof config.binary !== 'string' || !/^[a-f0-9]{64}$/.test(config.sha256 || ''))) {
    throw fail('INVALID_PHONE_RUNTIME_CONFIG');
  }
  return {
    ...config,
    contractPath: config.contractPath || DEFAULT_XHS_CONTRACT,
    douyinContractPath: config.douyinContractPath || DEFAULT_DOUYIN_CONTRACT,
    biliContractPath: config.biliContractPath || DEFAULT_BILI_CONTRACT,
  };
}

function createPhoneMultiplexer({ xhs = null, douyin = null, bili = null, utility = null, extraPlatforms = {}, activityEnabled = true } = {}) {
  const extras = extraPlatforms instanceof Map ? Object.fromEntries(extraPlatforms) : { ...(extraPlatforms || {}) };
  if (!bili && extras.bili) {
    bili = extras.bili;
    delete extras.bili;
  }
  const attached = [];
  const seen = new Set();
  const track = (adapter) => {
    if (adapter && !seen.has(adapter)) {
      seen.add(adapter);
      attached.push(adapter);
    }
  };
  track(xhs);
  track(douyin);
  track(bili);
  track(utility);
  for (const adapter of Object.values(extras)) track(adapter);

  const versionParts = [];
  if (xhs?.version) versionParts.push(xhs.version);
  if (douyin) versionParts.push(douyin.version || 'douyin-phone');
  if (bili) versionParts.push(bili.version || 'bili-phone');
  if (utility && !douyin && !bili && !Object.keys(extras).length) versionParts.push('android-ui');
  for (const [plat, adapter] of Object.entries(extras)) {
    if (adapter) versionParts.push(adapter.version || `${plat}-phone`);
  }

  const pickAdapter = (ctx) => {
    const payload = ctx?.claim?.payload || {};
    const platform = payload.platform;
    const operation = payload.operation;
    const nativeReq = payload.params?.native_request;
    const isUtility =
      operation === 'place.search' ||
      nativeReq?.representation === 'ui_identity' ||
      nativeReq?.kind === 'location_page';
    if (isUtility) {
      if (!utility) throw Object.assign(Error('UNSUPPORTED_OPERATION'), { code: 'UNSUPPORTED_OPERATION', scope: 'item' });
      return utility;
    }
    if (platform === 'xiaohongshu') {
      if (!xhs) throw Object.assign(Error('UNSUPPORTED_OPERATION'), { code: 'UNSUPPORTED_OPERATION', scope: 'item' });
      return xhs;
    }
    if (platform === 'douyin') {
      if (!douyin) throw Object.assign(Error('UNSUPPORTED_OPERATION'), { code: 'UNSUPPORTED_OPERATION', scope: 'item' });
      return douyin;
    }
    if (platform === 'bili') {
      if (!bili) throw Object.assign(Error('UNSUPPORTED_OPERATION'), { code: 'UNSUPPORTED_OPERATION', scope: 'item' });
      return bili;
    }
    if (Object.prototype.hasOwnProperty.call(extras, platform) && extras[platform]) {
      return extras[platform];
    }
    throw Object.assign(Error('UNSUPPORTED_OPERATION'), { code: 'UNSUPPORTED_OPERATION', scope: 'item' });
  };

  return {
    phoneMultiplex: true,
    ...(xhs?.observerMode ? { observer_mode: xhs.observerMode } : {}),
    version: versionParts.join('+') || 'phone-multiplex-v1',
    platforms: [
      ...(xhs ? ['xiaohongshu'] : []),
      ...(douyin ? ['douyin'] : []),
      ...(bili ? ['bili'] : []),
      ...Object.keys(extras).filter((p) => Boolean(extras[p])),
    ],
    adapters: {
      ...(xhs ? { xiaohongshu: xhs } : {}),
      ...(douyin ? { douyin } : {}),
      ...(bili ? { bili } : {}),
      ...(utility ? { utility } : {}),
      ...extras,
    },
    execute: (ctx) => pickAdapter(ctx).execute(ctx),
    // No clipboard helper (Redmi: no Chrome) = no Chinese text: no DM, post or topic read.
    textInput: xhs ? xhs.textInput !== false : attached.some((a) => a.textInput === true),
    activity: undefined,
    finishCleanup: async (lease) => {
      let firstError = null;
      for (const adapter of attached) {
        if (typeof adapter.finishCleanup === 'function') {
          try {
            await adapter.finishCleanup(lease);
          } catch (error) {
            if (!firstError) firstError = error;
          }
        }
      }
      if (firstError) throw firstError;
    },
    close: async () => {
      let firstError = null;
      for (const adapter of attached) {
        if (typeof adapter.close === 'function') {
          try {
            await adapter.close();
          } catch (error) {
            if (!firstError) firstError = error;
          }
        }
      }
      if (firstError) throw firstError;
    },
  };
}

function buildDeviceCapabilities(normalized) {
  const capabilities = [];
  if (normalized.platforms.xiaohongshu) {
    const xhsCfg = normalized.platforms.xiaohongshu;
    for (const operation of xhsCfg.operations) {
      capabilities.push({
        platform: 'xiaohongshu',
        operation,
        ...(operation === 'search.posts'
          ? { sorts: (xhsCfg.sorts || ['general']).flatMap((s) => [s, SORT_LABELS[s]]) }
          : {}),
      });
    }
  }
  if (normalized.platforms.douyin) {
    for (const operation of normalized.platforms.douyin.operations) {
      capabilities.push({ platform: 'douyin', operation });
    }
  }
  if (normalized.platforms.bili) {
    for (const operation of normalized.platforms.bili.operations) {
      capabilities.push({ platform: 'bili', operation });
    }
  }
  for (const [platform, pcfg] of Object.entries(normalized.platforms)) {
    if (platform === 'xiaohongshu' || platform === 'douyin' || platform === 'bili') continue;
    for (const operation of pcfg.operations) {
      capabilities.push({
        platform,
        operation,
        ...(operation === 'search.posts' && pcfg.sorts ? { sorts: [...pcfg.sorts] } : {}),
      });
    }
  }
  capabilities.push(...normalized.ui_capabilities);
  return capabilities;
}

function resolveActivityEnabled(phoneActivity, deviceId) {
  if (typeof phoneActivity === 'function') return Boolean(phoneActivity(deviceId));
  if (phoneActivity === true) return true;
  if (phoneActivity instanceof Set) return phoneActivity.has(deviceId);
  if (phoneActivity === false) return false;
  return true;
}

function registerMultiPlatformPhones({
  store,
  gateway,
  adapters,
  config,
  selectorRoot,
  stateDir = null,
  phoneActivity = undefined,
  extraPlatforms = {},
  adapterFactories = {},
  env = process.env,
}) {
  if (!config) return [];
  if (!gateway) throw fail('PHONE_GATEWAY_REQUIRED');
  const registered = [];
  for (const d of config.devices) {
    const normalized = normalizeDevicePlatforms(d, { extraPlatformOps: extraPlatforms });
    const existing = store.devices().find((x) => x.kind === 'android' && x.serial === d.serial);
    if (!existing || existing.owner || adapters.has(existing.id)) continue;

    const capabilities = buildDeviceCapabilities(normalized);
    let xhs = null;
    if (normalized.platforms.xiaohongshu) {
      const xhsCfg = normalized.platforms.xiaohongshu;
      const observerMode = resolvePhoneObserverMode(d.serial, env);
      const xhsOpts = {
        store,
        gateway,
        deviceId: existing.id,
        serial: d.serial,
        observerMode,
        env,
        python: config.python,
        contractPath: xhsCfg.contractPath || d.contractPath || config.contractPath,
        binary: config.binary,
        sha256: config.sha256,
        selectorRoot,
        verifiedOperations: xhsCfg.operations,
        searchInput: d.search_input || 'clipboard',
        clipboardBrowser: d.clipboard_browser || null,
        stateFile: stateDir ? path.join(stateDir, 'phone-runtime-' + d.serial.replace(/[^\w.-]/g, '_') + '.json') : null,
      };
      xhs = adapterFactories.xhs ? adapterFactories.xhs(xhsOpts) : new PhoneConsumer(xhsOpts);
    }

    let douyin = null;
    if (normalized.platforms.douyin) {
      const dyCfg = normalized.platforms.douyin;
      const douyinOpts = {
        store,
        gateway,
        device: existing,
        deviceId: existing.id,
        serial: d.serial,
        config,
        deviceConfig: d,
        platformConfig: dyCfg,
        python: config.python,
        binary: config.binary,
        sha256: config.sha256,
        contractPath: dyCfg.contractPath || config.douyinContractPath || DEFAULT_DOUYIN_CONTRACT,
        stateDir,
        clipboardBrowser: d.clipboard_browser || null,
      };
      if (adapterFactories.douyin) {
        douyin = adapterFactories.douyin(douyinOpts);
      } else {
        const { DouyinPhoneAdapter } = require('../adapters/douyin-phone/consumer');
        douyin = new DouyinPhoneAdapter(douyinOpts);
      }
    }

    let bili = null;
    if (normalized.platforms.bili) {
      const biliCfg = normalized.platforms.bili;
      const biliOpts = {
        store,
        gateway,
        device: existing,
        deviceId: existing.id,
        serial: d.serial,
        config,
        deviceConfig: d,
        platformConfig: biliCfg,
        python: config.python,
        binary: config.binary,
        sha256: config.sha256,
        contractPath: biliCfg.contractPath || config.biliContractPath || DEFAULT_BILI_CONTRACT,
        stateDir,
        verifiedOperations: biliCfg.operations,
      };
      if (adapterFactories.bili) {
        bili = adapterFactories.bili(biliOpts);
      } else if (extraPlatforms?.bili) {
        const spec = extraPlatforms.bili;
        const create = typeof spec === 'function' ? spec : spec?.create;
        if (typeof create !== 'function') throw fail('INVALID_PHONE_CAPABILITIES');
        bili = create({ ...biliOpts, selectorRoot });
      } else {
        const { BiliPhoneAdapter } = require('../adapters/bili-phone/consumer');
        bili = new BiliPhoneAdapter(biliOpts);
      }
    }

    let utility = null;
    if (normalized.ui_capabilities.length) {
      if (adapterFactories.utility) {
        utility = adapterFactories.utility({ store, gateway, device: existing, deviceConfig: d });
      } else {
        const { AndroidUiAdapter } = require('../adapters/android-ui/consumer');
        utility = new AndroidUiAdapter({ store, gateway });
      }
    }

    const extraInstances = {};
    for (const [plat, pcfg] of Object.entries(normalized.platforms)) {
      if (plat === 'xiaohongshu' || plat === 'douyin' || plat === 'bili') continue;
      const spec = extraPlatforms?.[plat];
      const create = typeof spec === 'function' ? spec : spec?.create;
      if (typeof create !== 'function') throw fail('INVALID_PHONE_CAPABILITIES');
      extraInstances[plat] = create({
        store,
        gateway,
        device: existing,
        deviceId: existing.id,
        serial: d.serial,
        config,
        deviceConfig: d,
        platformConfig: pcfg,
        selectorRoot,
        stateDir,
      });
    }

    store.register({ id: existing.id, kind: 'android', serial: d.serial, capabilities });
    const needsMultiplex = Boolean(douyin || bili || utility || Object.keys(extraInstances).length || !xhs);
    adapters.set(
      existing.id,
      needsMultiplex
        ? createPhoneMultiplexer({
            xhs,
            douyin,
            bili,
            utility,
            extraPlatforms: extraInstances,
            activityEnabled: resolveActivityEnabled(phoneActivity, existing.id),
          })
        : xhs,
    );
    registered.push(existing.id);
  }
  return registered;
}

function registerPhoneAdapters(options) {
  return registerMultiPlatformPhones(options);
}

module.exports = {
  phoneConfig,
  registerPhoneAdapters,
  registerMultiPlatformPhones,
  createPhoneMultiplexer,
  normalizeDevicePlatforms,
  uiCapabilities,
  SUPPORTED_PHONE_OPS,
};
