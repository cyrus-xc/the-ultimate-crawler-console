'use strict';
// The small files under runtime/brain/ that one part writes and others read. Every entry expires by itself,
// and none can carry a brake, a cap or a speed (red_lines.js):
//   {"version":1,"updated_at":ms,"<field>":{"<key>":{…,"expires_at":ms}}}
const fs = require('node:fs');
const path = require('node:path');
const { assertDirective } = require('./red_lines');
const { assertWritable } = require('./live_guard');

const fileOf = (ctx, name) => path.join(ctx.runtime, 'brain', name + '.json');
function readFile(ctx, name) {
  try { return JSON.parse(fs.readFileSync(fileOf(ctx, name), 'utf8')) || {}; } catch { return {}; } // none yet
}
const current = (ctx, entries) => Object.fromEntries(Object.entries(entries || {}).filter(([, e]) => e?.expires_at > ctx.now()));
const readDirective = (ctx, name, field) => current(ctx, readFile(ctx, name)[field]);
function writeDirective(ctx, name, field, key, entry) {
  assertDirective(entry);
  const all = readFile(ctx, name);
  const entries = current(ctx, all[field]);
  if (entry) entries[key] = entry; else delete entries[key];
  const file = fileOf(ctx, name);
  assertWritable(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + '.tmp', JSON.stringify({ ...all, version: 1, updated_at: ctx.now(), [field]: entries }, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

// power-state.json, what others need to know of a phone's power. Each entry ends by itself half an hour after its last
// renewal, so nothing stays held when the watcher stops.
//   "battery"   nearly empty now (LOW_BATTERY_SHED, CRITICAL_BATTERY_PARK): service/pacer.js keeps work from it.
//               Taken out as soon as that is over
//   "cover"     it was nearly empty within the last half hour: a standby stays that long (service/fleet_roles.js)
//   "flapping"  its USB link drops again and again: set by phone.degrade_flapping_usb
const POWER_TTL = 30 * 60000;
const readPower = (ctx, field) => readDirective(ctx, 'power-state', field);
// Renewed while it lasts, with the time it began. Returns what stood there before, or null.
function markPower(ctx, field, id, entry) {
  const before = readPower(ctx, field)[id] || null;
  writeDirective(ctx, 'power-state', field, id, { ...entry, since: before?.since ?? ctx.now(), expires_at: ctx.now() + POWER_TTL });
  return before;
}
const clearPower = (ctx, field, id) => { if (readPower(ctx, field)[id]) writeDirective(ctx, 'power-state', field, id, null); };
// What is known of one phone's power: the watcher's own entry (phone_power_fsm.js) and the mark above.
function phonePower(ctx, id) {
  const own = ctx.powerState?.(id) || null;
  return readPower(ctx, 'flapping')[id] ? { ...own, flapping: true } : own;
}

module.exports = { readDirective, writeDirective, readPower, markPower, clearPower, phonePower, POWER_TTL };
