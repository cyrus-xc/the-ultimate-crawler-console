'use strict';
// Health probe & fleet IP/ASN isolation auditor for Android phones running a
// Fail-Closed transparent proxy (e.g. OPPO sing-box -> QiyunIP Shanghai Unicom)
// or direct Wi-Fi. Keeps zero credentials: checks only local process liveness
// (non-root `pidof`), relay TCP reachability, optional read-only exit-IP/ASN
// resolution, and cross-device IP/endpoint/ASN collision detection.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULT_CONFIG = path.join(__dirname, '..', '..', 'config', 'phone-proxies.json');
const DEFAULT_ASN_SEVERITY = 'warning';
const DEFAULT_EXIT_CHECK_URL = 'https://ipinfo.io/json';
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
  return new Promise((resolve) => {
    const sock = net.connect({ host, port: Number(port) });
    let done = false;
    const finish = (ok) => {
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
  return new Promise((resolve) => {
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

function normalizeIp(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || /\s/.test(s)) return null;
  if (net.isIP(s) === 4) return s;
  if (net.isIP(s) === 6) return s.toLowerCase();
  return null;
}

function normalizeAsn(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return `AS${raw}`;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const m = /\bAS(\d+)\b/i.exec(s);
  if (m) return `AS${m[1]}`;
  if (/^\d+$/.test(s)) return `AS${s}`;
  return null;
}

// The exit a phone must show after its proxy restarts. Written as exit_ip/asn beside host, or as "exit":{ip,asn,max_rtt_ms}.
// A malformed value is kept as written, so it fails as a mismatch instead of dropping the check.
function expectedExit(spec) {
  const asn = spec?.asn ?? spec?.exit?.asn;
  return { ...spec?.exit, ip: spec?.exit_ip ?? spec?.exit?.ip, asn: normalizeAsn(asn) ?? asn };
}

function normalizeProxyEntry(deviceId, spec = null, live = null, { active = undefined } = {}) {
  const s = spec && typeof spec === 'object' ? spec : null;
  const host = typeof s?.host === 'string' && s.host.trim() ? s.host.trim().toLowerCase() : null;
  const portNum = s?.port != null ? Number(s.port) : NaN;
  const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : null;
  const relay = host && port ? `${host}:${port}` : null;
  const directWifiGroup = typeof s?.direct_wifi_group === 'string' && s.direct_wifi_group.trim()
    ? s.direct_wifi_group.trim()
    : null;
  const rawMode = typeof s?.mode === 'string' ? s.mode.trim().toLowerCase() : '';
  const mode = rawMode === 'direct_wifi' || (!relay && directWifiGroup)
    ? 'direct_wifi'
    : relay
      ? 'proxy'
      : rawMode || 'unconfigured';

  const staticExitIp = normalizeIp(s?.exit_ip ?? s?.exit?.ip ?? null);
  const staticAsn = normalizeAsn(s?.asn ?? s?.exit?.asn ?? null);
  const staticIsp = (typeof s?.isp === 'string' && s.isp.trim())
    ? s.isp.trim()
    : (typeof s?.exit?.isp === 'string' && s.exit.isp.trim() ? s.exit.isp.trim() : null);

  const liveObj = live && typeof live === 'object' ? live : null;
  const liveExitIp = normalizeIp(liveObj?.exit_ip ?? liveObj?.ip ?? null);
  const liveAsn = normalizeAsn(liveObj?.asn ?? liveObj?.org ?? null);
  const liveIsp = (typeof liveObj?.isp === 'string' && liveObj.isp.trim())
    ? liveObj.isp.trim()
    : (typeof liveObj?.org === 'string' && liveObj.org.trim() ? liveObj.org.trim() : null);

  const exitIp = liveExitIp || staticExitIp || null;
  const asn = liveAsn || staticAsn || null;
  const isp = liveIsp || staticIsp || null;
  const configured = Boolean(relay || mode === 'direct_wifi' || staticExitIp || staticAsn);

  return {
    device_id: deviceId,
    serial: s?.serial || String(deviceId).replace(/^android:/, ''),
    label: typeof s?.label === 'string' ? s.label : null,
    mode,
    configured,
    active: active !== undefined ? Boolean(active) : s?.active !== false,
    host,
    port,
    relay,
    direct_wifi_group: directWifiGroup,
    exit_ip: exitIp,
    asn,
    isp,
    static_exit_ip: staticExitIp,
    static_asn: staticAsn,
    live_exit_ip: liveExitIp,
    live_asn: liveAsn,
    exit_source: liveExitIp ? 'live' : staticExitIp ? 'config' : 'none',
    asn_source: liveAsn ? 'live' : staticAsn ? 'config' : 'none',
    // A residential line changes its address and keeps its operator: with the pinned ASN seen, a new
    // address is no drift. An entry that pins only the address stays exact.
    ip_drift: Boolean(liveExitIp && staticExitIp && liveExitIp !== staticExitIp && !(staticAsn && liveAsn === staticAsn)),
    asn_drift: Boolean(liveAsn && staticAsn && liveAsn !== staticAsn),
    live_error: liveObj && liveObj.ok === false ? String(liveObj.error || liveObj.reason || 'LIVE_PROBE_FAILED') : null,
  };
}

// Read-only live exit IP/ASN lookup on a single phone by serial (never mutates device state,
// never carries secrets, safe bounded timeout). Injectable in tests via opts.resolveExit.
function resolveLiveExit(deviceId, spec = {}, {
  adbPath = process.env.ADB_PATH || 'adb',
  pkg = 'com.xingin.xhs',
  checkUrl = DEFAULT_EXIT_CHECK_URL,
  timeoutMs = 8000,
  execFileImpl = execFile,
} = {}) {
  const serial = spec?.serial || String(deviceId).replace(/^android:/, '');
  if (!/^[\w.:-]{1,64}$/.test(serial)) return Promise.resolve({ ok: false, error: 'INVALID_SERIAL' });
  if (typeof pkg !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(pkg)) return Promise.resolve({ ok: false, error: 'INVALID_PACKAGE' });
  if (typeof checkUrl !== 'string' || !/^https?:\/\/[A-Za-z0-9._:/?=&%-]{1,200}$/.test(checkUrl)) return Promise.resolve({ ok: false, error: 'INVALID_CHECK_URL' });
  const runAdb = (args, tMs) => new Promise((resolve) => {
    execFileImpl(adbPath, ['-s', serial, ...args], { timeout: tMs, maxBuffer: 128 * 1024 }, (err, stdout) => {
      if (err && !String(stdout || '').trim()) return resolve({ ok: false, out: '' });
      return resolve({ ok: true, out: String(stdout || '') });
    });
  });
  return (async () => {
    const uidRes = await runAdb(['shell', `pm list packages -U ${pkg}`], Math.min(timeoutMs, 5000));
    const escapedPkg = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const uid = new RegExp(`^package:${escapedPkg}\\s+uid:(\\d+)\\b`, 'm').exec(uidRes.out)?.[1] || null;
    const isProxied = Boolean(spec && spec.host && spec.port) || spec?.mode === 'proxy';
    if (!uid && isProxied) return { ok: false, error: 'UID_NOT_FOUND' };
    const sec = Math.max(2, Math.min(15, Math.ceil(timeoutMs / 1000)));
    const cmd = uid
      ? `su ${uid} -c 'curl -s -m ${sec} ${checkUrl}'`
      : `curl -s -m ${sec} ${checkUrl}`;
    const res = await runAdb(['shell', cmd], timeoutMs + 2000);
    if (!res.ok || !res.out.trim()) return { ok: false, error: 'EXIT_UNREACHABLE' };
    try {
      const data = JSON.parse(res.out.trim());
      const ip = normalizeIp(data.ip || data.exit_ip || null);
      const asn = normalizeAsn(data.asn || data.org || null);
      if (!ip) return { ok: false, error: 'EXIT_IP_MISSING' };
      return { ok: true, exit_ip: ip, asn, isp: typeof data.org === 'string' ? data.org : (data.isp || null) };
    } catch {
      return { ok: false, error: 'EXIT_INVALID_JSON' };
    }
  })();
}

function toEntryList(input, opts = {}) {
  const registered = Array.isArray(opts.registeredDevices) ? opts.registeredDevices.filter((x) => typeof x === 'string') : [];
  const activeSet = opts.activeDeviceIds
    ? new Set(Array.isArray(opts.activeDeviceIds) ? opts.activeDeviceIds : [...opts.activeDeviceIds])
    : null;

  const byId = new Map();
  if (Array.isArray(input)) {
    for (const raw of input) {
      if (!raw || typeof raw !== 'object' || typeof raw.device_id !== 'string') continue;
      const isNormalized = Object.hasOwn(raw, 'configured') && Object.hasOwn(raw, 'exit_source');
      const entry = isNormalized
        ? { ...raw, ...(activeSet ? { active: activeSet.has(raw.device_id) } : {}) }
        : normalizeProxyEntry(raw.device_id, raw, raw.live || null, { active: activeSet ? activeSet.has(raw.device_id) : undefined });
      byId.set(entry.device_id, entry);
    }
  } else if (input && typeof input === 'object') {
    for (const [id, spec] of Object.entries(input)) {
      if (id.startsWith('_')) continue;
      if (!spec || typeof spec !== 'object') continue;
      byId.set(id, normalizeProxyEntry(id, spec, null, { active: activeSet ? activeSet.has(id) : undefined }));
    }
  }

  for (const id of registered) {
    if (!byId.has(id)) {
      byId.set(id, normalizeProxyEntry(id, null, null, { active: activeSet ? activeSet.has(id) : true }));
    }
  }

  return [...byId.values()].sort((a, b) => a.device_id.localeCompare(b.device_id));
}

function detectProxyCollisions(inputEntries, opts = {}) {
  const policy = !Array.isArray(inputEntries) && inputEntries && typeof inputEntries._policy === 'object'
    ? inputEntries._policy
    : {};
  const rawAsnSev = opts.asnSeverity ?? policy.asn_collision_severity ?? DEFAULT_ASN_SEVERITY;
  const asnSeverity = rawAsnSev === 'error' ? 'error' : 'warning';
  const entries = toEntryList(inputEntries, opts);

  const byExitIp = new Map();
  const byRelay = new Map();
  const byWifiGroup = new Map();
  const byAsnActive = new Map();

  const missingEntries = [];
  const unverifiedEntries = [];
  const drifts = [];

  for (const e of entries) {
    if (!e.configured) {
      missingEntries.push({
        code: 'PROXY_ENTRY_MISSING',
        severity: 'warning',
        device: e.device_id,
        devices: [e.device_id],
        detail: `${e.device_id} has no proxy or direct_wifi entry in config/phone-proxies.json`,
      });
    } else if (!e.exit_ip) {
      unverifiedEntries.push({
        code: 'PROXY_EXIT_UNVERIFIED',
        severity: 'warning',
        device: e.device_id,
        devices: [e.device_id],
        detail: `${e.device_id} (${e.mode}) has no verified exit_ip`,
      });
    } else if (e.static_asn && !e.static_exit_ip && e.live_exit_ip && !e.live_asn) {
      unverifiedEntries.push({
        code: 'PROXY_EXIT_UNVERIFIED',
        severity: 'warning',
        device: e.device_id,
        devices: [e.device_id],
        detail: `${e.device_id} (${e.mode}) answered from ${e.live_exit_ip} without an ASN, so the pinned ${e.static_asn} is not proven`,
      });
    }
    if (e.ip_drift || e.asn_drift) {
      drifts.push({
        code: 'PROXY_EXIT_DRIFT',
        severity: 'warning',
        device: e.device_id,
        devices: [e.device_id],
        static_exit_ip: e.static_exit_ip,
        live_exit_ip: e.live_exit_ip,
        static_asn: e.static_asn,
        live_asn: e.live_asn,
        detail: `${e.device_id} live exit (${e.live_exit_ip || '?'}/${e.live_asn || '?'}) differs from configured (${e.static_exit_ip || '?'}/${e.static_asn || '?'})`,
      });
    }

    if (e.exit_ip) (byExitIp.get(e.exit_ip) || (byExitIp.set(e.exit_ip, []), byExitIp.get(e.exit_ip))).push(e);
    if (e.relay) (byRelay.get(e.relay) || (byRelay.set(e.relay, []), byRelay.get(e.relay))).push(e);
    if (e.direct_wifi_group) {
      (byWifiGroup.get(e.direct_wifi_group) || (byWifiGroup.set(e.direct_wifi_group, []), byWifiGroup.get(e.direct_wifi_group))).push(e);
    }
    if (e.active && e.asn) {
      (byAsnActive.get(e.asn) || (byAsnActive.set(e.asn, []), byAsnActive.get(e.asn))).push(e);
    }
  }

  const hardCollisions = [];
  for (const [ip, list] of [...byExitIp.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length < 2) continue;
    const devices = list.map((e) => e.device_id).sort();
    hardCollisions.push({
      code: 'IP_COLLISION',
      subtype: 'exit_ip',
      severity: 'error',
      key: ip,
      devices,
      detail: `${devices.length} devices share exit_ip ${ip}: ${devices.join(', ')}`,
    });
  }
  for (const [relay, list] of [...byRelay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length < 2) continue;
    const devices = list.map((e) => e.device_id).sort();
    hardCollisions.push({
      code: 'IP_COLLISION',
      subtype: 'relay_endpoint',
      severity: 'error',
      key: relay,
      devices,
      detail: `${devices.length} devices share proxy relay ${relay}: ${devices.join(', ')}`,
    });
  }
  for (const [group, list] of [...byWifiGroup.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length < 2) continue;
    const devices = list.map((e) => e.device_id).sort();
    hardCollisions.push({
      code: 'IP_COLLISION',
      subtype: 'direct_wifi_group',
      severity: 'error',
      key: group,
      devices,
      detail: `${devices.length} direct-Wi-Fi devices share egress group "${group}": ${devices.join(', ')}`,
    });
  }

  const asnCollisions = [];
  for (const [asn, list] of [...byAsnActive.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length < 2) continue;
    const devices = list.map((e) => e.device_id).sort();
    asnCollisions.push({
      code: 'ASN_COLLISION',
      subtype: 'asn',
      severity: asnSeverity,
      key: asn,
      devices,
      detail: `${devices.length} active devices share carrier ASN ${asn}: ${devices.join(', ')}`,
    });
  }

  const collisions = [...hardCollisions, ...asnCollisions];
  const allFindings = [...collisions, ...missingEntries, ...unverifiedEntries, ...drifts];
  const errors = allFindings.filter((f) => f.severity === 'error');
  const warnings = allFindings.filter((f) => f.severity === 'warning');

  const summary = {
    total_devices: entries.length,
    proxied_devices: entries.filter((e) => e.mode === 'proxy').length,
    direct_wifi_devices: entries.filter((e) => e.mode === 'direct_wifi').length,
    distinct_exit_ips: byExitIp.size,
    distinct_asns: byAsnActive.size,
    ip_collisions: hardCollisions.length,
    asn_collisions: asnCollisions.length,
    missing_entries: missingEntries.length,
    unverified_entries: unverifiedEntries.length,
    exit_drifts: drifts.length,
  };

  return {
    ok: errors.length === 0,
    hard_collisions: hardCollisions,
    asn_collisions: asnCollisions,
    missing_entries: missingEntries,
    unverified_entries: unverifiedEntries,
    drifts,
    collisions,
    errors,
    warnings,
    summary,
    entries,
  };
}

// Groups of phones that leave through the same exit, relay or Wi-Fi. The pacer never puts a standby to work beside its own group.
const sharedExits = (config = loadPhoneProxies()) => detectProxyCollisions(config).hard_collisions.map((c) => c.devices);

async function auditFleetProxyIsolation(config = null, opts = {}) {
  const map = config && typeof config === 'object' ? config : loadPhoneProxies(opts.configFile);
  const policy = map && typeof map._policy === 'object' ? map._policy : {};
  const asnSeverity = opts.asnSeverity ?? policy.asn_collision_severity ?? DEFAULT_ASN_SEVERITY;

  let registered = Array.isArray(opts.registeredDevices) ? [...opts.registeredDevices] : [];
  if (!registered.length && opts.db) {
    try {
      registered = opts.db.prepare("SELECT id FROM devices WHERE kind='android' ORDER BY id").all().map((r) => r.id);
    } catch { /* ignore */ }
  }

  const ids = new Set();
  for (const key of Object.keys(map || {})) {
    if (!key.startsWith('_')) ids.add(key);
  }
  for (const id of registered) ids.add(id);

  const activeSet = opts.activeDeviceIds
    ? new Set(Array.isArray(opts.activeDeviceIds) ? opts.activeDeviceIds : [...opts.activeDeviceIds])
    : null;

  const useLive = typeof opts.resolveExit === 'function' || (opts.live === true && !process.env.NODE_TEST_CONTEXT);
  const resolver = typeof opts.resolveExit === 'function' ? opts.resolveExit : resolveLiveExit;

  const sortedIds = [...ids].sort();
  const entries = await Promise.all(sortedIds.map(async (deviceId) => {
    const spec = map?.[deviceId] || null;
    let live = null;
    if (useLive) {
      try {
        live = await resolver(deviceId, spec, opts.liveOptions || {});
      } catch (err) {
        live = { ok: false, error: err?.code || 'LIVE_PROBE_ERROR' };
      }
    }
    return normalizeProxyEntry(deviceId, spec, live, { active: activeSet ? activeSet.has(deviceId) : undefined });
  }));

  const audit = detectProxyCollisions(entries, { ...opts, asnSeverity, registeredDevices: registered });
  return {
    ...audit,
    checked_at: opts.now ?? Date.now(),
  };
}

function formatCollisionSummary(audit) {
  if (!audit) return null;
  const parts = [];
  for (const c of audit.hard_collisions || []) parts.push(`${c.code}(${c.subtype}:${c.key}) [${c.devices.join(', ')}]`);
  for (const c of audit.asn_collisions || []) parts.push(`${c.code}(${c.key}) [${c.devices.join(', ')}]`);
  return parts.length ? parts.join('; ') : 'ok';
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_ASN_SEVERITY,
  NETWORK_SUSPECT_CODES,
  loadPhoneProxies,
  tcpReachable,
  adbPidAlive,
  probePhoneProxy,
  normalizeIp,
  normalizeAsn,
  expectedExit,
  normalizeProxyEntry,
  resolveLiveExit,
  detectProxyCollisions,
  sharedExits,
  auditFleetProxyIsolation,
  formatCollisionSummary,
};

