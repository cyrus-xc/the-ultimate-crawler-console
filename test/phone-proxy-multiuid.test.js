'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PhoneRuntime, foregroundMainPid } = require('../adapters/xhs-phone/runtime');

const root = path.join(__dirname, '..');
const proxyDir = path.join(root, 'deploy', 'phone', 'proxy');

function makeTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExec(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeRuntimeFixture(t, { pkg, version, running = true, contract, preserveExistingServer = false }) {
  const dir = makeTmp(t, 'phone-rt-multi-');
  const binary = path.join(dir, 'frida');
  fs.writeFileSync(binary, 'fixture');
  const sha = crypto.createHash('sha256').update('fixture').digest('hex');
  const calls = [];
  const state = { running, start: '12345', version, appPid: '321', forward: false };
  const stat = () => `900 (frida server) ${['S', ...Array(18).fill('0'), state.start].join(' ')}`;
  const adb = {
    serial: 's',
    devices: async () => [{ serial: 's', state: 'device' }],
    wait: async () => {},
    shell: async (...args) => {
      calls.push(args);
      if (args[0] === 'pidof') return args[1] === pkg ? state.appPid : (state.running ? '900' : '');
      if (args[0] === 'dumpsys' && args[1] === 'package') return state.version ? `versionName=${state.version}` : '';
      if (args[0] === 'dumpsys') {
        return `mResumedActivity: ActivityRecord{abc u0 ${pkg}/.Main}\n * Hist #0: ActivityRecord{abc u0 ${pkg}/.Main}\n app=ProcessRecord{xyz ${state.appPid}:${pkg}/u0a5}`;
      }
      if (args[0] === 'am' && args[1] === 'force-stop') {
        state.appPid = '654';
        return '';
      }
      if (args[0] === 'pm') return 'package:/data/app/~~pkg==/base.apk';
      if (args[0] === 'cat') return `${pkg}\0`;
      return '';
    },
    command: async (args) => {
      calls.push(args);
      if (args[0] === 'forward') {
        if (args[1] === 'tcp:0') {
          state.forward = true;
          return '41000';
        }
        if (args[1] === '--list') return state.forward ? 's tcp:41000 tcp:27043' : '';
        return '';
      }
      const cmd = args[3] || '';
      if (cmd.includes('sha256sum')) return `${sha} file`;
      if (cmd.includes(' -l ')) {
        state.running = true;
        return '';
      }
      if (cmd.includes('kill ')) {
        state.running = false;
        return '';
      }
      if (cmd.includes('/stat')) return state.running ? stat() : '';
      return '';
    },
  };
  let clock = 0;
  const runtime = new PhoneRuntime(adb, {
    now: () => (clock += 1000),
    binary,
    sha256: sha,
    contract,
    preserveExistingServer,
  });
  return { runtime, state, calls, sha, binary };
}

test('foregroundMainPid supports parameterized packages and escapes dots in regex', () => {
  const douyinActivity = [
    'mResumedActivity: ActivityRecord{aa1 u0 com.ss.android.ugc.aweme/.main.MainActivity}',
    '  * Hist #0: ActivityRecord{aa1 u0 com.ss.android.ugc.aweme/.main.MainActivity}',
    '    app=ProcessRecord{p1 4444:com.ss.android.ugc.aweme/u0a5}',
  ].join('\n');
  assert.equal(foregroundMainPid(douyinActivity, ['4444'], 'com.ss.android.ugc.aweme'), '4444');
  assert.equal(foregroundMainPid(douyinActivity, ['4444']), null);

  const falseDotActivity = [
    'mResumedActivity: ActivityRecord{aa1 u0 comXssXandroidXugcXaweme/.Main}',
    '  * Hist #0: ActivityRecord{aa1 u0 comXssXandroidXugcXaweme/.Main}',
    '    app=ProcessRecord{p1 4444:comXssXandroidXugcXaweme/u0a5}',
  ].join('\n');
  assert.equal(foregroundMainPid(falseDotActivity, ['4444'], 'com.ss.android.ugc.aweme'), null);
});

test('PhoneRuntime supports Douyin and Bili packages with version-tolerant contracts and restartApp', async (t) => {
  const dy = makeRuntimeFixture(t, {
    pkg: 'com.ss.android.ugc.aweme',
    version: '40.8.0',
    contract: { package: 'com.ss.android.ugc.aweme', version: '*', version_pattern: '^40\\.' },
  });
  const ensured = await dy.runtime.ensure();
  assert.equal(ensured.pid, 321);
  assert.equal(ensured.app.version, '40.8.0');
  const restarted = await dy.runtime.restartApp();
  assert.equal(restarted.pid, 654);
  assert.deepEqual(dy.calls.filter((a) => a[0] === 'am'), [['am', 'force-stop', 'com.ss.android.ugc.aweme']]);

  dy.state.version = '39.9.0';
  await assert.rejects(dy.runtime.verifyApp(), { code: 'APP_VERSION_MISMATCH' });

  const bili = makeRuntimeFixture(t, {
    pkg: 'tv.danmaku.bili',
    version: '9.25.0',
    contract: { package: 'tv.danmaku.bili', version: '*', min_version: '9.18.0' },
  });
  assert.equal((await bili.runtime.ensure()).app.version, '9.25.0');
  bili.state.version = '9.18.0';
  assert.equal((await bili.runtime.verifyApp()).version, '9.18.0');
  bili.state.version = '9.17.9';
  await assert.rejects(bili.runtime.verifyApp(), { code: 'APP_VERSION_MISMATCH' });
  bili.state.version = '';
  await assert.rejects(bili.runtime.verifyApp(), { code: 'APP_VERSION_MISMATCH' });

  assert.throws(
    () => new PhoneRuntime({ serial: 's' }, { binary: dy.binary, sha256: dy.sha, contract: { package: 'bad;pkg', version: '*' } }),
    { code: 'INVALID_APP_CONTRACT' },
  );
  assert.throws(
    () => new PhoneRuntime({ serial: 's' }, { binary: dy.binary, sha256: dy.sha, contract: { package: 'tv.danmaku.bili', version_pattern: '[' } }),
    { code: 'INVALID_APP_CONTRACT' },
  );
});

test('PhoneRuntime preserveExistingServer keeps pre-existing frida-server alive on close while killing self-spawned ones', async (t) => {
  const existing = makeRuntimeFixture(t, {
    pkg: 'tv.danmaku.bili',
    version: '9.18.0',
    running: true,
    preserveExistingServer: true,
    contract: { package: 'tv.danmaku.bili', versions: ['9.18.0', '9.25.0'] },
  });
  await existing.runtime.ensure();
  assert.equal(existing.runtime.ownedServer, null);
  await existing.runtime.close();
  assert.equal(existing.state.running, true);
  assert.equal(existing.calls.some((a) => (a[3] || '').includes('kill ')), false);
  assert.equal(existing.calls.some((a) => a[0] === 'forward' && a[1] === '--remove'), true);

  const spawned = makeRuntimeFixture(t, {
    pkg: 'tv.danmaku.bili',
    version: '9.25.0',
    running: false,
    preserveExistingServer: true,
    contract: { package: 'tv.danmaku.bili', versions: ['9.18.0', '9.25.0'] },
  });
  await spawned.runtime.ensure();
  assert.deepEqual(spawned.runtime.ownedServer, { pid: '900', start: '12345' });
  await spawned.runtime.close();
  assert.equal(spawned.state.running, false);
  assert.equal(spawned.calls.some((a) => (a[3] || '').includes('kill 900')), true);
});

test('start.sh and stop.sh handle multi-UID TARGET_PACKAGES, partial installs, fail-closed, and clean teardown', (t) => {
  const dir = makeTmp(t, 'phone-proxy-multiuid-');
  const binDir = path.join(dir, 'bin');
  const stateDir = path.join(dir, 'xhs-proxy');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const iptLog = path.join(dir, 'ipt.log');
  const procTcp = path.join(dir, 'proc_net_tcp');
  fs.writeFileSync(procTcp, '');
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ inbounds: [{ listen_port: 1536 }] }));
  fs.writeFileSync(
    path.join(stateDir, 'proxy.env'),
    'TARGET_PACKAGES="com.xingin.xhs com.ss.android.ugc.aweme tv.danmaku.bili"\nLISTEN_PORT=1536\n',
  );

  writeExec(path.join(binDir, 'pm'), `#!/usr/bin/env sh
pkg="$4"
case "$pkg" in
  com.xingin.xhs) [ "\${UID_XHS:-10321}" != "NONE" ] && echo "package:com.xingin.xhs uid:\${UID_XHS:-10321}" ;;
  com.ss.android.ugc.aweme) [ "\${UID_DY:-10322}" != "NONE" ] && echo "package:com.ss.android.ugc.aweme uid:\${UID_DY:-10322}" ;;
  tv.danmaku.bili) [ "\${UID_BILI:-10323}" != "NONE" ] && echo "package:tv.danmaku.bili uid:\${UID_BILI:-10323}" ;;
esac
exit 0
`);

  const mockIpt = (name) => writeExec(path.join(binDir, name), `#!/usr/bin/env sh
echo "${name} $*" >> ${JSON.stringify(iptLog)}
if [ "$3" = "-S" ] && [ "$4" = "OUTPUT" ]; then
  for u in 10321 10322 10323; do
    echo "-A OUTPUT -m owner --uid-owner $u -j XHS_PROXY_TCP"
    echo "-A OUTPUT -m owner --uid-owner $u -j XHS_PROXY_KILL"
    echo "-A OUTPUT -m owner --uid-owner $u -j XHS_PROXY_V6KILL"
  done
  exit 0
fi
if [ "$3" = "-D" ]; then
  exit 1
fi
exit 0
`);
  mockIpt('iptables');
  mockIpt('ip6tables');

  const mockSb = writeExec(path.join(stateDir, 'sing-box'), `#!/usr/bin/env sh
if [ "$1" = "check" ]; then
  [ "\${SB_MODE:-ok}" = "bad_config" ] && exit 1
  exit 0
fi
if [ "$1" = "run" ]; then
  if [ "\${SB_MODE:-ok}" = "ok" ]; then
    echo "0: 0100007F:0600 00000000:0000 0A" > ${JSON.stringify(procTcp)}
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

  // 1. All 3 packages installed -> jumps for all 3 UIDs in all 3 chains + persisted in active.uid
  fs.writeFileSync(iptLog, '');
  const ok = spawnSync('sh', [path.join(proxyDir, 'start.sh')], { env: baseEnv, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /STARTED_OK pkg=com\.xingin\.xhs,com\.ss\.android\.ugc\.aweme,tv\.danmaku\.bili uid=10321,10322,10323 port=1536 pid=\d+/);
  const pid = Number(fs.readFileSync(path.join(stateDir, 'sing-box.pid'), 'utf8').trim());
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });

  const activeUids = fs.readFileSync(path.join(stateDir, 'active.uid'), 'utf8').trim().split('\n');
  assert.deepEqual(activeUids, ['10321', '10322', '10323']);

  const rules = fs.readFileSync(iptLog, 'utf8');
  for (const uid of ['10321', '10322', '10323']) {
    assert.match(rules, new RegExp(`iptables -t nat -I OUTPUT 1 -m owner --uid-owner ${uid} -j XHS_PROXY_TCP`));
    assert.match(rules, new RegExp(`iptables -t filter -I OUTPUT 1 -m owner --uid-owner ${uid} -j XHS_PROXY_KILL`));
    assert.match(rules, new RegExp(`ip6tables -t filter -I OUTPUT 1 -m owner --uid-owner ${uid} -j XHS_PROXY_V6KILL`));
  }

  // 2. stop.sh detaches all 3 UIDs and cleans up active.uid + PID
  fs.writeFileSync(iptLog, '');
  const stopped = spawnSync('sh', [path.join(proxyDir, 'stop.sh')], { env: baseEnv, encoding: 'utf8' });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /STOPPED_OK/);
  assert.equal(fs.existsSync(path.join(stateDir, 'active.uid')), false);
  const stopLog = fs.readFileSync(iptLog, 'utf8');
  for (const uid of ['10321', '10322', '10323']) {
    assert.match(stopLog, new RegExp(`iptables -t nat -D OUTPUT -m owner --uid-owner ${uid} -j XHS_PROXY_TCP`));
    assert.match(stopLog, new RegExp(`iptables -t filter -D OUTPUT -m owner --uid-owner ${uid} -j XHS_PROXY_KILL`));
    assert.match(stopLog, new RegExp(`ip6tables -t filter -D OUTPUT -m owner --uid-owner ${uid} -j XHS_PROXY_V6KILL`));
  }

  // 3. Partial install (Bili missing) still protects the 2 installed apps
  fs.writeFileSync(iptLog, '');
  fs.writeFileSync(procTcp, '');
  const partial = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, UID_BILI: 'NONE' }, encoding: 'utf8',
  });
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stderr, /WARN: package tv\.danmaku\.bili not installed/);
  assert.match(partial.stdout, /STARTED_OK pkg=com\.xingin\.xhs,com\.ss\.android\.ugc\.aweme uid=10321,10322 port=1536 pid=\d+/);
  const pid2 = Number(fs.readFileSync(path.join(stateDir, 'sing-box.pid'), 'utf8').trim());
  t.after(() => { try { process.kill(pid2, 'SIGKILL'); } catch {} });
  assert.deepEqual(fs.readFileSync(path.join(stateDir, 'active.uid'), 'utf8').trim().split('\n'), ['10321', '10322']);

  // 4. Fail closed if NO target package resolves
  const none = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, UID_XHS: 'NONE', UID_DY: 'NONE', UID_BILI: 'NONE' }, encoding: 'utf8',
  });
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /UID \(>=10000\)/);

  // 5. Fail closed if any resolved UID is < 10000
  const low = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, UID_DY: '2000' }, encoding: 'utf8',
  });
  assert.notEqual(low.status, 0);
  assert.match(low.stderr, /UID \(>=10000\)/);

  // 6. Bad config keeps all 3 UIDs fail-closed in strict mode
  fs.writeFileSync(iptLog, '');
  const badCfg = spawnSync('sh', [path.join(proxyDir, 'start.sh')], {
    env: { ...baseEnv, SB_MODE: 'bad_config' }, encoding: 'utf8',
  });
  assert.notEqual(badCfg.status, 0);
  assert.match(badCfg.stderr, /FAIL_CLOSED/);
  const failRules = fs.readFileSync(iptLog, 'utf8');
  for (const uid of ['10321', '10322', '10323']) {
    assert.match(failRules, new RegExp(`--uid-owner ${uid} -j XHS_PROXY_KILL`));
  }
});

test('install.sh and verify.sh support multi-package TARGET_PACKAGES cleanly', (t) => {
  const dir = makeTmp(t, 'phone-proxy-iv-multi-');
  const pushedDir = path.join(dir, 'pushed');
  fs.mkdirSync(pushedDir, { recursive: true });
  const envFile = path.join(dir, 'proxy.env');
  fs.writeFileSync(envFile, [
    'PROXY_TYPE=socks',
    'PROXY_HOST=relay.example.invalid',
    'PROXY_PORT=1080',
    'PROXY_USER=u1',
    'PROXY_PASS=p1',
    'TARGET_PACKAGES="com.xingin.xhs com.ss.android.ugc.aweme tv.danmaku.bili"',
    'LISTEN_PORT=1536',
  ].join('\n'), { mode: 0o600 });

  const stateFile = path.join(dir, 'adb-state.json');
  const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
  writeState({
    uids: { 'com.xingin.xhs': '10321', 'com.ss.android.ugc.aweme': '10322', 'tv.danmaku.bili': '10323' },
    natUids: ['10321', '10322', '10323'],
    killUids: ['10321', '10322', '10323'],
    v6Uids: ['10321', '10322', '10323'],
    uidIps: { '10321': '198.51.100.42', '10322': '198.51.100.42', '10323': '198.51.100.42' },
    shellIp: '203.0.113.10',
  });

  const mockAdb = writeExec(path.join(dir, 'mock-adb'), `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const pushedDir = ${JSON.stringify(pushedDir)};
let i = args[0] === '-s' ? 2 : 0;
const cmd = args[i] || '';
const rest = args.slice(i + 1);
if (cmd === 'get-state') { process.stdout.write('device\\n'); process.exit(0); }
if (cmd === 'push') { fs.copyFileSync(rest[0], path.join(pushedDir, path.basename(rest[1]))); process.exit(0); }
if (cmd === 'shell') {
  const line = rest.join(' ');
  if (line === 'pidof sing-box') { process.stdout.write('4321\\n'); process.exit(0); }
  if (line.startsWith('pm list packages -U ')) {
    const pkg = line.slice('pm list packages -U '.length).trim();
    if (st.uids[pkg]) process.stdout.write('package:' + pkg + ' uid:' + st.uids[pkg] + '\\n');
    process.exit(0);
  }
  if (line.includes('iptables -t nat -S')) {
    process.stdout.write(st.natUids.map(u => '-A OUTPUT -m owner --uid-owner ' + u + ' -j XHS_PROXY_TCP').join('\\n') + '\\n-A XHS_PROXY_TCP -p tcp -j REDIRECT --to-ports 1536\\n');
    process.exit(0);
  }
  if (line.includes('iptables -t filter -S')) {
    process.stdout.write(st.killUids.map(u => '-A OUTPUT -m owner --uid-owner ' + u + ' -j XHS_PROXY_KILL').join('\\n') + '\\n-A XHS_PROXY_KILL -p udp -j REJECT\\n');
    process.exit(0);
  }
  if (line.includes('ip6tables -t filter -S')) {
    process.stdout.write(st.v6Uids.map(u => '-A OUTPUT -m owner --uid-owner ' + u + ' -j XHS_PROXY_V6KILL').join('\\n') + '\\n-A XHS_PROXY_V6KILL -j REJECT\\n');
    process.exit(0);
  }
  if (line.includes('stat -c %a') && line.includes('config.json')) { process.stdout.write('600\\n'); process.exit(0); }
  const suMatch = line.match(/^su (\\d+) (?:-g 3003 )?-c .*curl/);
  if (suMatch) {
    if (st.requireInetGroup && !line.includes('-g 3003')) { process.exit(6); }
    process.stdout.write('IP: ' + (st.uidIps[suMatch[1]] || '') + '\\n');
    process.exit(0);
  }
  if (line.startsWith('curl ')) { process.stdout.write('IP: ' + st.shellIp + '\\n'); process.exit(0); }
}
process.exit(0);
`);

  const inst = spawnSync('sh', [
    path.join(proxyDir, 'install.sh'),
    '--serial', 'MOCK01', '--config-file', envFile, '--apply',
  ], { env: { ...process.env, ADB_PATH: mockAdb }, encoding: 'utf8' });
  assert.equal(inst.status, 0, inst.stderr);
  const pushedEnv = fs.readFileSync(path.join(pushedDir, 'proxy.env'), 'utf8');
  assert.match(pushedEnv, /^TARGET_PACKAGES="com\.xingin\.xhs com\.ss\.android\.ugc\.aweme tv\.danmaku\.bili"$/m);
  assert.match(pushedEnv, /^LISTEN_PORT=1536$/m);

  const pkgs = 'com.xingin.xhs com.ss.android.ugc.aweme tv.danmaku.bili';
  const vOk = spawnSync('sh', [
    path.join(proxyDir, 'verify.sh'), '--serial', 'MOCK01', '--packages', pkgs,
  ], { env: { ...process.env, ADB_PATH: mockAdb }, encoding: 'utf8' });
  assert.equal(vOk.status, 0, vOk.stdout + vOk.stderr);
  assert.match(vOk.stdout, /CHECK app_uid=PASS pkg=com\.xingin\.xhs,com\.ss\.android\.ugc\.aweme,tv\.danmaku\.bili uid=10321,10322,10323/);
  assert.match(vOk.stdout, /CHECK egress_uid_10321=PASS/);
  assert.match(vOk.stdout, /CHECK egress_uid_10322=PASS/);
  assert.match(vOk.stdout, /CHECK egress_uid_10323=PASS/);
  assert.match(vOk.stdout, /VERIFY_OK/);

  // Missing 1 UID jump fails clearly
  writeState({
    uids: { 'com.xingin.xhs': '10321', 'com.ss.android.ugc.aweme': '10322', 'tv.danmaku.bili': '10323' },
    natUids: ['10321', '10322'],
    killUids: ['10321', '10322', '10323'],
    v6Uids: ['10321', '10322', '10323'],
    uidIps: { '10321': '198.51.100.42', '10322': '198.51.100.42', '10323': '198.51.100.42' },
    shellIp: '203.0.113.10',
  });
  const vMiss = spawnSync('sh', [
    path.join(proxyDir, 'verify.sh'), '--serial', 'MOCK01', '--packages', pkgs, '--skip-egress',
  ], { env: { ...process.env, ADB_PATH: mockAdb }, encoding: 'utf8' });
  assert.notEqual(vMiss.status, 0);
  assert.match(vMiss.stdout, /CHECK iptables_tcp=FAIL .*missing_uids=10323/);

  // 1 UID leaking shell IP fails clearly
  writeState({
    uids: { 'com.xingin.xhs': '10321', 'com.ss.android.ugc.aweme': '10322', 'tv.danmaku.bili': '10323' },
    natUids: ['10321', '10322', '10323'],
    killUids: ['10321', '10322', '10323'],
    v6Uids: ['10321', '10322', '10323'],
    uidIps: { '10321': '198.51.100.42', '10322': '203.0.113.10', '10323': '198.51.100.42' },
    shellIp: '203.0.113.10',
  });
  const vLeak = spawnSync('sh', [
    path.join(proxyDir, 'verify.sh'), '--serial', 'MOCK01', '--packages', pkgs,
  ], { env: { ...process.env, ADB_PATH: mockAdb }, encoding: 'utf8' });
  assert.notEqual(vLeak.status, 0);
  assert.match(vLeak.stdout, /CHECK egress_uid_10322=FAIL ip_leak_detected/);

  // MagiskSU fallback with -g 3003 (inet group) succeeds when bare su <uid> fails DNS
  writeState({
    uids: { 'com.xingin.xhs': '10321', 'com.ss.android.ugc.aweme': '10322', 'tv.danmaku.bili': '10323' },
    natUids: ['10321', '10322', '10323'],
    killUids: ['10321', '10322', '10323'],
    v6Uids: ['10321', '10322', '10323'],
    uidIps: { '10321': '198.51.100.42', '10322': '198.51.100.42', '10323': '198.51.100.42' },
    shellIp: '203.0.113.10',
    requireInetGroup: true,
  });
  const vInet = spawnSync('sh', [
    path.join(proxyDir, 'verify.sh'), '--serial', 'MOCK01', '--packages', pkgs,
  ], { env: { ...process.env, ADB_PATH: mockAdb }, encoding: 'utf8' });
  assert.equal(vInet.status, 0, vInet.stdout + vInet.stderr);
  assert.match(vInet.stdout, /VERIFY_OK/);
});
