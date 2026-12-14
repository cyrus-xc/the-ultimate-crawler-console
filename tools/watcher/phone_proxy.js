'use strict';
// Lightweight health probe for Android phones running a Fail-Closed transparent
// proxy (e.g. OPPO sing-box -> QiyunIP Shanghai Unicom). Keeps zero credentials:
// checks only local process liveness (non-root `pidof`) and relay TCP reachability.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULT_CONFIG = path.join(__dirname, '..', '..', 'config', 'phone-proxies.json');
const NETWORK_SUSPECT_CODES = new Set([
  'PHONE_FIRST_PAGE_UNOBSERVED',
  'PHONE_PAGE_RESPONSE_UNOBSERVED',
  'APP_NOT_READY',
  'OBSERVER_DETACHED',
  'SEARCH_NEXT_PAGE_UNAVAILABLE',
  'SEARCH_CONTROL_UNAVAILABLE',
  'PROFILE_RESTORE_UNCONFIRMED',
]);

function loadPhoneProxies(file = process.env.CRAWLER_PHONE_PROXIES_FILE || DEFAULT_CONFIG) {
  if (!file || file === '0' || file === 'none') return {};
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function tcpReachable(host, port, timeoutMs = 4000) {
  return new Promise(resolve => {
    const sock = net.connect({ host, port: Number(port) });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function adbPidAlive(serial, procName = 'sing-box', adbPath = process.env.ADB_PATH || 'adb', timeoutMs = 5000) {
  return new Promise(resolve => {
    execFile(adbPath, ['-s', serial, 'shell', 'pidof', procName], { timeout: timeoutMs }, (err, stdout) => {
      if (err && !String(stdout || '').trim()) return resolve(false);
      return resolve(/^\d+(?:\s+\d+)*$/.test(String(stdout || '').trim()));
    });
  });
}

async function probePhoneProxy(deviceId, {
  config = null,
  tcpCheck = tcpReachable,
  pidCheck = adbPidAlive,
} = {}) {
  const map = config || loadPhoneProxies();
  const spec = map[deviceId];
  if (!spec || !spec.host || !spec.port) return { configured: false, ok: true, reason: null };
  const serial = spec.serial || String(deviceId).replace(/^android:/, '');
  const proc = spec.process || 'sing-box';
  const pidOk = await pidCheck(serial, proc);
  if (!pidOk) {
    return { configured: true, ok: false, reason: 'SINGBOX_NOT_RUNNING', detail: `${proc} not running on ${serial}` };
  }
  const tcpOk = await tcpCheck(spec.host, spec.port);
  if (!tcpOk) {
    return { configured: true, ok: false, reason: 'PROXY_TCP_UNREACHABLE', detail: `${spec.host}:${spec.port} unreachable` };
  }
  return { configured: true, ok: true, reason: null, detail: `${spec.host}:${spec.port} ok` };
}

module.exports = { loadPhoneProxies, tcpReachable, adbPidAlive, probePhoneProxy, NETWORK_SUSPECT_CODES };
