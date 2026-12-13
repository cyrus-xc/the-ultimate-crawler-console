'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Store, webDevicePlatform } = require('../service/store');
const { registerWebAdapters, loadXhsWebAccounts } = require('../service/web_adapters');
const { Pacer, loadProfile, applyWebAccountPacing } = require('../service/pacer');
const { WebActivity } = require('../service/web_activity');
const { XhsWebAdapter } = require('../adapters/xhs-web/adapter');
const { parseProxySpec, sanitizeProxyUrl, normalizeProxyKey, ProxyAuthBridge } = require('../adapters/xhs-web/proxy_bridge');
const { Checkup } = require('../tools/watcher/checkup');

test('webDevicePlatform maps default and extra web:xhs:* slots', () => {
  assert.equal(webDevicePlatform('web:xhs:default'), 'xiaohongshu');
  assert.equal(webDevicePlatform('web:xhs:acct2'), 'xiaohongshu');
  assert.equal(webDevicePlatform('web:xhs:acct_3'), 'xiaohongshu');
  assert.equal(webDevicePlatform('web:douyin:default'), 'douyin');
  assert.equal(webDevicePlatform('web:unknown:acct2'), null);
  assert.equal(webDevicePlatform('android:7e9c701e'), null);
});

test('proxy_bridge parses specs, masks credentials, rejects authenticated socks5, and normalizes sticky sessions', () => {
  assert.equal(parseProxySpec(''), null);
  const direct = parseProxySpec('socks5://100.123.2.76:1080');
  assert.equal(direct.needsBridge, false);
  assert.equal(direct.safe, 'socks5://100.123.2.76:1080');

  const authHttp = parseProxySpec('http://sh_sess1:s3cr3t@proxy.example.cn:10000');
  assert.equal(authHttp.needsBridge, true);
  assert.equal(authHttp.safe, 'http://***:***@proxy.example.cn:10000');
  assert.equal(sanitizeProxyUrl('http://sh_sess1:s3cr3t@proxy.example.cn:10000'), 'http://***:***@proxy.example.cn:10000');
  assert.match(authHttp.authHeader, /^Basic /);

  assert.notEqual(
    normalizeProxyKey('http://sh_sess1:p1@gw.vendor.cn:10000'),
    normalizeProxyKey('http://sh_sess2:p2@gw.vendor.cn:10000'),
    'distinct sticky-session usernames on same gateway must be distinct'
  );
  assert.equal(
    normalizeProxyKey('http://sh_sess1:p1@gw.vendor.cn:10000'),
    normalizeProxyKey('http://sh_sess1:p1@GW.VENDOR.CN:10000/'),
    'identical proxy host/user/port must collide'
  );
  assert.throws(() => parseProxySpec('socks5://user:pass@127.0.0.1:1080'), /SOCKS_PROXY_AUTH_UNSUPPORTED/);
  assert.throws(() => parseProxySpec('ftp://127.0.0.1:21'), /INVALID_PROXY_URL/);
});

test('ProxyAuthBridge injects Proxy-Authorization on CONNECT tunnels and HTTP requests cleanly', async () => {
  // 1. Mock target echo TCP server
  const targetSrv = net.createServer(sock => {
    sock.on('data', d => sock.write(Buffer.concat([Buffer.from('ECHO:'), d])));
  });
  await new Promise(r => targetSrv.listen(0, '127.0.0.1', r));
  const targetPort = targetSrv.address().port;

  // 2. Mock authenticated upstream proxy verifying Proxy-Authorization header
  const expectedAuth = 'Basic ' + Buffer.from('acct2:pa55word').toString('base64');
  let seenConnectAuth = null;
  let seenHttpAuth = null;
  const upstream = http.createServer((req, res) => {
    seenHttpAuth = req.headers['proxy-authorization'];
    if (seenHttpAuth !== expectedAuth) { res.writeHead(407); res.end('Proxy Auth Required'); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('HTTP_OK:' + req.url);
  });
  upstream.on('connect', (req, clientSock, head) => {
    seenConnectAuth = req.headers['proxy-authorization'];
    if (seenConnectAuth !== expectedAuth) { clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
    const [h, p] = req.url.split(':');
    const dst = net.connect(Number(p), h, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) dst.write(head);
      dst.pipe(clientSock);
      clientSock.pipe(dst);
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const bridge = new ProxyAuthBridge({ upstreamUrl: `http://acct2:pa55word@127.0.0.1:${upPort}` });
  try {
    const localUrl = await bridge.start();
    const u = new URL(localUrl);
    assert.equal(u.hostname, '127.0.0.1');

    // Test CONNECT tunnel
    const echoed = await new Promise((resolve, reject) => {
      const s = net.connect(Number(u.port), '127.0.0.1', () => {
        s.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
      });
      let buf = '';
      let tunneled = false;
      s.on('data', chunk => {
        buf += chunk.toString('utf8');
        if (!tunneled && buf.includes('\r\n\r\n')) {
          assert.match(buf, /^HTTP\/1\.1 200 Connection Established/);
          tunneled = true;
          buf = '';
          s.write('PING_XHS');
        } else if (tunneled && buf.includes('ECHO:PING_XHS')) {
          s.end();
          resolve(buf);
        }
      });
      s.on('error', reject);
    });
    assert.equal(echoed, 'ECHO:PING_XHS');
    assert.equal(seenConnectAuth, expectedAuth);

    // Test plain HTTP proxy forward
    const httpBody = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: Number(u.port), method: 'GET', path: 'http://example.test/check' }, res => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(httpBody, 'HTTP_OK:http://example.test/check');
    assert.equal(seenHttpAuth, expectedAuth);
  } finally {
    await bridge.close();
    await new Promise(r => upstream.close(r));
    await new Promise(r => targetSrv.close(r));
  }
});

test('XhsWebAdapter resolveProxyEnv spawns loopback bridge only for authenticated http(s) proxy and cleans up on close', async () => {
  const direct = new XhsWebAdapter({ env: { XHS_PROXY: 'socks5://100.123.2.76:1080' }, deviceId: 'web:xhs:acct2' });
  const directEnv = await direct.resolveProxyEnv();
  assert.equal(directEnv.XHS_PROXY, 'socks5://100.123.2.76:1080');
  assert.equal(direct.proxyBridge, null);

  const auth = new XhsWebAdapter({ env: { XHS_PROXY: 'http://u1:p1@127.0.0.1:19999' }, deviceId: 'web:xhs:acct3' });
  const bridgedEnv = await auth.resolveProxyEnv();
  assert.match(bridgedEnv.XHS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(auth.proxyBridge);
  await auth.close();
  assert.equal(auth.proxyBridge, null);
});

test('registerWebAdapters enforces Q5 distinct-proxy & conflict guards and registers enabled extra slots with accounts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucc-multiweb-'));
  try {
    const writeCfg = obj => {
      const p = path.join(tmp, `cfg-${Math.random().toString(16).slice(2)}.json`);
      fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
      return p;
    };
    const baseEnv = {
      CRAWLER_XHS_WEB_ENABLED: 'true',
      XHS_BROWSER_PROFILE: path.join(tmp, 'def-profile'),
      COOKIES_PATH: path.join(tmp, 'def-cookies.json'),
    };

    // 1. Default template (all disabled) registers only web:xhs:default
    {
      const store = new Store(':memory:');
      const adapters = registerWebAdapters(store, { env: baseEnv });
      assert.deepEqual([...adapters.keys()], ['web:xhs:default']);
      store.close();
    }

    // 2. Q5 guard: empty proxy rejected unless allow_shared_ip: true
    {
      const store = new Store(':memory:');
      const cfg = writeCfg({
        require_distinct_proxy: true,
        accounts: [{
          id: 'web:xhs:acct2', enabled: true,
          profile: path.join(tmp, 'p2'), cookies: path.join(tmp, 'c2.json'), proxy: '',
        }],
      });
      assert.throws(() => registerWebAdapters(store, { env: { ...baseEnv, XHS_WEB_ACCOUNTS_FILE: cfg } }), /WEB_PROXY_REQUIRED/);
      store.close();
    }

    // 3. Q5 guard: duplicate proxy across slots rejected
    {
      const store = new Store(':memory:');
      const cfg = writeCfg({
        require_distinct_proxy: true,
        accounts: [
          { id: 'web:xhs:acct2', enabled: true, profile: path.join(tmp, 'p2'), cookies: path.join(tmp, 'c2.json'), proxy: 'socks5://100.123.2.76:1080' },
          { id: 'web:xhs:acct3', enabled: true, profile: path.join(tmp, 'p3'), cookies: path.join(tmp, 'c3.json'), proxy: 'socks5://100.123.2.76:1080' },
        ],
      });
      assert.throws(() => registerWebAdapters(store, { env: { ...baseEnv, XHS_WEB_ACCOUNTS_FILE: cfg } }), /WEB_PROXY_DUPLICATE/);
      store.close();
    }

    // 4. Conflict guard: duplicate profile or cookies rejected
    {
      const store = new Store(':memory:');
      const cfg = writeCfg({
        require_distinct_proxy: true,
        accounts: [
          { id: 'web:xhs:acct2', enabled: true, profile: baseEnv.XHS_BROWSER_PROFILE, cookies: path.join(tmp, 'c2.json'), proxy: 'socks5://100.123.2.76:1080' },
        ],
      });
      assert.throws(() => registerWebAdapters(store, { env: { ...baseEnv, XHS_WEB_ACCOUNTS_FILE: cfg } }), /WEB_PROFILE_CONFLICT/);
      store.close();
    }

    // 5. Valid multi-web config registers both extra slots + creates accounts table rows + isolated envs
    {
      const store = new Store(':memory:');
      const cfg = writeCfg({
        require_distinct_proxy: true,
        accounts: [
          { id: 'web:xhs:acct2', enabled: true, profile: path.join(tmp, 'p2'), cookies: path.join(tmp, 'c2.json'), proxy: 'socks5://100.123.2.76:1080' },
          { id: 'web:xhs:acct3', enabled: true, profile: path.join(tmp, 'p3'), cookies: path.join(tmp, 'c3.json'), proxy: 'http://sh_sess3:secret@proxy.vendor.cn:10000' },
        ],
      });
      const adapters = registerWebAdapters(store, { env: { ...baseEnv, XHS_WEB_ACCOUNTS_FILE: cfg } });
      assert.deepEqual([...adapters.keys()].sort(), ['web:xhs:acct2', 'web:xhs:acct3', 'web:xhs:default']);
      assert.equal(adapters.get('web:xhs:acct2').env.XHS_PROXY, 'socks5://100.123.2.76:1080');
      assert.equal(adapters.get('web:xhs:acct3').env.XHS_PROXY, 'http://sh_sess3:secret@proxy.vendor.cn:10000');
      assert.equal(adapters.get('web:xhs:acct2').deviceId, 'web:xhs:acct2');
      const accts = store.db.prepare("SELECT id,device_id,platform FROM accounts WHERE platform='xiaohongshu' ORDER BY id").all();
      assert.equal(accts.length, 3);
      assert.ok(accts.some(a => a.device_id === 'web:xhs:acct2'));
      assert.ok(accts.some(a => a.device_id === 'web:xhs:acct3'));
      store.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q3 warmup_until probation auto-promotes to steady caps and extra web slots default to read-only + browse', () => {
  let now = Date.parse('2026-12-15T10:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  const caps = [{ platform: 'xiaohongshu', operation: 'profile.posts' }, { platform: 'xiaohongshu', operation: 'search.posts', sorts: ['综合'] }];
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: caps });
  store.register({ id: 'web:xhs:acct2', kind: 'web', capabilities: caps });

  const baseProfile = loadProfile('human_v1');
  const merged = applyWebAccountPacing(baseProfile, {
    warmup_defaults: {
      daily_cap: 60, hourly_cap: 8,
      rate: { ops: ['profile.get', 'profile.posts'], per_hour: 8, spread: [0.4, 1.6] },
      op_caps: { 'search.posts': { daily: 5, hourly: 1, gap_min: [15, 30] } },
    },
    accounts: [{
      id: 'web:xhs:acct2', enabled: true,
      warmup_until: '2026-12-20T00:00:00+08:00',
      sleep: ['01:00', '06:30'],
    }],
  });

  const pacer = new Pacer(store, merged, { now: () => now, random: () => 0.5 });
  // During warmup
  const warmSettings = pacer.settings('web:xhs:acct2');
  assert.equal(warmSettings.daily_cap, 60);
  assert.equal(warmSettings.hourly_cap, 8);
  assert.equal(warmSettings.op_caps['search.posts'].daily, 5);
  assert.equal(warmSettings.op_caps['search.posts'].hourly, 1);

  // After warmup_until expires -> auto-promotes to steady 160 / 20 / search 14
  now = Date.parse('2026-12-21T10:00:00+08:00');
  const steadySettings = pacer.settings('web:xhs:acct2');
  assert.equal(steadySettings.daily_cap, 160);
  assert.equal(steadySettings.hourly_cap, 20);
  assert.equal(steadySettings.op_caps['search.posts'].daily, 14);

  // WebActivity Q3: web:xhs:acct2 defaults to read-only + automatic web_browse (no unsolicited follow/post)
  const fakeAdapter = { activity: async () => ({}) };
  const adapters = new Map([['web:xhs:default', fakeAdapter], ['web:xhs:acct2', fakeAdapter]]);
  const wa = new WebActivity(store, adapters, { pacer, plan: { devices: { 'web:xhs:default': { follow: { avg: 5, min: 2, max: 8 } } } } });
  assert.equal(wa.allows('web:xhs:default', 'follow'), true);
  assert.equal(wa.allows('web:xhs:acct2', 'follow'), false);
  assert.equal(wa.allows('web:xhs:acct2', 'post'), false);
  assert.throws(() => wa.propose('follow', 'web:xhs:acct2', { user_id: 'a'.repeat(24), nickname: 'test' }), /ACTIVITY_DEVICE_REQUIRED/);
  const nextJob = wa.due('web:xhs:acct2', now);
  assert.equal(nextJob?.kind, 'browse', 'extra web slot still runs automatic web_browse warm-up');
  store.close();
});

test('Q1 checkup recovery notice renders Resolved with live device health/read counts instead of ambiguous Over:', async () => {
  const HOUR = 3600000;
  let now = Date.parse('2026-12-13T18:00:00+08:00');
  const store = new Store(':memory:', { now: () => now });
  store.register({ id: 'web:xhs:default', kind: 'web', capabilities: [{ platform: 'xiaohongshu', operation: 'profile.posts' }] });
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='web:xhs:default'").run();

  const sent = [];
  const watcher = {
    db: store.db, state: { model: { up: false } }, modelName: 'Qwen',
    ask: async () => null,
    feishu: async msg => { sent.push(msg); return true; },
    codeAsked: () => false, codeRequest: () => {},
    append: () => {}, journal: () => {},
  };
  const checkup = new Checkup(watcher, { units: async () => [] });
  await checkup.cycle(now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /the web account is unavailable/);

  // 3h later: web recovers and completes 3/3 reads
  now += 3 * HOUR;
  store.db.prepare("UPDATE devices SET health='ready' WHERE id='web:xhs:default'").run();
  for (let i = 0; i < 3; i++) {
    const rid = `req-${i}`, uid = `unit-${i}`;
    store.db.prepare("INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(rid, 'pipeline', `k-${i}`, `h-${i}`, JSON.stringify({ platform: 'xiaohongshu', operation: 'profile.posts' }), 'succeeded', now - 10000, now - 5000, now - 10000);
    store.db.prepare("INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)").run(uid, rid, '{}', 'succeeded');
    store.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,started,finished) VALUES (?,?,?,?,?,?)")
      .run(`att-${i}`, uid, 'web:xhs:default', 'succeeded', now - 8000, now - 4000);
  }
  await checkup.cycle(now);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[1], /\bOver:/);
  assert.match(sent[1], /- Resolved \(now ready, 3\/3 reads ok in last 3 h\): previous alert cleared — the web account is unavailable/);
  store.close();
});
