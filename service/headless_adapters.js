'use strict';

const {BiliAdapter} = require('../adapters/bili/adapter');
const {YouTubeAdapter} = require('../adapters/youtube/adapter');

const HEADLESS_SPECS = [
  {
    id: 'headless:bili',
    platform: 'bili',
    envFlag: 'CRAWLER_BILI_ENABLED',
    webFlag: 'CRAWLER_BILI_WEB_ENABLED',
    Adapter: BiliAdapter,
    // No profile.posts: Bilibili refuses an anonymous video list (RATE_LIMITED, 2026-12-09), and the
    // refusal takes the whole device out. The adapter can read it once there is an allowed way.
    operations: ['profile.get', 'post.detail', 'post.metrics', 'link.resolve'],
  },
  {
    id: 'headless:youtube',
    platform: 'youtube',
    envFlag: 'CRAWLER_YOUTUBE_ENABLED',
    webFlag: 'CRAWLER_YOUTUBE_WEB_ENABLED',
    Adapter: YouTubeAdapter,
    operations: ['profile.get', 'profile.posts', 'post.detail', 'post.metrics', 'link.resolve'],
  },
];

const enabled = value => value === 'true' || value === '1';

function registerHeadlessAdapters(store, {env = process.env, adapters = new Map(), fetchImpl, execFileImpl} = {}) {
  const allOn = enabled(env.CRAWLER_HEADLESS_ENABLED);
  for (const spec of HEADLESS_SPECS) {
    const flag = env[spec.envFlag];
    const active = flag !== undefined ? enabled(flag) : allOn;
    if (!active) continue;
    // The logged-in web device serves this platform: keep the row, offer nothing anonymous.
    if (enabled(env[spec.webFlag])) { store.register({id: spec.id, kind: 'headless', capabilities: []}); continue; }
    const capabilities = spec.operations.map(operation => ({platform: spec.platform, operation}));
    store.register({id: spec.id, kind: 'headless', capabilities});
    adapters.set(spec.id, new spec.Adapter({env, ...(fetchImpl ? {fetchImpl} : {}), ...(execFileImpl ? {execFileImpl} : {})}));
  }
  return adapters;
}

module.exports = {registerHeadlessAdapters, HEADLESS_SPECS};
