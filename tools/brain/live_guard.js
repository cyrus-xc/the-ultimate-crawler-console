'use strict';
// Two rules for every file the watcher and its memory keep:
//  - a test process may write only below the temp directory, never into a live runtime/;
//  - outside tests a stored timestamp is the real clock, even if a caller passes another one.
// (2026-12-22: a test with a fixed 2026-12-11 clock marked a live overnight alert as reported.)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_SKEW_MS = 10 * 60000;

function isTestProcess({ env = process.env, argv = process.argv } = {}) {
  return !!env.NODE_TEST_CONTEXT || /\.test\.[cm]?js$/.test(String(argv[1] || ''));
}

// Real path of the nearest existing ancestor, so a symlink cannot lead out of the temp directory.
function realish(file) {
  let dir = path.resolve(file);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(dir), ...rest); } catch { /* not created yet */ }
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(file);
    rest.unshift(path.basename(dir));
    dir = parent;
  }
}

function inTempDir(file) {
  return realish(file).startsWith(realish(os.tmpdir()) + path.sep);
}

function assertWritable(file, { testing = isTestProcess() } = {}) {
  if (testing && !inTempDir(file)) {
    throw Object.assign(new Error(`TEST_WRITE_OUTSIDE_TMP: ${file}`), { code: 'TEST_WRITE_OUTSIDE_TMP' });
  }
}

function storedNow(nowMs, { testing = isTestProcess(), wallClock = Date.now } = {}) {
  const real = wallClock();
  const n = Number(nowMs);
  if (nowMs === null || nowMs === undefined || !Number.isFinite(n)) return real;
  return testing || Math.abs(n - real) <= MAX_SKEW_MS ? n : real;
}

module.exports = { MAX_SKEW_MS, isTestProcess, inTempDir, assertWritable, storedNow };
