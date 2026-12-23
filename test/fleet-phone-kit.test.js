'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const phoneDir = path.join(root, 'deploy', 'phone');
const proxyDir = path.join(phoneDir, 'proxy');
const provisionDir = path.join(phoneDir, 'provision');

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function makeTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExec(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeMockAdb(dir, {
  state = 'device',
  singboxPid = '4321',
  appUid = '10248',
  configMode = '600',
  appIp = '198.51.100.42',
  shellIp = '203.0.113.10',
  natRules = '-A OUTPUT -m owner --uid-owner 10248 -j XHS_PROXY_TCP\n-A XHS_PROXY_TCP -p tcp -j REDIRECT --to-ports 1536',
  killRules = '-A OUTPUT -m owner --uid-owner 10248 -j XHS_PROXY_KILL\n-A XHS_PROXY_KILL -p udp -j REJECT --reject-with icmp-port-unreachable',
  v6Rules = '-A OUTPUT -m owner --uid-owner 10248 -j XHS_PROXY_V6KILL\n-A XHS_PROXY_V6KILL -j REJECT --reject-with icmp6-adm-prohibited',
  denylistEnabled = false,
  denylistPkgs = ['com.example.existing|com.example.existing'],
  zygisk = '1',
  failInstallSu = false,
} = {}) {
  const logFile = path.join(dir, 'adb.log');
  const stateFile = path.join(dir, 'adb-state.json');
  const pushedDir = path.join(dir, 'pushed');
  fs.mkdirSync(pushedDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({
    state, singboxPid, appUid, configMode, appIp, shellIp,
    natRules, killRules, v6Rules, denylistEnabled, denylistPkgs, zygisk, failInstallSu,
  }));

  const adbBin = writeExec(path.join(dir, 'mock-adb'), `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const stateFile = ${JSON.stringify(stateFile)};
const pushedDir = ${JSON.stringify(pushedDir)};
fs.appendFileSync(logFile, JSON.stringify(args) + '\\n');
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

if (args.includes('kill-server') || args.includes('reboot')) {
  console.error('FORBIDDEN_ADB_ACTION');
  process.exit(99);
}

let i = 0;
let serial = '';
if (args[0] === '-s') { serial = args[1] || ''; i = 2; }
const cmd = args[i] || '';
const rest = args.slice(i + 1);

if (cmd === 'get-state') {
  if (st.state !== 'device') process.exit(1);
  process.stdout.write(st.state + '\\n');
  process.exit(0);
}
if (cmd === 'push') {
  const src = rest[0], dst = rest[1] || '';
  const base = path.basename(dst);
  fs.copyFileSync(src, path.join(pushedDir, base));
  process.stdout.write('1 file pushed\\n');
  process.exit(0);
}
if (cmd === 'shell') {
  const line = rest.join(' ');
  if (/\\breboot\\b/.test(line)) { console.error('FORBIDDEN_REBOOT'); process.exit(99); }
  if (line === 'pidof sing-box') {
    if (!st.singboxPid) process.exit(1);
    process.stdout.write(st.singboxPid + '\\n');
    process.exit(0);
  }
  if (line.startsWith('pm list packages -U ')) {
    const pkg = line.slice('pm list packages -U '.length).trim();
    if (!st.appUid) process.exit(0);
    process.stdout.write('package:' + pkg + ' uid:' + st.appUid + '\\n');
    process.exit(0);
  }
  if (line.includes('iptables -t nat -S')) { process.stdout.write(st.natRules + '\\n'); process.exit(0); }
  if (line.includes('iptables -t filter -S')) { process.stdout.write(st.killRules + '\\n'); process.exit(0); }
  if (line.includes('ip6tables -t filter -S')) { process.stdout.write(st.v6Rules + '\\n'); process.exit(0); }
  if (line.includes('stat -c %a') && line.includes('config.json')) { process.stdout.write(st.configMode + '\\n'); process.exit(0); }
  if (/^su \\d+ -c .*curl/.test(line)) { process.stdout.write('Current IP: ' + st.appIp + '\\n'); process.exit(0); }
  if (line.startsWith('curl ')) { process.stdout.write('Current IP: ' + st.shellIp + '\\n'); process.exit(0); }
  if (line === 'su -v') { process.stdout.write('27.0:MAGISKSU\\n'); process.exit(0); }
  if (line.includes('magisk -v')) { process.stdout.write('27.0:MAGISK\\n'); process.exit(0); }
  if (line.includes('SELECT key,value FROM settings')) { process.stdout.write('key=zygisk|value=' + st.zygisk + '\\n'); process.exit(0); }
  if (line.includes('magisk --denylist status')) {
    process.stdout.write(st.denylistEnabled ? 'Denylist is enabled\\n' : 'Denylist is disabled\\n');
    process.exit(0);
  }
  if (line.includes('magisk --denylist ls')) {
    process.stdout.write(st.denylistPkgs.join('\\n') + (st.denylistPkgs.length ? '\\n' : ''));
    process.exit(0);
  }
  if (line.includes('magisk --denylist enable')) {
    st.denylistEnabled = true;
    fs.writeFileSync(stateFile, JSON.stringify(st));
    process.exit(0);
  }
  const addMatch = line.match(/magisk --denylist add ([A-Za-z0-9._]+)/);
  if (addMatch) {
    st.denylistPkgs.push(addMatch[1] + '|' + addMatch[1]);
    fs.writeFileSync(stateFile, JSON.stringify(st));
    process.exit(0);
  }
  if (line.includes('getprop ro.product.model')) { process.stdout.write('MOCK-PHONE-5\\n'); process.exit(0); }
  if (line.includes('getprop ro.build.version.release')) { process.stdout.write('13\\n'); process.exit(0); }
  if (line.includes('getprop ro.build.version.sdk')) { process.stdout.write('33\\n'); process.exit(0); }
  if (line.includes('getprop ro.product.cpu.abi')) { process.stdout.write('arm64-v8a\\n'); process.exit(0); }
  if (line.includes('dumpsys battery')) {
    process.stdout.write('  AC powered: false\\n  USB powered: true\\n  level: 62\\n  temperature: 310\\n');
    process.exit(0);
  }
  if (line.includes('dumpsys package ')) { process.stdout.write('    versionName=9.51.0\\n'); process.exit(0); }
  if (line.includes('ls /data/local/tmp/*frida*')) { process.stdout.write('/data/local/tmp/frida-server\\n'); process.exit(0); }
  if (line.includes('pgrep -f frida')) { process.stdout.write('8888\\n'); process.exit(0); }
  if (st.failInstallSu && line.startsWith('su -c') && line.includes('mv -f')) {
    console.error('MOCK_SU_INSTALL_FAILED');
    process.exit(1);
  }
  process.exit(0);
}
process.exit(0);
`);

  const readLog = () => (fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : []);
  return { adbBin, readLog, pushedDir, stateFile };
}

test('all shell scripts under deploy/phone pass sh -n and bash -n', () => {
  const scripts = listFiles(phoneDir).filter((f) => f.endsWith('.sh'));
  assert.ok(scripts.length >= 8, `expected >=8 scripts, got ${scripts.length}`);
  for (const script of scripts) {
    for (const shell of ['sh', 'bash']) {
      const res = spawnSync(shell, ['-n', script], { encoding: 'utf8' });
      assert.equal(res.status, 0, `${shell} -n failed for ${path.relative(root, script)}: ${res.stderr}`);
    }
  }
});

test('config.template.json renders valid sing-box 1.14+ JSON for socks and http upstreams', () => {
  const tpl = fs.readFileSync(path.join(proxyDir, 'config.template.json'), 'utf8');
  for (const proxyType of ['socks', 'http']) {
    const rendered = tpl
      .replaceAll('${LOG_LEVEL}', 'warn')
      .replaceAll('${PROXY_DIR}', '/data/adb/xhs-proxy')
      .replaceAll('${DNS_SERVER}', '223.5.5.5')
      .replaceAll('${LISTEN_PORT}', '1536')
      .replaceAll('${PROXY_TYPE}', proxyType)
      .replaceAll('${PROXY_HOST}', 'proxy.example.invalid')
      .replaceAll('${PROXY_PORT}', '1080')
      .replaceAll('${PROXY_USER}', 'demo-user')
      .replaceAll('${PROXY_PASS}', 'demo-pass')
      ;
    assert.doesNotMatch(rendered, /\$\{[A-Z0-9_]+\}/);
    const parsed = JSON.parse(rendered);
    assert.equal(parsed.dns.strategy, 'ipv4_only');
    assert.equal(parsed.dns.servers[0].type, 'udp');
    assert.equal(parsed.inbounds[0].type, 'redirect');
    assert.equal(parsed.inbounds[0].listen, '127.0.0.1');
    assert.equal(parsed.inbounds[0].listen_port, 1536);
    assert.equal(parsed.outbounds[0].type, proxyType);
    assert.equal(parsed.outbounds[0].server, 'proxy.example.invalid');
    assert.equal(parsed.outbounds[0].server_port, 1080);
    assert.equal(parsed.outbounds[1].type, 'direct');
    assert.ok(parsed.route.rules.some((r) => r.action === 'sniff'));
    assert.ok(parsed.route.rules.some((r) => r.ip_is_private === true && r.outbound === 'direct'));
    assert.equal(parsed.route.final, 'upstream-proxy');
  }
});

test('deploy/phone has zero hardcoded secrets, real serials/IPs, hardcoded UID 10024, adb kill-server, or reboot calls', () => {
  const forbidden = [
    /7e9c701e/i,
    /c7dee0b3/i,
    /ip3366\.net/i,
    /qiyunip/i,
    /180\.158\.24\.227/,
    /223\.167\.57\.166/,
    /202612132329229925/,
    /XHS_UID=10024/,
  ];
  const files = listFiles(phoneDir);
  for (const file of files) {
    const rel = path.relative(root, file);
    const text = fs.readFileSync(file, 'utf8');
    for (const re of forbidden) {
      assert.doesNotMatch(text, re, `forbidden literal ${re} found in ${rel}`);
    }
    if (file.endsWith('.sh')) {
      const codeLines = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
      assert.doesNotMatch(codeLines, /adb\b[^\n]*\bkill-server\b/, `adb kill-server found in ${rel}`);
      assert.doesNotMatch(codeLines, /\b(adb\s+[^\n]*reboot|fastboot|systemctl\s+restart)\b/, `unsafe reboot/flash in ${rel}`);
    }
  }
});

test('start.sh resolves UID dynamically, enforces Fail-Closed Kill-Switch on failure, and stop.sh cleans up idempotently', (t) => {
  const dir = makeTmp(t, 'phone-proxy-rt-');
  const binDir = path.join(dir, 'bin');
  const stateDir = path.join(dir, 'xhs-proxy');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const iptLog = path.join(dir, 'ipt.log');
  const procTcp = path.join(dir, 'proc_net_tcp');
  fs.writeFileSync(procTcp, '');
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ inbounds: [{ listen_port: 1536 }] }));

  // Mock pm, iptables, ip6tables
  writeExec(path.join(binDir, 'pm'), `#!/usr/bin/env sh
if [ "\${MOCK_UID:-10321}" = "NONE" ]; then exit 0; fi
echo "package:com.xingin.xhs uid:\${MOCK_UID:-10321}"
`);
  const mockIpt = (name) => writeExec(path.join(binDir, name), `#!/usr/bin/env sh
echo "${name} $*" >> ${JSON.stringify(iptLog)}
if [ "$3" = "-S" ] && [ "$4" = "OUTPUT" ]; then
  echo "-A OUTPUT -m owner --uid-owner \${MOCK_UID:-10321} -j XHS_PROXY_TCP"
  echo "-A OUTPUT -m owner --uid-owner \${MOCK_UID:-10321} -j XHS_PROXY_KILL"
  echo "-A OUTPUT -m owner --uid-owner \${MOCK_UID:-10321} -j XHS_PROXY_V6KILL"
  exit 0
fi
if [ "$3" = "-D" ]; then
  # Real iptables exits 1 once no matching rule remains.
  exit 1
fi
exit 0
`);
  mockIpt('iptables');
  mockIpt('ip6tables');

  // Mock sing-box supporting fail-check, fail-listen, and healthy modes.
  const mockSb = writeExec(path.join(stateDir, 'sing-box'), `#!/usr/bin/env sh
if [ "$1" = "check" ]; then
  [ "\${SB_MODE:-ok}" = "bad_config" ] && exit 1
  exit 0
fi
if [ "$1" = "run" ]; then
  if [ "\${SB_MODE:-ok}" = "ok" ]; then
    echo "0: 0100007F:0600 00000000:0000 0A" > ${JSON.stringify(procTcp)}
  elif [ "\${SB_MODE:-ok}" = "time_wait_only" ]; then
    echo "0: 0100007F:0600 01020304:01BB 06" > ${JSON.stringify(procTcp)}
  fi
  exec sleep 30
fi
`);

  const baseEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    PROXY_DIR: stateDir,
    SING_BOX_BIN: mockSb,
    PROC_NET_TCP: procTcp,
    WAIT_TICKS: '2',
  };

  // 1. Refuses UID < 10000 (protects root/shell from redirect loop)
  const lowUid = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, MOCK_UID: '2000' }, encoding: 'utf8',
  });
  assert.notEqual(lowUid.status, 0);
  assert.match(lowUid.stderr, /UID \(>=10000\)/);

  // 2. Fail-Closed Kill-Switch on sing-box config check failure
  fs.writeFileSync(iptLog, '');
  const failCfg = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, SB_MODE: 'bad_config', MOCK_UID: '10321' }, encoding: 'utf8',
  });
  assert.notEqual(failCfg.status, 0);
  assert.match(failCfg.stderr, /FAIL_CLOSED/);
  const failRules = fs.readFileSync(iptLog, 'utf8');
  assert.match(failRules, /iptables -t filter -A XHS_PROXY_KILL -p tcp -j REJECT --reject-with tcp-reset/);
  assert.match(failRules, /iptables -t filter -A XHS_PROXY_KILL -p udp -j REJECT/);
  assert.match(failRules, /ip6tables -t filter -A XHS_PROXY_V6KILL -j REJECT/);
  assert.match(failRules, /--uid-owner 10321 -j XHS_PROXY_KILL/);

  // 3. Fail-Closed Kill-Switch on listen failure (and rejects TIME_WAIT / non-LISTEN sockets)
  fs.writeFileSync(iptLog, '');
  fs.writeFileSync(procTcp, '');
  const failListen = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, SB_MODE: 'time_wait_only', MOCK_UID: '10321' }, encoding: 'utf8',
  });
  assert.notEqual(failListen.status, 0);
  assert.match(failListen.stderr, /FAIL_CLOSED/);
  assert.match(fs.readFileSync(iptLog, 'utf8'), /XHS_PROXY_KILL -p tcp -j REJECT/);

  // 4. Clean start transitions to proxy mode and tracks PID
  fs.writeFileSync(iptLog, '');
  fs.writeFileSync(procTcp, '');
  const okStart = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, SB_MODE: 'ok', MOCK_UID: '10321' }, encoding: 'utf8',
  });
  assert.equal(okStart.status, 0, okStart.stderr);
  assert.match(okStart.stdout, /STARTED_OK pkg=com\.xingin\.xhs uid=10321 port=1536 pid=\d+/);
  const pid = Number(fs.readFileSync(path.join(stateDir, 'sing-box.pid'), 'utf8').trim());
  assert.ok(pid > 0);
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  const okRules = fs.readFileSync(iptLog, 'utf8');
  assert.match(okRules, /iptables -t nat -A XHS_PROXY_TCP -d 192\.168\.0\.0\/16 -j RETURN/);
  assert.match(okRules, /iptables -t nat -A XHS_PROXY_TCP -p tcp -j REDIRECT --to-ports 1536/);

  // 5. Idempotent stop.sh tears down only XHS_PROXY_* chains and stops PID cleanly
  fs.writeFileSync(iptLog, '');
  const stop1 = spawnSync('sh', [path.join(proxyDir, 'stop.sh')], { env: baseEnv, encoding: 'utf8' });
  assert.equal(stop1.status, 0, stop1.stderr);
  assert.match(stop1.stdout, /STOPPED_OK/);
  assert.equal(fs.existsSync(path.join(stateDir, 'sing-box.pid')), false);
  const stopLog = fs.readFileSync(iptLog, 'utf8');
  assert.match(stopLog, /iptables -t nat -X XHS_PROXY_TCP/);
  assert.match(stopLog, /iptables -t filter -X XHS_PROXY_KILL/);
  assert.match(stopLog, /ip6tables -t filter -X XHS_PROXY_V6KILL/);

  const stop2 = spawnSync('sh', [path.join(proxyDir, 'stop.sh')], { env: baseEnv, encoding: 'utf8' });
  assert.equal(stop2.status, 0, stop2.stderr);
});

test('install.sh defaults to --dry-run, enforces SHA-256, sets chmod 600, and never leaks credentials', (t) => {
  const dir = makeTmp(t, 'phone-proxy-install-');
  const mock = makeMockAdb(dir);
  const secretPass = 'S3cr3t/P@ss&"quoted"!';
  const envFile = path.join(dir, 'proxy.env');
  fs.writeFileSync(envFile, [
    'PROXY_TYPE=socks',
    'PROXY_HOST=relay.example.invalid',
    'PROXY_PORT=1080',
    'PROXY_USER=fleet_user_1',
    `PROXY_PASS=${secretPass}`,
    'LISTEN_PORT=1536',
  ].join('\n'), { mode: 0o600 });

  const fakeBin = path.join(dir, 'sing-box-arm64');
  fs.writeFileSync(fakeBin, 'mock-sing-box-binary-bytes');
  const goodSha = crypto.createHash('sha256').update('mock-sing-box-binary-bytes').digest('hex');
  const badSha = '0'.repeat(64);

  const runInstall = (args, extraEnv = {}) => spawnSync('sh', [path.join(proxyDir, 'install.sh'), ...args], {
    env: { ...process.env, ADB_PATH: mock.adbBin, ...extraEnv },
    encoding: 'utf8',
  });

  // Missing --serial fails
  assert.notEqual(runInstall(['--config-file', envFile]).status, 0);

  // Missing config / PROXY_HOST fails
  assert.notEqual(runInstall(['--serial', 'MOCK01'], { PROXY_HOST: '', PROXY_PORT: '' }).status, 0);

  // SHA-256 mismatch aborts BEFORE any ADB call
  const badRes = runInstall([
    '--serial', 'MOCK01', '--config-file', envFile,
    '--sing-box-bin', fakeBin, '--sing-box-sha256', badSha, '--apply',
  ]);
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /SHA-256 mismatch/);
  assert.equal(mock.readLog().length, 0);

  // Default mode is --dry-run: zero ADB calls, zero password leak
  const dryRes = runInstall([
    '--serial', 'MOCK01', '--config-file', envFile,
    '--sing-box-bin', fakeBin, '--sing-box-sha256', goodSha,
  ]);
  assert.equal(dryRes.status, 0, dryRes.stderr);
  assert.match(dryRes.stdout, /DRY_RUN_OK/);
  assert.equal(dryRes.stdout.includes(secretPass), false);
  assert.equal(dryRes.stderr.includes(secretPass), false);
  assert.equal(mock.readLog().length, 0);

  // --apply pushes rendered valid JSON, sets chmod 600, installs 99-xhs-proxy.sh, zero password leak
  const applyRes = runInstall([
    '--serial', 'MOCK01', '--config-file', envFile,
    '--sing-box-bin', fakeBin, '--sing-box-sha256', goodSha, '--apply',
  ]);
  assert.equal(applyRes.status, 0, applyRes.stderr);
  assert.match(applyRes.stdout, /INSTALL_OK serial=MOCK01/);
  assert.equal(applyRes.stdout.includes(secretPass), false);
  assert.equal(applyRes.stderr.includes(secretPass), false);

  const pushedCfg = JSON.parse(fs.readFileSync(path.join(mock.pushedDir, 'config.json'), 'utf8'));
  assert.equal(pushedCfg.outbounds[0].server, 'relay.example.invalid');
  assert.equal(pushedCfg.outbounds[0].password, secretPass);
  assert.ok(fs.existsSync(path.join(mock.pushedDir, '99-xhs-proxy.sh')));
  assert.ok(fs.existsSync(path.join(mock.pushedDir, 'sing-box')));

  const adbCalls = mock.readLog().map((a) => a.join(' ')).join('\n');
  assert.equal(adbCalls.includes(secretPass), false);
  assert.match(adbCalls, /chmod 600 '\/data\/adb\/xhs-proxy\/config\.json'/);
  assert.match(adbCalls, /99-xhs-proxy\.sh/);
  assert.doesNotMatch(adbCalls, /kill-server|reboot/);

  // Pre-rendered JSON + --listen-port keeps config.json and proxy.env in sync
  const jsonDir = makeTmp(t, 'phone-proxy-json-port-');
  const mockJson = makeMockAdb(jsonDir);
  const preJson = path.join(jsonDir, 'pre.json');
  fs.writeFileSync(preJson, JSON.stringify({
    inbounds: [{ type: 'redirect', tag: 'uid-redirect-in', listen: '127.0.0.1', listen_port: 1536 }],
    outbounds: [{ type: 'socks', tag: 'upstream-proxy', server: 'relay.example.invalid', server_port: 1080 }],
    route: { rules: [{ action: 'sniff' }], final: 'upstream-proxy' },
  }));
  const jsonRes = spawnSync('sh', [
    path.join(proxyDir, 'install.sh'),
    '--serial', 'MOCK01', '--config-file', preJson, '--listen-port', '2536', '--apply',
  ], { env: { ...process.env, ADB_PATH: mockJson.adbBin }, encoding: 'utf8' });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const syncedCfg = JSON.parse(fs.readFileSync(path.join(mockJson.pushedDir, 'config.json'), 'utf8'));
  const syncedEnv = fs.readFileSync(path.join(mockJson.pushedDir, 'proxy.env'), 'utf8');
  assert.equal(syncedCfg.inbounds[0].listen_port, 2536);
  assert.match(syncedEnv, /^LISTEN_PORT=2536$/m);

  // Device $STAGE is cleaned up if su -c fails during --apply (no stranded credentials)
  const failDir = makeTmp(t, 'phone-proxy-stage-fail-');
  const mockFail = makeMockAdb(failDir, { failInstallSu: true });
  const failRes = spawnSync('sh', [
    path.join(proxyDir, 'install.sh'),
    '--serial', 'MOCK01', '--config-file', envFile, '--apply',
  ], { env: { ...process.env, ADB_PATH: mockFail.adbBin }, encoding: 'utf8' });
  assert.notEqual(failRes.status, 0);
  const failCalls = mockFail.readLog().map((a) => a.join(' '));
  assert.ok(
    failCalls.some((c) => /shell rm -rf '\/data\/local\/tmp\/\.xhs-proxy-stage-\d+'/.test(c)),
    `expected device stage cleanup call, got:\n${failCalls.join('\n')}`,
  );
});

test('verify.sh supports --dry-run, passes on isolated phone, and catches IP leak or stopped sing-box', (t) => {
  const dir = makeTmp(t, 'phone-proxy-verify-');
  const mockOk = makeMockAdb(dir);
  const runVerify = (adbBin, args) => spawnSync('sh', [path.join(proxyDir, 'verify.sh'), ...args], {
    env: { ...process.env, ADB_PATH: adbBin }, encoding: 'utf8',
  });

  // --dry-run makes zero adb calls
  const dry = runVerify(mockOk.adbBin, ['--serial', 'MOCK02', '--check-url', 'https://check.example.invalid', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY_RUN_OK/);
  assert.equal(mockOk.readLog().length, 0);

  // Healthy isolated phone passes
  const ok = runVerify(mockOk.adbBin, ['--serial', 'MOCK02', '--check-url', 'https://check.example.invalid']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /CHECK pidof_sing_box=PASS/);
  assert.match(ok.stdout, /CHECK fail_closed_kill=PASS/);
  assert.match(ok.stdout, /CHECK egress_separation=PASS app_ip=198\.51\.100\.42 shell_ip=203\.0\.113\.10/);
  assert.match(ok.stdout, /VERIFY_OK/);

  // IP leak (app_ip == shell_ip) fails clearly
  const leakDir = makeTmp(t, 'phone-proxy-leak-');
  const mockLeak = makeMockAdb(leakDir, { appIp: '203.0.113.10', shellIp: '203.0.113.10' });
  const leak = runVerify(mockLeak.adbBin, ['--serial', 'MOCK02']);
  assert.notEqual(leak.status, 0);
  assert.match(leak.stdout, /CHECK egress_separation=FAIL ip_leak_detected/);

  // Stopped sing-box fails clearly
  const downDir = makeTmp(t, 'phone-proxy-down-');
  const mockDown = makeMockAdb(downDir, { singboxPid: '' });
  const down = runVerify(mockDown.adbBin, ['--serial', 'MOCK02', '--skip-egress']);
  assert.notEqual(down.status, 0);
  assert.match(down.stdout, /CHECK pidof_sing_box=FAIL/);
});

test('magisk-denylist.sh defaults to audit, previews dry-run, and applies idempotently without reboot', (t) => {
  const dir = makeTmp(t, 'phone-denylist-');
  const mock = makeMockAdb(dir, {
    denylistEnabled: false,
    denylistPkgs: ['com.example.existing|com.example.existing'],
  });
  const runDeny = (args) => spawnSync('sh', [path.join(provisionDir, 'magisk-denylist.sh'), ...args], {
    env: { ...process.env, ADB_PATH: mock.adbBin }, encoding: 'utf8',
  });

  // Invalid package rejected
  assert.notEqual(runDeny(['--serial', 'MOCK03', '--packages', 'bad;cmd']).status, 0);

  // Default audit mode is strictly read-only
  const audit = runDeny(['--serial', 'MOCK03', '--packages', 'com.xingin.xhs,com.example.existing']);
  assert.equal(audit.status, 0, audit.stderr);
  assert.match(audit.stdout, /PACKAGE com\.xingin\.xhs=missing/);
  assert.match(audit.stdout, /PACKAGE com\.example\.existing=present/);
  assert.match(audit.stdout, /AUDIT_OK/);
  const auditCalls = mock.readLog().map((a) => a.join(' ')).join('\n');
  assert.doesNotMatch(auditCalls, /--denylist (enable|add)/);

  // --mode apply --dry-run does not mutate
  const dryApply = runDeny(['--serial', 'MOCK03', '--mode', 'apply', '--dry-run', '--packages', 'com.xingin.xhs,com.example.existing']);
  assert.equal(dryApply.status, 0, dryApply.stderr);
  assert.match(dryApply.stdout, /\[dry-run\] magisk --denylist enable/);
  assert.match(dryApply.stdout, /\[dry-run\] magisk --denylist add com\.xingin\.xhs/);
  assert.match(dryApply.stdout, /com\.example\.existing already in DenyList/);

  // --mode apply enables denylist, adds missing package, skips existing, verifies via ls
  const apply1 = runDeny(['--serial', 'MOCK03', '--mode', 'apply', '--packages', 'com.xingin.xhs,com.example.existing']);
  assert.equal(apply1.status, 0, apply1.stderr);
  assert.match(apply1.stdout, /APPLIED denylist=enabled/);
  assert.match(apply1.stdout, /APPLIED package=com\.xingin\.xhs action=added/);
  assert.match(apply1.stdout, /SKIP package=com\.example\.existing reason=already_present/);
  assert.match(apply1.stdout, /VERIFIED package=com\.xingin\.xhs=present/);
  assert.match(apply1.stdout, /DENYLIST_APPLY_OK/);

  // Second run is idempotent (no new enable/add calls)
  const beforeCount = mock.readLog().length;
  const apply2 = runDeny(['--serial', 'MOCK03', '--mode', 'apply', '--packages', 'com.xingin.xhs,com.example.existing']);
  assert.equal(apply2.status, 0, apply2.stderr);
  assert.match(apply2.stdout, /SKIP denylist=already_enabled/);
  assert.match(apply2.stdout, /SKIP package=com\.xingin\.xhs reason=already_present/);
  const secondCalls = mock.readLog().slice(beforeCount).map((a) => a.join(' ')).join('\n');
  assert.doesNotMatch(secondCalls, /--denylist (enable|add)/);
  assert.doesNotMatch(mock.readLog().map((a) => a.join(' ')).join('\n'), /kill-server|reboot/);
});

test('99-xhs-proxy.sh waits for boot + Wi-Fi and logs start.sh execution to boot.log', (t) => {
  const dir = makeTmp(t, 'phone-boot-hook-');
  const binDir = path.join(dir, 'bin');
  const stateDir = path.join(dir, 'xhs-proxy');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  writeExec(path.join(binDir, 'getprop'), '#!/usr/bin/env sh\necho 1\n');
  writeExec(path.join(binDir, 'ip'), '#!/usr/bin/env sh\necho "    inet 192.0.2.55/24 scope global wlan0"\n');
  writeExec(path.join(stateDir, 'start.sh'), '#!/usr/bin/env sh\necho "MOCK_STARTED_FROM_BOOT"\n');
  const res = spawnSync('sh', [path.join(proxyDir, '99-xhs-proxy.sh')], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PROXY_DIR: stateDir, BOOT_MAX_WAIT: '4', WIFI_MAX_WAIT: '4' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const bootLog = fs.readFileSync(path.join(stateDir, 'boot.log'), 'utf8');
  assert.match(bootLog, /boot_completed=1/);
  assert.match(bootLog, /wifi_ready=1/);
  assert.match(bootLog, /MOCK_STARTED_FROM_BOOT/);
  assert.match(bootLog, /start\.sh exited 0/);
});

test('magisk-denylist.sh supports device-side --local audit mode', (t) => {
  const dir = makeTmp(t, 'phone-denylist-local-');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  writeExec(path.join(binDir, 'su'), `#!/usr/bin/env sh
if [ "$1" = "-v" ]; then echo "27.0:MAGISKSU"; exit 0; fi
if [ "$1" = "-c" ]; then shift; exec sh -c "$1"; fi
`);
  writeExec(path.join(binDir, 'magisk'), `#!/usr/bin/env sh
case "$1" in
  -v) echo "27.0:MAGISK" ;;
  --sqlite) echo "key=zygisk|value=1" ;;
  --denylist)
    if [ "$2" = "status" ]; then echo "Denylist is enabled"; fi
    if [ "$2" = "ls" ]; then echo "com.xingin.xhs|com.xingin.xhs"; fi
    ;;
esac
`);
  const res = spawnSync('sh', [path.join(provisionDir, 'magisk-denylist.sh'), '--local', '--mode', 'audit', '--strict'], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /MAGISK_AUDIT target=local mode=audit/);
  assert.match(res.stdout, /PACKAGE com\.xingin\.xhs=present/);
  assert.match(res.stdout, /AUDIT_OK target=local denylist=enabled missing=0/);
});

test('provision-phone.sh defaults to --dry-run, honors --check-only, and runs full --apply safely', (t) => {
  const dir = makeTmp(t, 'phone-provision-');
  const mock = makeMockAdb(dir, { denylistEnabled: false, denylistPkgs: [] });
  const envFile = path.join(dir, 'fleet-proxy.env');
  fs.writeFileSync(envFile, 'PROXY_HOST=relay5.example.invalid\nPROXY_PORT=1080\nPROXY_USER=u5\nPROXY_PASS=p5secret\n', { mode: 0o600 });

  const runProv = (args) => spawnSync('sh', [path.join(provisionDir, 'provision-phone.sh'), ...args], {
    env: { ...process.env, ADB_PATH: mock.adbBin }, encoding: 'utf8',
  });

  // Missing --serial fails
  assert.notEqual(runProv([]).status, 0);

  // --check-only overrides --apply (zero mutations)
  const checkOnly = runProv(['--serial', 'MOCK05', '--check-only', '--apply', '--with-battery', '--with-denylist']);
  assert.equal(checkOnly.status, 0, checkOnly.stderr);
  assert.match(checkOnly.stdout, /AUDIT_DEVICE serial=MOCK05 model=MOCK-PHONE-5/);
  assert.match(checkOnly.stdout, /CHECK_ONLY_OK/);
  assert.doesNotMatch(mock.readLog().map((a) => a.join(' ')).join('\n'), /push|settings put|--denylist enable/);

  // Default --dry-run previews without mutating
  const dry = runProv(['--serial', 'MOCK05', '--with-battery', '--with-proxy-config', envFile, '--with-denylist']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\[dry-run\] push .*95-charge-limit\.sh/);
  assert.match(dry.stdout, /NOTE battery: with a screen timeout of 60000 ms the guard only acts on heat/);
  assert.doesNotMatch(runProv(['--serial', 'MOCK05', '--with-battery', '--screen-timeout-ms', '2147483647']).stdout, /NOTE battery/);
  assert.match(dry.stdout, /DRY_RUN_PLAN serial=MOCK05/);
  assert.match(dry.stdout, /CHECKLIST_WARNINGS:/);
  assert.match(dry.stdout, /PROVISION_DRY_RUN_OK/);
  assert.equal(dry.stdout.includes('p5secret'), false);
  assert.doesNotMatch(mock.readLog().map((a) => a.join(' ')).join('\n'), /push|settings put|--denylist enable/);

  // Explicit --apply installs battery guard, proxy kit, denylist, and stability toggles
  const apply = runProv([
    '--serial', 'MOCK05', '--with-battery', '--with-proxy-config', envFile, '--with-denylist', '--apply',
  ]);
  assert.equal(apply.status, 0, apply.stderr);
  assert.match(apply.stdout, /PROVISION_BATTERY=applied/);
  assert.match(apply.stdout, /INSTALL_OK serial=MOCK05/);
  assert.match(apply.stdout, /DENYLIST_APPLY_OK target=MOCK05/);
  assert.match(apply.stdout, /PROVISION_STABILITY=applied/);
  assert.match(apply.stdout, /PROVISION_OK serial=MOCK05 mode=apply/);
  assert.equal(apply.stdout.includes('p5secret'), false);

  const allCalls = mock.readLog().map((a) => a.join(' ')).join('\n');
  assert.match(allCalls, /95-charge-limit\.sh/);
  assert.match(allCalls, /settings put global stay_on_while_plugged_in 3/);
  assert.match(allCalls, /magisk --denylist add com\.xingin\.xhs/);
  assert.doesNotMatch(allCalls, /kill-server|reboot/);
  assert.equal(allCalls.includes('p5secret'), false);
});
