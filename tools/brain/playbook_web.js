'use strict';
// What a killed browser leaves behind: the Singleton* links in its profile, which name a process that is gone, and the
// directory of an XHS session (runtime/xhs-session-*). A new browser that finds them may refuse to start. Nothing that
// belongs to a living process is touched, and a login or a quarantine is never cleared.
const fs = require('node:fs');
const path = require('node:path');
const { assertWritable } = require('./live_guard');
const { deviceById, sameFailureSince, inUse } = require('./playbook_phone');

const DAY = 24 * 3600000;
const LOCK = 'SingletonLock';
const SESSION = /^xhs-session-[\w-]+$/;
// A session writes its process number up to ten seconds after it made its directory. Without a number it is only
// called dead when it is old, by the real clock like the file's own time.
const STARTING_MS = 10 * 60000;
const PROFILE_ENV = { xhs: 'XHS_BROWSER_PROFILE', douyin: 'DOUYIN_BROWSER_PROFILE', bili: 'BILI_BROWSER_PROFILE', youtube: 'YOUTUBE_BROWSER_PROFILE' };
const fail = (code) => ({ ok: false, code });

// The browser profile of a web account, as service/web_adapters.js and the adapters choose it.
function webProfileDir(id, { env = process.env, runtime }) {
  const site = String(id).split(':')[1];
  if (site === 'xhs' && id !== 'web:xhs:default') {
    const repo = path.join(__dirname, '..', '..');
    const account = require('../../service/web_adapters').loadXhsWebAccounts({ env, baseDir: repo }).accounts.find((a) => a?.id === id);
    return account?.profile ? path.resolve(repo, account.profile) : null;
  }
  return env[PROFILE_ENV[site]] || path.join(runtime, site, 'profile');
}

// Signal 0 only asks. EPERM is the answer of a living process of somebody else.
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
// The process a lock names: Chromium links it to "<host>-<pid>"; a plain file holds the same text or the number alone.
// undefined: there is no lock. null: it names no process.
function lockPid(dir) {
  const file = path.join(dir, LOCK);
  let text;
  try { text = fs.lstatSync(file).isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, 'utf8'); } catch (error) { return error.code === 'ENOENT' ? undefined : null; }
  return Number(/(?:^|-)(\d+)\s*$/.exec(text)?.[1]) || null;
}
function sessionPid(dir) {
  try { return Number(JSON.parse(fs.readFileSync(path.join(dir, 'ready.json'), 'utf8')).pid) || null; } catch { return null; }
}
// Chromium's locks are links to a name that is no file. unlink takes the link itself; rmSync of some Node 24 versions looks
// at what it points to, finds nothing and leaves it without a word (nodejs/node#61020).
function unlink(file) {
  assertWritable(file);
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const isOldDir = (dir) => { try { const s = fs.lstatSync(dir); return s.isDirectory() && Date.now() - s.mtimeMs > STARTING_MS; } catch { return false; } };
const isDir = (dir) => { try { return fs.lstatSync(dir).isDirectory(); } catch { return false; } };

// { locks: profiles whose lock is of a dead process, sessions: directories of dead sessions, alive: a living process,
//   unknown: a lock that names nobody }
function leftovers(ctx, id) {
  const alive = ctx.pidAlive || pidAlive;
  const found = { locks: [], sessions: [], alive: null, unknown: false };
  const own = [ctx.webSessionDir ? ctx.webSessionDir(id) : webProfileDir(id, { env: ctx.env || {}, runtime: ctx.runtime })].flat().filter(Boolean).map((dir) => path.resolve(dir));
  for (const dir of own.filter((d) => !SESSION.test(path.basename(d)))) {
    const pid = lockPid(dir);
    if (pid === null) found.unknown = true;
    else if (pid) { if (alive(pid)) found.alive = pid; else found.locks.push(dir); }
  }
  let names = [];
  if (id.startsWith('web:xhs:')) try { names = fs.readdirSync(ctx.runtime).filter((n) => SESSION.test(n)); } catch { /* no runtime directory yet */ }
  // With a second XHS account a living session may be that one's: it says nothing about this device, and stays.
  const shared = names.length > 0 && ctx.db.prepare("SELECT count(*) n FROM devices WHERE id GLOB 'web:xhs:*'").get().n > 1;
  const sessions = new Set([...own.filter((d) => SESSION.test(path.basename(d))), ...names.map((n) => path.resolve(ctx.runtime, n))]);
  for (const dir of sessions) {
    if (!isDir(dir)) continue;
    const pids = [sessionPid(dir), lockPid(dir)].filter(Boolean);
    const living = pids.find((pid) => alive(pid));
    if (living) { if (!shared || own.includes(dir)) found.alive = living; } else if (pids.length || isOldDir(dir)) found.sessions.push(dir);
  }
  return found;
}
const isStale = (left) => left.locks.length + left.sessions.length > 0;
const hasFaults = (d) => { try { return Object.keys(JSON.parse(d.faults || '{}')).length > 0; } catch { return true; } };

const cleanStaleSession = {
  params: { device_id: 'web' }, device: (a) => a.device_id, max: 4, per_ms: DAY,
  check({ device_id }, ctx) {
    const left = leftovers(ctx, device_id);
    if (left.alive) return 'SESSION_PID_ALIVE';
    if (!isStale(left)) return left.unknown ? 'SESSION_PID_UNKNOWN' : 'NOTHING_TO_CLEAN';
    return inUse(ctx, device_id) ? 'DEVICE_BUSY' : null;
  },
  async run({ device_id }, ctx) {
    // Looked at again right before: a browser may have started since the check.
    const left = leftovers(ctx, device_id);
    if (left.alive) return fail('DEVICE_BUSY');
    for (const dir of left.locks) for (const name of [LOCK, 'SingletonSocket', 'SingletonCookie']) unlink(path.join(dir, name));
    for (const dir of left.sessions) { assertWritable(dir); fs.rmSync(dir, { recursive: true, force: true }); }
    const cleaned = { locks: left.locks.length, sessions: left.sessions.length };
    const d = deviceById(ctx, device_id);
    if (d.health !== 'unavailable' || d.quarantined || hasFaults(d)) return { ok: true, ...cleaned };
    const r = await ctx.api(`/v1/devices/${encodeURIComponent(device_id)}/recover`, { clear_faults: false, unquarantine: false, by: 'crawler-watcher', reason: 'stale_session_cleaned' });
    return r.ok && (r.body.recovered || r.body.device?.health === 'ready') ? { ok: true, ...cleaned, recovered: true } : { ...fail(r.code || 'WEB_NOT_READY'), ...cleaned };
  },
  verify: ({ device_id }, ctx, { code, since }) => !leftovers(ctx, device_id).locks.length
    && deviceById(ctx, device_id)?.health === 'ready' && !sameFailureSince(ctx, device_id, code, since),
};

module.exports = { PLAYBOOKS: { 'web.clean_stale_session': cleanStaleSession }, leftovers, isStale, webProfileDir, pidAlive };
