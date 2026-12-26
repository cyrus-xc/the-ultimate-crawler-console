'use strict';
// Pure-crawl fleet (UCC Flat Crawl-First V2): non-crawl social actions (posting,
// follow, DM, inbox, topics, web browse) are permanently disabled.
// Retains activityDay / OWNER / loadPlan / no-op WebActivity surface so callers
// and cutover tooling never crash or 500.
const fs = require('node:fs');
const path = require('node:path');
const { problem } = require('./contract');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const OFFSET = 8 * HOUR;
const localDay = (now) => Math.floor((now + OFFSET) / DAY) * DAY - OFFSET;
const ACTIVITY_DAY_START = 4 * HOUR;
const activityDay = (now) => localDay(now - ACTIVITY_DAY_START) + ACTIVITY_DAY_START;
const OWNER = 'local:web-activity';
const DISABLED = true;

function loadPlan(file = path.join(__dirname, '..', 'config', 'activity.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { enabled: false, mode: 'pure_crawl', devices: {} }; }
}

class WebActivity {
  constructor(store, adapters, options = {}) {
    this.store = store;
    this.adapters = adapters;
    this.options = options;
    this.running = new Map();
    this.disabled = true;
  }
  start() { return this; }
  async close() {}
  tick() { return 0; }
  capable() { return false; }
  phoneWants() { return false; }
  settingsFor() { return {}; }
  target() { return null; }
  list() { return []; }
  threads() { return []; }
  propose() { throw problem('ACTIVITY_DISABLED', 410); }
  decide() { throw problem('ACTIVITY_DISABLED', 410); }
  reply() { throw problem('ACTIVITY_DISABLED', 410); }
  annotate() { throw problem('ACTIVITY_DISABLED', 410); }
  cleanup() { throw problem('ACTIVITY_DISABLED', 410); }
}

module.exports = { WebActivity, OWNER, activityDay, loadPlan, DISABLED };
