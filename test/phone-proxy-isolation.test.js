'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../service/store');
const {
  loadPhoneProxies,
  probePhoneProxy,
  detectProxyCollisions,
  auditFleetProxyIsolation,
  resolveLiveExit,
  formatCollisionSummary,
  normalizeIp,
  normalizeAsn,
} = require('../tools/watcher/phone_proxy');
const { createHealer } = require('../tools/watcher/self_heal');
const checkup = require('../tools/watcher/checkup');
const facts = require('../tools/watcher/facts');
const { Watcher, explainAlert } = require('../tools/watcher/watcher');
const { PLAYBOOKS, standbyProxySafe } = require('../tools/brain/playbook_fleet');

const CLEAN_5_PHONE_CONFIG = {
  'android:p1': {
    serial: 'p1',
    mode: 'direct_wifi',
    direct_wifi_group: 'office-telecom',
    exit_ip: '198.51.100.11',
    asn: 'AS4812',
    isp: 'China Telecom Shanghai',
  },
  'android:p2': {
    serial: 'p2',
    host: 'node1.example.net',
    port: 20581,
    process: 'sing-box',
    exit_ip: '203.0.113.21',
    asn: 'AS17621',
    isp: 'China Unicom Shanghai',
  },
  'android:p3': {
    serial: 'p3',
    host: 'node2.example.net',
    port: 20582,
    process: 'sing-box',
    exit_ip: '203.0.113.22',
    asn: 'AS9808',
    isp: 'China Mobile Shanghai',
  },
  'android:p4': {
    serial: 'p4',
    host: 'node3.example.net',
    port: 20583,
    process: 'sing-box',
    exit_ip: '192.0.2.31',
    asn: 'AS4134',
    isp: 'ChinaNet Backbone',
  },
  'android:p5': {
    serial: 'p5',
    host: 'node4.example.net',
    port: 20584,
    process: 'sing-box',
    exit_ip: '192.0.2.32',
    asn: 'AS17623',
    isp: 'China Unicom Industrial',
  },
};

test('clean 5-phone fleet with distinct exit IPs, relays, and ASNs passes isolation audit', async () => {
  const registered = Object.keys(CLEAN_5_PHONE_CONFIG);
  const audit = await auditFleetProxyIsolation(CLEAN_5_PHONE_CONFIG, { registeredDevices: registered });
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.hard_collisions, []);
  assert.deepEqual(audit.asn_collisions, []);
  assert.deepEqual(audit.missing_entries, []);
  assert.deepEqual(audit.unverified_entries, []);
  assert.equal(audit.summary.total_devices, 5);
  assert.equal(audit.summary.proxied_devices, 4);
  assert.equal(audit.summary.direct_wifi_devices, 1);
  assert.equal(audit.summary.distinct_exit_ips, 5);
  assert.equal(audit.summary.distinct_asns, 5);
  assert.equal(formatCollisionSummary(audit), 'ok');
});

test('detects duplicate exit_ip as hard IP_COLLISION even across different relays', () => {
  const cfg = structuredClone(CLEAN_5_PHONE_CONFIG);
  cfg['android:p3'].exit_ip = cfg['android:p2'].exit_ip; // different host:port, same exit IP

  const res = detectProxyCollisions(cfg);
  assert.equal(res.ok, false);
  assert.equal(res.hard_collisions.length, 1);
  assert.equal(res.hard_collisions[0].code, 'IP_COLLISION');
  assert.equal(res.hard_collisions[0].subtype, 'exit_ip');
  assert.equal(res.hard_collisions[0].severity, 'error');
  assert.deepEqual(res.hard_collisions[0].devices, ['android:p2', 'android:p3']);
  assert.match(formatCollisionSummary(res), /IP_COLLISION\(exit_ip:203\.0\.113\.21\)/);
});

test('detects duplicate host:port relay as hard IP_COLLISION even when exit_ip is absent', () => {
  const cfg = {
    'android:p2': { serial: 'p2', host: 'relay.example.net', port: 20581, process: 'sing-box' },
    'android:p3': { serial: 'p3', host: 'RELAY.EXAMPLE.NET', port: 20581, process: 'sing-box' },
  };
  const res = detectProxyCollisions(cfg);
  assert.equal(res.ok, false);
  assert.equal(res.hard_collisions.length, 1);
  assert.equal(res.hard_collisions[0].code, 'IP_COLLISION');
  assert.equal(res.hard_collisions[0].subtype, 'relay_endpoint');
  assert.equal(res.hard_collisions[0].key, 'relay.example.net:20581');
  assert.deepEqual(res.hard_collisions[0].devices, ['android:p2', 'android:p3']);
  assert.equal(res.unverified_entries.length, 2, 'missing exit_ip flagged as unverified');
});

test('detects shared ASN as warning by default, escalates to error when configured, and ignores inactive standbys', () => {
  const cfg = structuredClone(CLEAN_5_PHONE_CONFIG);
  cfg['android:p3'].asn = 'as17621'; // same ASN as p2 (normalization tested too)

  // Default severity: warning (5-phone fleet enforces distinct IPs, warns on shared ASN)
  const warnRes = detectProxyCollisions(cfg);
  assert.equal(warnRes.ok, true);
  assert.equal(warnRes.hard_collisions.length, 0);
  assert.equal(warnRes.asn_collisions.length, 1);
  assert.equal(warnRes.asn_collisions[0].code, 'ASN_COLLISION');
  assert.equal(warnRes.asn_collisions[0].severity, 'warning');
  assert.equal(warnRes.asn_collisions[0].key, 'AS17621');
  assert.deepEqual(warnRes.asn_collisions[0].devices, ['android:p2', 'android:p3']);

  // Escalated severity via option or _policy
  const errRes = detectProxyCollisions({ ...cfg, _policy: { asn_collision_severity: 'error' } });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.asn_collisions[0].severity, 'error');

  // Inactive hot_standby sharing ASN with an active phone does not fire active ASN_COLLISION
  const inactiveCfg = structuredClone(cfg);
  inactiveCfg['android:p3'].active = false;
  const inactiveRes = detectProxyCollisions(inactiveCfg);
  assert.equal(inactiveRes.asn_collisions.length, 0);
});

test('handles mixed direct-Wi-Fi + proxied phones and catches shared direct_wifi_group & proxy leak onto office Wi-Fi', async () => {
  // Two direct-Wi-Fi phones on the same office Wi-Fi group -> hard IP_COLLISION
  const dualWifi = {
    'android:p1': { serial: 'p1', mode: 'direct_wifi', direct_wifi_group: 'office-telecom' },
    'android:p2': { serial: 'p2', mode: 'direct_wifi', direct_wifi_group: 'office-telecom' },
    'android:p3': { serial: 'p3', host: 'node2.example.net', port: 20582, exit_ip: '203.0.113.22', asn: 'AS9808' },
  };
  const r1 = detectProxyCollisions(dualWifi);
  assert.equal(r1.ok, false);
  assert.equal(r1.hard_collisions.length, 1);
  assert.equal(r1.hard_collisions[0].subtype, 'direct_wifi_group');
  assert.deepEqual(r1.hard_collisions[0].devices, ['android:p1', 'android:p2']);

  // Mixed: 1 direct-Wi-Fi + 1 proxied whose live probe reveals kill-switch leak onto office IP
  const mixed = {
    'android:p1': { serial: 'p1', mode: 'direct_wifi', direct_wifi_group: 'office-telecom', exit_ip: '198.51.100.11', asn: 'AS4812' },
    'android:p2': { serial: 'p2', host: 'node1.example.net', port: 20581, exit_ip: '203.0.113.21', asn: 'AS17621' },
  };
  const leaked = await auditFleetProxyIsolation(mixed, {
    resolveExit: async (id) => (
      id === 'android:p1'
        ? { ok: true, ip: '198.51.100.11', org: 'AS4812 China Telecom' }
        : { ok: true, ip: '198.51.100.11', org: 'AS4812 China Telecom' } // proxy leaked to office Wi-Fi!
    ),
  });
  assert.equal(leaked.ok, false);
  assert.equal(leaked.hard_collisions[0].code, 'IP_COLLISION');
  assert.equal(leaked.hard_collisions[0].subtype, 'exit_ip');
  assert.equal(leaked.asn_collisions[0].code, 'ASN_COLLISION');
  assert.equal(leaked.drifts.length, 1);
  assert.equal(leaked.drifts[0].device, 'android:p2');
});

test('live probe overrides static config, falls back cleanly on probe failure, and flags missing registered phones', async () => {
  const cfg = {
    'android:p1': { serial: 'p1', host: 'n1.example.net', port: 10001, exit_ip: '203.0.113.1', asn: 'AS100' },
    'android:p2': { serial: 'p2', host: 'n2.example.net', port: 10002, exit_ip: '203.0.113.2', asn: 'AS200' },
  };
  const audit = await auditFleetProxyIsolation(cfg, {
    registeredDevices: ['android:p1', 'android:p2', 'android:p3'],
    resolveExit: async (id) => {
      if (id === 'android:p1') return { ok: true, exit_ip: '203.0.113.99', asn: 'AS999' };
      if (id === 'android:p2') throw new Error('adb timeout');
      return { ok: false, error: 'EXIT_UNREACHABLE' };
    },
  });
  assert.equal(audit.ok, true);
  const e1 = audit.entries.find((e) => e.device_id === 'android:p1');
  const e2 = audit.entries.find((e) => e.device_id === 'android:p2');
  const e3 = audit.entries.find((e) => e.device_id === 'android:p3');
  assert.equal(e1.exit_ip, '203.0.113.99');
  assert.equal(e1.exit_source, 'live');
  assert.equal(e1.ip_drift, true);
  assert.equal(e2.exit_ip, '203.0.113.2', 'falls back to static config when live probe throws');
  assert.equal(e2.exit_source, 'config');
  assert.equal(e2.live_error, 'LIVE_PROBE_ERROR');
  assert.equal(e3.configured, false);
  assert.equal(audit.missing_entries.length, 1);
  assert.equal(audit.missing_entries[0].device, 'android:p3');
  assert.equal(normalizeIp('not an ip'), null);
  assert.equal(normalizeAsn('17621'), 'AS17621');
});

test('a new address in the pinned ASN is no drift, a pinned address alone is exact, and an answer without an ASN proves no pin', async () => {
  const audit = (spec, live) => auditFleetProxyIsolation({ 'android:p1': { serial: 'p1', host: 'n1.example.net', port: 10001, ...spec } }, { resolveExit: async () => ({ ok: true, ...live }) });
  const codes = async (spec, live) => (await audit(spec, live)).warnings.map((w) => w.code);
  const both = { exit_ip: '203.0.113.1', asn: 'AS100' };
  assert.deepEqual(await codes(both, { ip: '203.0.113.9', org: 'AS100 Operator' }), []);
  assert.deepEqual(await codes(both, { ip: '203.0.113.9', org: 'AS200 Other' }), ['PROXY_EXIT_DRIFT']);
  assert.deepEqual(await codes(both, { ip: '203.0.113.9' }), ['PROXY_EXIT_DRIFT']);
  assert.deepEqual(await codes(both, { ip: '203.0.113.1' }), []);
  assert.deepEqual(await codes({ exit_ip: '203.0.113.1' }, { ip: '203.0.113.9', org: 'AS100 Operator' }), ['PROXY_EXIT_DRIFT']);
  assert.deepEqual(await codes({ asn: 'AS100' }, { ip: '203.0.113.9', org: 'AS100 Operator' }), []);
  assert.deepEqual(await codes({ asn: 'AS100' }, { ip: '203.0.113.9' }), ['PROXY_EXIT_UNVERIFIED']);
  const rotated = await auditFleetProxyIsolation({ 'android:p1': { serial: 'p1', host: 'a.example.net', port: 1, asn: 'AS100' }, 'android:p2': { serial: 'p2', host: 'b.example.net', port: 1, asn: 'AS100' } }, { resolveExit: async () => ({ ok: true, ip: '203.0.113.9', org: 'AS100 Operator' }) });
  assert.deepEqual(rotated.hard_collisions.map((c) => [c.subtype, c.devices]), [['exit_ip', ['android:p1', 'android:p2']]], 'two lines that rotated onto one address collide');
});

test('existing config/phone-proxies.json OPPO entry stays backward compatible with zero secrets', async () => {
  const realFile = path.join(__dirname, '..', 'config', 'phone-proxies.json');
  const raw = fs.readFileSync(realFile, 'utf8');
  assert.doesNotMatch(raw, /password|passwd|secret|token|credential/i, 'zero secrets in config/phone-proxies.json');

  const cfg = loadPhoneProxies(realFile);
  const oppo = cfg['android:c7dee0b3'];
  assert.ok(oppo);
  assert.equal(oppo.serial, 'c7dee0b3');
  assert.equal(oppo.host, 'smart10.ip3366.net');
  assert.equal(oppo.port, 20581);
  assert.equal(oppo.process, 'sing-box');

  const healthy = await probePhoneProxy('android:c7dee0b3', { config: cfg, pidCheck: async () => true, tcpCheck: async () => true });
  assert.deepEqual(healthy, { configured: true, ok: true, reason: null, detail: 'smart10.ip3366.net:20581 ok' });

  // direct_wifi entry returns unconfigured for sing-box process probe
  const direct = await probePhoneProxy('android:p1', { config: CLEAN_5_PHONE_CONFIG });
  assert.deepEqual(direct, { configured: false, ok: true, reason: null });
});

test('read-only integration with checkup, facts, watcher, and playbook_fleet promote_hot_standby', async () => {
  const now = Date.parse('2026-12-22T14:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  const xhs = [{ platform: 'xiaohongshu', operation: 'profile.posts' }];
  store.register({ id: 'android:p1', kind: 'android', serial: 'p1', capabilities: xhs });
  store.register({ id: 'android:p2', kind: 'android', serial: 'p2', capabilities: xhs });
  store.register({ id: 'android:p3', kind: 'android', serial: 'p3', capabilities: xhs });

  const badCfg = {
    'android:p1': { serial: 'p1', host: 'n1.example.net', port: 10001, exit_ip: '203.0.113.50', asn: 'AS17621' },
    'android:p2': { serial: 'p2', host: 'n2.example.net', port: 10002, exit_ip: '203.0.113.50', asn: 'AS17621' },
    'android:p3': { serial: 'p3', host: 'n3.example.net', port: 10003, exit_ip: '203.0.113.51', asn: 'AS9808' },
  };

  // 1. checkup.gather surfaces IP_COLLISION (must:true) and ASN_COLLISION (infra warning)
  const gathered = checkup.gather(store.db, { now, from: now - 3 * 3600000, units: [], proxyConfig: badCfg });
  const ipFinding = gathered.findings.find((f) => f.kind === 'proxy_ip_collision');
  const asnFinding = gathered.findings.find((f) => f.kind === 'proxy_asn_collision');
  assert.ok(ipFinding && ipFinding.must === true && ipFinding.code === 'IP_COLLISION');
  assert.ok(asnFinding && asnFinding.tier === 'infra' && asnFinding.code === 'ASN_COLLISION');
  assert.equal(gathered.proxy_isolation.ip_collisions, 1);
  assert.equal(gathered.proxy_isolation.asn_collisions, 1);

  // 2. facts.incidentFacts emits shared_exit_ip candidate on platform signal
  const factRes = facts.incidentFacts(
    { device: 'android:p1', code: 'VERIFICATION_REQUIRED', op: 'profile.posts' },
    { items: [], gaps_s: [] },
    [],
    { proxyCollision: { ip_collision: true, asn_collision: true, peers: ['android:p2'] } },
  );
  assert.equal(factRes.facts.proxy_ip_collision, true);
  assert.ok(factRes.candidates.some((c) => c.id === 'shared_exit_ip'));
  assert.ok(facts.GLOSSARY.IP_COLLISION);
  assert.ok(facts.GLOSSARY.ASN_COLLISION);

  // 3. watcher.explainAlert & auditProxyIsolation
  assert.match(explainAlert('PROXY_IP_COLLISION:exit_ip'), /proxy IP\/endpoint collision/);
  const w = Object.create(Watcher.prototype);
  w.db = store.db;
  w.now = () => now;
  const wAudit = await w.auditProxyIsolation({ config: badCfg });
  assert.equal(wAudit.ok, false);
  assert.equal(wAudit.hard_collisions.length, 1);

  // 4. playbook_fleet.promote_hot_standby blocks promoting a standby that collides with a ready active phone
  store.db.prepare("UPDATE devices SET faults='{\"xiaohongshu\":\"VERIFICATION_REQUIRED\"}' WHERE id='android:p3'").run();
  const ctxColliding = {
    db: store.db,
    now: () => now,
    standbys: () => ['android:p2'],
    proxyConfig: badCfg,
  };
  assert.equal(standbyProxySafe(ctxColliding, 'android:p2', 'android:p3'), false);
  assert.equal(
    PLAYBOOKS['fleet.promote_hot_standby'].check({ standby_id: 'android:p2', for_device_id: 'android:p3' }, ctxColliding),
    'PROXY_IP_COLLISION',
  );

  // Clean proxy config allows promotion
  const cleanCtx = { ...ctxColliding, proxyConfig: CLEAN_5_PHONE_CONFIG };
  assert.equal(standbyProxySafe(cleanCtx, 'android:p2', 'android:p3'), true);
  assert.equal(
    PLAYBOOKS['fleet.promote_hot_standby'].check({ standby_id: 'android:p2', for_device_id: 'android:p3' }, cleanCtx),
    null,
  );

  // 5. createHealer wires proxyConfig through to PlaybookExecutor ctx
  const healer = createHealer({
    runtime: '/tmp/unused-healer-test',
    env: () => ({}),
    db: store.db,
    now: () => now,
    brain: () => null,
    episodeBase: () => ({}),
    noteTrip: () => {},
    serviceCall: async () => ({ ok: false }),
    llmSource: () => null,
    visionLog: () => null,
    setProxyClosed: () => {},
    state: {},
    proxyConfig: badCfg,
  }, { standbys: () => ['android:p2'] });
  assert.equal(
    PLAYBOOKS['fleet.promote_hot_standby'].check({ standby_id: 'android:p2', for_device_id: 'android:p3' }, healer.ctx),
    'PROXY_IP_COLLISION',
  );
  store.close();
});

test('resolveLiveExit matches exact package with >5-digit UIDs and fails closed when proxied phone UID is missing', async () => {
  // Exact package match ignores substring package and handles >5-digit multi-user UID
  const calls1 = [];
  const mockExecExact = (_bin, args, _opts, cb) => {
    calls1.push(args);
    const cmd = args.at(-1);
    if (cmd.startsWith('pm list packages')) {
      return cb(null, 'package:com.xingin.xhs.helper uid:10099\npackage:com.xingin.xhs uid:1010234\n');
    }
    assert.match(cmd, /^su 1010234 -c 'curl /);
    return cb(null, JSON.stringify({ ip: '203.0.113.77', org: 'AS17621 China Unicom' }));
  };
  const r1 = await resolveLiveExit('android:p2', { serial: 'p2', host: 'n1.example.net', port: 20581 }, { execFileImpl: mockExecExact });
  assert.deepEqual(r1, { ok: true, exit_ip: '203.0.113.77', asn: 'AS17621', isp: 'AS17621 China Unicom' });
  assert.equal(calls1.length, 2);

  // Fail-closed: missing exact package UID on proxied phone must NOT fall back to unproxied shell curl
  const calls2 = [];
  const mockExecMissingUid = (_bin, args, _opts, cb) => {
    calls2.push(args);
    return cb(null, 'package:com.xingin.xhs.helper uid:10099\n');
  };
  const r2 = await resolveLiveExit('android:p2', { serial: 'p2', host: 'n1.example.net', port: 20581 }, { execFileImpl: mockExecMissingUid });
  assert.deepEqual(r2, { ok: false, error: 'UID_NOT_FOUND' });
  assert.equal(calls2.length, 1, 'must not invoke unproxied shell curl on proxied phone when UID is missing');

  // Direct Wi-Fi phone without target package UID still allows shell curl fallback
  const calls3 = [];
  const mockExecDirect = (_bin, args, _opts, cb) => {
    calls3.push(args);
    const cmd = args.at(-1);
    if (cmd.startsWith('pm list packages')) return cb(null, '');
    assert.match(cmd, /^curl -s -m /);
    return cb(null, JSON.stringify({ ip: '198.51.100.11', org: 'AS4812 China Telecom' }));
  };
  const r3 = await resolveLiveExit('android:p1', { serial: 'p1', mode: 'direct_wifi', direct_wifi_group: 'office' }, { execFileImpl: mockExecDirect });
  assert.deepEqual(r3, { ok: true, exit_ip: '198.51.100.11', asn: 'AS4812', isp: 'AS4812 China Telecom' });
  assert.equal(calls3.length, 2);

  // Rejects shell-unsafe serial/pkg/url before invoking execFileImpl
  let invoked = false;
  const neverExec = () => { invoked = true; };
  assert.deepEqual(await resolveLiveExit('android:bad;id', {}, { execFileImpl: neverExec }), { ok: false, error: 'INVALID_SERIAL' });
  assert.deepEqual(await resolveLiveExit('android:p1', {}, { pkg: 'bad;id', execFileImpl: neverExec }), { ok: false, error: 'INVALID_PACKAGE' });
  assert.deepEqual(await resolveLiveExit('android:p1', {}, { checkUrl: "https://x.test/'$(id)", execFileImpl: neverExec }), { ok: false, error: 'INVALID_CHECK_URL' });
  assert.equal(invoked, false);
});

