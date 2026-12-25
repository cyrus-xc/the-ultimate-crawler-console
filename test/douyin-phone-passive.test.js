'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');

const { DouyinPhoneAdapter, profileDeepLink } = require('../adapters/douyin-phone/consumer');
const { DouyinObserverHost } = require('../adapters/douyin-phone/capture');
const {
  cleanString,
  redact,
  isAllowedMediaUrl,
  isAllowedMediaPath,
  restorePrivateMedia,
  projectDetailItem,
  projectProfileItem,
  projectProfilePostsItem,
} = require('../adapters/douyin-phone/projection');
const { writeAndroidClipboard } = require('../adapters/douyin-phone/android_clipboard');
const { PhoneRuntime, foregroundMainPid } = require('../adapters/xhs-phone/runtime');
const { RawEvidenceStore } = require('../service/raw_evidence');
const { persistResult } = require('../service/result_evidence');
const { Store } = require('../service/store');
const { validateCommand } = require('../service/device_gateway');

const REPO_ROOT = path.resolve(__dirname, '..');
const CONTRACT_PATH = path.resolve(REPO_ROOT, 'contracts/douyin-app.json');
const PYTHON = fs.existsSync(path.join(REPO_ROOT, '.venv/bin/python'))
  ? path.join(REPO_ROOT, '.venv/bin/python')
  : process.env.PYTHON || 'python3';

function sampleAweme(id = '7711030097416049594', secUid = 'MS4wLjABAAAAjYgZnFjihSLwR2xJCzQexN6qTP7kFlEEZEwVxh2JouAWufEf9gULkRg7a6TUT5BS') {
  const rawCover =
    'https://p26-sign.douyinpic.com/tos-cn-i-0813c000-ce/osmrSAeH8~tplv-dy-360p.webp?lk3s=138a59ce&x-expires=1799391600&x-signature=Ab%2BCd%2FEf%3D&from=327834062';
  const rawCover2 =
    'https://p3-sign.byteimg.com/tos-cn-i-0813c000-ce/cover2.webp?x-expires=1799391600&x-signature=XyZ123%3D&from=327834062';
  const rawImg =
    'https://p95-zjwztc-sign.douyinpic.com/tos-cn-i-0813c000-ce/slide0.heic?x-expires=1800774000&x-signature=ImgSig%2B1%3D';
  const rawAvatar =
    'https://p3.douyinpic.com/aweme/1080x1080/aweme-avatar/tos-cn-avt-0015_abc.webp?x-signature=AvSig99%3D&from=327834062';
  const rawPlay =
    'https://v26-web.douyinvod.com/video/tos/cn/play.mp4?x-signature=VideoPlaySecretSig&msToken=secret_ms_tok';

  return {
    rawCover,
    rawCover2,
    rawImg,
    rawAvatar,
    rawPlay,
    aweme: {
      aweme_id: id,
      desc: '蓝莓特调｜上海花店ROSEISLAND #上海花店 #花礼',
      chapter_abstract: '花艺日常分享',
      aweme_type: 68,
      create_time: 1763828101,
      duration: 60000,
      is_top: 0,
      authentication_token: 'super_secret_auth_token_value',
      cookie: 'sessionid=secret_cookie_val',
      share_info: {
        share_signature_url: 'https://www.douyin.com/share?x-signature=leaked_share_sig',
        share_signature_desc: 'secret_share_sig',
      },
      statistics: {
        digg_count: 9,
        collect_count: 2,
        comment_count: 0,
        share_count: 1,
        play_count: 0,
      },
      video: {
        duration: 60000,
        origin_cover: { url_list: [rawCover] },
        cover: { url_list: [rawCover2] },
        play_addr: { url_list: [rawPlay] },
      },
      images: [{ url_list: [rawImg] }],
      video_tag: [{ tag_name: '花艺' }],
      text_extra: [{ hashtag_name: '上海花店' }],
      author: {
        uid: '2344610704669175',
        sec_uid: secUid,
        nickname: 'ROSEISLAND上海',
        signature: '上海花店 高定花礼 均价1.5k 欢迎预约',
        secret: 0,
        avatar_larger: { url_list: [rawAvatar] },
        avatar_medium: { url_list: [rawAvatar] },
        avatar_thumb: { url_list: [rawAvatar] },
        follower_count: 3257,
        following_count: 12,
        ip_location: 'IP属地：上海',
      },
    },
  };
}

function makeGatewayMock(store, device, { uiXml = '<hierarchy><node text="首页"/></hierarchy>', activity = 'mResumedActivity: ActivityRecord{abc u0 com.ss.android.ugc.aweme/.detail.ui.DetailActivity t1}' } = {}) {
  const executed = [];
  const trusted = [];
  const gateway = {
    async execute(lease, cmd) {
      validateCommand(cmd.args, device);
      executed.push({ lease, ...cmd });
      const joined = cmd.args.join(' ');
      if (joined.includes('wm') && joined.includes('size')) return { stdout: 'Physical size: 1080x2340\n' };
      if (joined.includes('dumpsys') && joined.includes('activities')) return { stdout: activity };
      if (joined.includes('uiautomator') && joined.includes('dump')) return { stdout: 'UI hierchary dumped to: /sdcard/handygadgets-ui.xml\n' };
      if (joined.includes('cat') && joined.includes('handygadgets-ui.xml')) return { stdout: uiXml };
      return { stdout: 'ok\n' };
    },
    async executeTrusted(lease, cmd, opts) {
      trusted.push({ lease, ...cmd, opts });
      return { stdout: 'ok\n' };
    },
    async drain() {},
  };
  return { gateway, executed, trusted };
}

test('contracts/douyin-app.json is valid and PhoneRuntime accepts 40.7.0 & 40.8.0+ while preserving existing frida-server', async (t) => {
  const contract = JSON.parse(fs.readFileSync(CONTRACT_PATH, 'utf8'));
  assert.equal(contract.package, 'com.ss.android.ugc.aweme');
  assert.equal(contract.frida_version, '16.7.19');
  assert.deepEqual(Object.keys(contract.operations).sort(), ['detail', 'user_posts', 'user_profile']);
  assert.ok(contract.operations.detail.paths.includes('/aweme/v1/aweme/detail/'));
  assert.ok(contract.operations.detail.paths.includes('/aweme/v1/multi/aweme/detail/'));
  assert.ok(contract.operations.user_profile.paths.includes('/aweme/v1/user/profile/other/'));
  assert.ok(contract.operations.user_posts.paths.includes('/aweme/v1/aweme/post/'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-rt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binPath = path.join(dir, 'frida-server');
  fs.writeFileSync(binPath, 'mock-frida-bin');
  const sha = crypto.createHash('sha256').update('mock-frida-bin').digest('hex');

  const apkHash = 'b'.repeat(64);
  const makeFakeAdb = (versionName, { existingFridaPid = '17535' } = {}) => {
    const cmds = [];
    return {
      serial: 'c7dee0b3',
      cmds,
      devices: async () => [{ serial: 'c7dee0b3', state: 'device' }],
      wait: async () => {},
      command: async (args) => {
        cmds.push(args);
        const s = args.join(' ');
        if (s.includes('sha256sum /data/app/base.apk')) return `${apkHash}  /data/app/base.apk\n`;
        if (s.includes('if [ -f /data/local/tmp/xhs-lab-frida-16.7.19')) return `${sha}  /data/local/tmp/xhs-lab-frida-16.7.19\n`;
        if (s.includes('cat /proc/17535/stat')) return '17535 (frida) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 987654 0\n';
        if (args[0] === 'forward' && args[1] === 'tcp:0') return '45123\n';
        if (args[0] === 'forward' && args[1] === '--list') return 'c7dee0b3 tcp:45123 tcp:27043\n';
        return '';
      },
      shell: async (...args) => {
        cmds.push(['shell', ...args]);
        if (args[0] === 'dumpsys' && args[1] === 'package') return `  versionName=${versionName}\n`;
        if (args[0] === 'pm' && args[1] === 'path') return 'package:/data/app/base.apk\n';
        if (args[0] === 'pidof' && args[1].includes('frida')) return existingFridaPid;
        if (args[0] === 'pidof' && args[1] === 'com.ss.android.ugc.aweme') return '25998';
        if (args[0] === 'dumpsys' && args[1] === 'activity') {
          return (
            '  mResumedActivity: ActivityRecord{aa1 u0 com.ss.android.ugc.aweme/.detail.ui.DetailActivity t10}\n' +
            '    * Hist #0: ActivityRecord{aa1 u0 com.ss.android.ugc.aweme/.detail.ui.DetailActivity t10}\n' +
            '      app=ProcessRecord{bb1 25998:com.ss.android.ugc.aweme/u0a200}\n'
          );
        }
        if (args[0] === 'cat' && args[1] === '/proc/25998/cmdline') return 'com.ss.android.ugc.aweme\0';
        return '';
      },
    };
  };

  for (const ver of ['40.7.0', '40.8.0', '41.1.0']) {
    const adb = makeFakeAdb(ver);
    const rt = new PhoneRuntime(adb, { binary: binPath, sha256: sha, contract, preserveExistingServer: true });
    const sess = await rt.ensure();
    assert.equal(sess.pid, 25998);
    assert.equal(sess.app.version, ver);
    assert.equal(rt.ownedServer, null, 'must NOT claim ownership of pre-existing frida-server');
    await rt.close();
    assert.ok(
      adb.cmds.some((c) => c[0] === 'forward' && c[1] === '--remove' && c[2] === 'tcp:45123'),
      'should remove our own forward',
    );
    assert.ok(
      !adb.cmds.some((c) => c.join(' ').includes('kill 17535')),
      'must NEVER kill pre-existing frida-server owned by another app',
    );
  }

  // Older version rejected
  const oldAdb = makeFakeAdb('39.9.0');
  const oldRt = new PhoneRuntime(oldAdb, { binary: binPath, sha256: sha, contract, preserveExistingServer: true });
  await assert.rejects(oldRt.verifyApp(), { code: 'APP_VERSION_MISMATCH' });

  // foregroundMainPid matches com.ss.android.ugc.aweme accurately
  const act =
    'mResumedActivity: ActivityRecord{x1 u0 com.ss.android.ugc.aweme/.splash.SplashActivity t1}\n' +
    '  * Hist #0: ActivityRecord{x1 u0 com.ss.android.ugc.aweme/.splash.SplashActivity t1}\n' +
    '    app=ProcessRecord{p1 31234:com.ss.android.ugc.aweme/u0a10}\n';
  assert.equal(foregroundMainPid(act, ['31234', '31299'], 'com.ss.android.ugc.aweme'), '31234');
});

test('Python observer_host.py redaction, privateMedia validation, and run_capture work end-to-end', () => {
  const script = `
import json, sys, threading
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'adapters/douyin-phone'))})
import observer_host as oh

contract = oh.load_contract(${JSON.stringify(CONTRACT_PATH)}, '16.7.19')

# 1. Redaction preserves user/author bio signature while redacting secrets & URL x-signature
sample = {
    'status_code': 0,
    'authentication_token': 'tok_123',
    'x-signature': 'top_secret_sig',
    'aweme_detail': {
        'aweme_id': '7711030097416049594',
        'cookie': 'c=1',
        'share_info': {'share_signature_url': 'https://www.douyin.com/?x-signature=bad'},
        'video': {
            'origin_cover': {'url_list': ['https://p26-sign.douyinpic.com/img.webp?x-expires=123&x-signature=Ab%2BCd%3D']},
            'play_addr': {'url_list': ['https://v26.douyinvod.com/v.mp4?x-signature=PlaySecret']},
        },
        'author': {
            'uid': '2344610704669175',
            'sec_uid': 'MS4wLjABAAAAtest1234',
            'signature': '上海花店 高定花礼 bio preserved',
            'secret': 0,
            'avatar_larger': {'url_list': ['https://p3.douyinpic.com/av.webp?x-signature=Av%2F1%3D']},
        },
    },
}
cleaned = oh.clean(sample)
assert cleaned['authentication_token'] == '[REDACTED]'
assert cleaned['x-signature'] == '[REDACTED]'
assert cleaned['aweme_detail']['cookie'] == '[REDACTED]'
assert cleaned['aweme_detail']['share_info']['share_signature_url'] == '[REDACTED]'
assert cleaned['aweme_detail']['author']['signature'] == '上海花店 高定花礼 bio preserved'
assert cleaned['aweme_detail']['author']['secret'] == '[REDACTED]'
assert 'x-signature=REDACTED' in cleaned['aweme_detail']['video']['origin_cover']['url_list'][0]
assert 'x-signature=REDACTED' in cleaned['aweme_detail']['video']['play_addr']['url_list'][0]

# 2. validate_private_media allows ONLY valid douyinpic/byteimg/toutiaoimg cover/avatar URLs matching redacted path
raw_cover = sample['aweme_detail']['video']['origin_cover']['url_list'][0]
raw_avatar = sample['aweme_detail']['author']['avatar_larger']['url_list'][0]
raw_play = sample['aweme_detail']['video']['play_addr']['url_list'][0]
validated = oh.validate_private_media(cleaned, [
    {'entity_type': 'aweme', 'entity_id': '7711030097416049594', 'path': ['aweme_detail', 'video', 'origin_cover', 'url_list', 0], 'url': raw_cover},
    {'entity_type': 'aweme', 'entity_id': '7711030097416049594', 'path': ['aweme_detail', 'author', 'avatar_larger', 'url_list', 0], 'url': raw_avatar},
    # Must reject non-media path (play_addr)
    {'entity_type': 'aweme', 'entity_id': '7711030097416049594', 'path': ['aweme_detail', 'video', 'play_addr', 'url_list', 0], 'url': raw_play},
    # Must reject tampered URL whose redacted value differs
    {'entity_type': 'aweme', 'entity_id': '7711030097416049594', 'path': ['aweme_detail', 'video', 'origin_cover', 'url_list', 0], 'url': 'https://p26-sign.douyinpic.com/evil.webp?x-signature=abc'},
    # Must reject wrong host
    {'entity_type': 'aweme', 'entity_id': '7711030097416049594', 'path': ['aweme_detail', 'video', 'origin_cover', 'url_list', 0], 'url': 'https://evil-douyinpic.com/img.webp?x-expires=123&x-signature=Ab%2BCd%3D'},
    # Must reject wrong entity_id
    {'entity_type': 'aweme', 'entity_id': '9999999999999999999', 'path': ['aweme_detail', 'video', 'origin_cover', 'url_list', 0], 'url': raw_cover},
])
assert len(validated) == 2, f'expected 2 validated records, got {validated}'
assert validated[0]['url'] == raw_cover
assert validated[1]['url'] == raw_avatar

# 3. verify_package retry on None and rejection of other package
reads = iter([None, 'com.ss.android.ugc.aweme'])
oh.verify_package(lambda: next(reads), 'com.ss.android.ugc.aweme', tries=2, pause=0, sleep=lambda _: None)
try:
    oh.verify_package(lambda: 'com.xingin.xhs', 'com.ss.android.ugc.aweme', tries=1, pause=0, sleep=lambda _: None)
    raise AssertionError('should have failed')
except oh.AttachError as err:
    assert str(err) == 'APP_MAIN_PROCESS_MISMATCH'

# 4. run_capture with FakeSession for user_posts + related user_profile + prefetched page 2
class FakeExports:
    def __init__(self):
        self.media_store = {}
    def reset(self): return {'at': 1000, 'hooked': True, 'paths': []}
    def allowpath(self, p): return [p]
    def allowmedia(self): pass
    def observerclock(self): return 1000
    def takemedia(self, oid): return self.media_store.pop(str(oid), [])

class FakeScript:
    def __init__(self):
        self.exports_sync = FakeExports()
        self.handler = None
    def on(self, sig, h): self.handler = h
    def load(self):
        self.handler({'type': 'send', 'payload': {'event': 'observer_ready', 'at': 1000}}, None)
    def unload(self): self.handler = None

class FakeSession:
    def __init__(self, sc): self.sc = sc
    def create_script(self, src): return self.sc

sc = FakeScript()
prof_avatar = 'https://p3.douyinpic.com/av.webp?x-signature=ProfSig%3D'
p1_cover = 'https://p26-sign.douyinpic.com/p1.webp?x-signature=P1Sig%3D'
p2_cover = 'https://p26-sign.douyinpic.com/p2.webp?x-signature=P2Sig%3D'
sc.exports_sync.media_store = {
    '1': [{'entity_type': 'user', 'entity_id': 'MS4wLjABAAAAtest1234', 'path': ['user', 'avatar_larger', 'url_list', 0], 'url': prof_avatar}],
    '2': [{'entity_type': 'aweme', 'entity_id': '1111111111111111111', 'path': ['aweme_list', 0, 'video', 'origin_cover', 'url_list', 0], 'url': p1_cover}],
    '3': [{'entity_type': 'aweme', 'entity_id': '2222222222222222222', 'path': ['aweme_list', 0, 'video', 'origin_cover', 'url_list', 0], 'url': p2_cover}],
}
notified = []
def trig():
    # Unrelated detail should be ignored
    sc.handler({'type': 'send', 'payload': {'event': 'response_json', 'at': 1050, 'status': 200, 'observation_id': '0',
        'request': {'host': 'aweme.snssdk.com', 'path': '/aweme/v1/aweme/detail/', 'query': [{'name': 'aweme_id', 'value': '999'}]},
        'body': {'status_code': 0, 'aweme_detail': {'aweme_id': '999'}}}}, None)
    # Matching user_profile
    sc.handler({'type': 'send', 'payload': {'event': 'response_json', 'at': 1060, 'status': 200, 'observation_id': '1',
        'request': {'host': 'aweme.snssdk.com', 'path': '/aweme/v1/user/profile/other/', 'query': [{'name': 'sec_user_id', 'value': 'MS4wLjABAAAAtest1234'}]},
        'body': oh.clean({'status_code': 0, 'user': {'uid': '12345', 'sec_uid': 'MS4wLjABAAAAtest1234', 'nickname': '花店', 'signature': '简介', 'avatar_larger': {'url_list': [prof_avatar]}}})}}, None)
    # Matching user_posts page 1
    sc.handler({'type': 'send', 'payload': {'event': 'response_json', 'at': 1070, 'status': 200, 'observation_id': '2',
        'request': {'host': 'aweme.snssdk.com', 'path': '/aweme/v1/aweme/post/', 'query': [{'name': 'sec_user_id', 'value': 'MS4wLjABAAAAtest1234'}, {'name': 'max_cursor', 'value': '0'}]},
        'body': oh.clean({'status_code': 0, 'sec_uid': 'MS4wLjABAAAAtest1234', 'has_more': 1, 'max_cursor': 555, 'aweme_list': [{'aweme_id': '1111111111111111111', 'video': {'origin_cover': {'url_list': [p1_cover]}}}]})}}, None)
    # Prefetched user_posts page 2
    sc.handler({'type': 'send', 'payload': {'event': 'response_json', 'at': 1080, 'status': 200, 'observation_id': '3',
        'request': {'host': 'aweme.snssdk.com', 'path': '/aweme/v1/aweme/post/', 'query': [{'name': 'sec_user_id', 'value': 'MS4wLjABAAAAtest1234'}, {'name': 'max_cursor', 'value': '555'}]},
        'body': oh.clean({'status_code': 0, 'sec_uid': 'MS4wLjABAAAAtest1234', 'has_more': 0, 'max_cursor': 0, 'aweme_list': [{'aweme_id': '2222222222222222222', 'video': {'origin_cover': {'url_list': [p2_cover]}}}]})}}, None)

res = oh.run_capture(
    FakeSession(sc), contract, 'user_posts', {'sec_user_id': 'MS4wLjABAAAAtest1234', 'max_cursor': '0', 'include_profile': True},
    timeout=5, private_media=True, trigger_fn=trig, notify_response=lambda: notified.append(True), clock_ms=lambda: 1100,
)
assert notified == [True]
assert res['private_media'][0]['url'] == p1_cover
assert res['related']['user_profile']['private_media'][0]['url'] == prof_avatar
assert res['related']['user_profile']['response']['user']['signature'] == '简介'
assert len(res['related_pages']) == 1
assert res['related_pages'][0]['private_media'][0]['url'] == p2_cover

# 5. Auth failure mapping (status_code=8)
sc2 = FakeScript()
def trig_auth():
    sc2.handler({'type': 'send', 'payload': {'event': 'response_json', 'at': 1050, 'status': 200, 'observation_id': '9',
        'request': {'host': 'aweme.snssdk.com', 'path': '/aweme/v1/aweme/detail/', 'query': [{'name': 'aweme_id', 'value': '7711030097416049594'}]},
        'body': {'status_code': 8, 'status_msg': '请先登录'}}}, None)
try:
    oh.run_capture(FakeSession(sc2), contract, 'detail', {'aweme_id': '7711030097416049594'}, timeout=5, trigger_fn=trig_auth, clock_ms=lambda: 1100)
    raise AssertionError('should have raised LOGIN_OR_VERIFICATION_REQUIRED')
except oh.CaptureError as err:
    assert str(err) == 'LOGIN_OR_VERIFICATION_REQUIRED'
print('PYTHON_OBSERVER_HOST_OK')
`;
  const out = execFileSync(PYTHON, ['-B', '-c', script], {
    env: { ...process.env, ENABLE_TIKHUB_NETWORK: '0', ENABLE_LLM_NETWORK: '0' },
    encoding: 'utf8',
  });
  assert.match(out, /PYTHON_OBSERVER_HOST_OK/);
});

test('DouyinObserverHost reuses single process per App PID and cleans up cleanly on detach/close', async () => {
  const spawned = [];
  const spawnProcess = (_python, args) => {
    const child = new EventEmitter();
    child.args = args;
    child.stdout = new PassThrough();
    child.killed = false;
    let pending = null;
    const out = (v) => setImmediate(() => child.stdout.write(JSON.stringify(v) + '\n'));
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        setImmediate(() => child.emit('close', null));
      }
      return true;
    };
    child.stdin = new Writable({
      write(data, _e, cb) {
        for (const line of String(data).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.operation) {
            pending = msg;
            out({ event: 'perform_action' });
          } else if (msg.action) {
            if (pending.values?.detach) {
              out({ event: 'error', code: 'OBSERVER_DETACHED', diagnostics: { stage: 'host' } });
            } else {
              out({
                event: 'result',
                result: {
                  operation: pending.operation,
                  status: 200,
                  response: { status_code: 0, aweme_detail: { aweme_id: pending.values.aweme_id } },
                  request: { host: 'aweme.snssdk.com', path: '/aweme/v1/aweme/detail/', query: [] },
                },
              });
            }
          }
        }
        cb();
      },
    });
    spawned.push(child);
    out({ event: 'host_ready', pid: 100 });
    return child;
  };

  const host = new DouyinObserverHost({ python: 'py', contractPath: CONTRACT_PATH, spawnProcess, startTimeoutMs: 500 });
  const baseOpts = {
    endpoint: '127.0.0.1:45000',
    pid: 100,
    operation: 'detail',
    values: { aweme_id: '7711030097416049594' },
    guard: () => {},
    trigger: async () => {},
  };
  const r1 = await host.capture(baseOpts);
  const r2 = await host.capture(baseOpts);
  assert.equal(r1.response.aweme_detail.aweme_id, '7711030097416049594');
  assert.equal(r2.response.aweme_detail.aweme_id, '7711030097416049594');
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.some((a) => a.endsWith('observer_host.py')));

  await assert.rejects(host.capture({ ...baseOpts, values: { aweme_id: '1', detach: true } }), { code: 'OBSERVER_DETACHED' });
  assert.equal(spawned[0].killed, true);
  assert.equal(host.alive('127.0.0.1:45000', 100), false);

  await host.capture({ ...baseOpts, pid: 200 });
  assert.equal(spawned.length, 2);
  await host.close();
  assert.equal(spawned[1].killed, true);
});

test('projection.js + result_evidence.js round-trip preserves validated douyinpic x-signature URLs and keeps secrets redacted', (t) => {
  const sample = sampleAweme();
  const redactedBody = redact({ status_code: 0, aweme_detail: sample.aweme });

  // Verify non-media secrets are redacted and author.signature bio is preserved
  assert.equal(redactedBody.aweme_detail.authentication_token, '[REDACTED]');
  assert.equal(redactedBody.aweme_detail.cookie, '[REDACTED]');
  assert.equal(redactedBody.aweme_detail.share_info.share_signature_url, '[REDACTED]');
  assert.equal(redactedBody.aweme_detail.author.signature, sample.aweme.author.signature);
  assert.equal(redactedBody.aweme_detail.author.secret, '[REDACTED]');
  assert.match(redactedBody.aweme_detail.video.origin_cover.url_list[0], /x-signature=REDACTED/);
  assert.match(redactedBody.aweme_detail.video.play_addr.url_list[0], /x-signature=REDACTED/);
  assert.match(redactedBody.aweme_detail.video.play_addr.url_list[0], /msToken=REDACTED/);

  const captureResult = {
    operation: 'detail',
    status: 200,
    captured_at_ms: 1766664000000,
    request: {
      host: 'aweme.snssdk.com',
      path: '/aweme/v1/aweme/detail/',
      query: [
        { name: 'aweme_id', value: '7711030097416049594' },
        { name: 'x-signature', value: 'leaked_req_sig' },
        { name: 'msToken', value: 'leaked_ms_token' },
      ],
    },
    response: redactedBody,
    private_media: [
      { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_detail', 'video', 'origin_cover', 'url_list', 0], url: sample.rawCover },
      { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_detail', 'video', 'cover', 'url_list', 0], url: sample.rawCover2 },
      { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_detail', 'images', 0, 'url_list', 0], url: sample.rawImg },
      { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_detail', 'author', 'avatar_larger', 'url_list', 0], url: sample.rawAvatar },
      // Attempted unauthorized injections that MUST be rejected:
      { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_detail', 'video', 'play_addr', 'url_list', 0], url: sample.rawPlay },
      { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_detail', 'video', 'origin_cover', 'url_list', 0], url: 'https://evil.example.com/a.webp?x-signature=bad' },
    ],
  };

  const item = projectDetailItem(captureResult, { post_id: '7711030097416049594' });
  assert.equal(item.key, 'page:1');
  assert.equal(item.value.phase, 'page');
  assert.equal(item.value.transport, 'android_passive');
  assert.equal(item.value.data.records.length, 1);
  assert.equal(item.value.data.records[0].endpoint, 'aweme_v1_aweme_detail');

  // Externalize via real service/result_evidence.js + RawEvidenceStore
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rawStore = new RawEvidenceStore(root);
  const claim = {
    request_id: 'req-dy-1',
    target: { post_id: '7711030097416049594' },
    payload: { platform: 'douyin', operation: 'post.detail' },
  };
  const persisted = persistResult(rawStore, claim, item.value);
  assert.equal(persisted.data.records[0].body, undefined, 'body must be externalized');
  assert.ok(persisted.data.records[0].raw_ref?.observation_id, 'raw_ref.observation_id required by douyin.py');

  // Simulate douyin.py:_extract_bodies() reading raw_ref
  const restored = rawStore.readJson(persisted.data.records[0].raw_ref);
  assert.equal(restored.aweme_detail.aweme_id, '7711030097416049594');
  // Validated cover / image / avatar URLs retain unredacted x-signature
  assert.equal(restored.aweme_detail.video.origin_cover.url_list[0], sample.rawCover);
  assert.equal(restored.aweme_detail.video.cover.url_list[0], sample.rawCover2);
  assert.equal(restored.aweme_detail.images[0].url_list[0], sample.rawImg);
  assert.equal(restored.aweme_detail.author.avatar_larger.url_list[0], sample.rawAvatar);
  // Non-media x-signature / cookie / token / play_addr remain REDACTED!
  assert.equal(restored.aweme_detail.authentication_token, '[REDACTED]');
  assert.equal(restored.aweme_detail.cookie, '[REDACTED]');
  assert.equal(restored.aweme_detail.share_info.share_signature_url, '[REDACTED]');
  assert.match(restored.aweme_detail.video.play_addr.url_list[0], /x-signature=REDACTED/);
  assert.match(restored.aweme_detail.video.play_addr.url_list[0], /msToken=REDACTED/);
  assert.equal(restored.aweme_detail.author.signature, sample.aweme.author.signature);
  // Native request evidence has query secrets redacted
  const serializedPersisted = JSON.stringify(persisted);
  assert.equal(serializedPersisted.includes('leaked_req_sig'), false);
  assert.equal(serializedPersisted.includes('leaked_ms_token'), false);

  // Also test multi/aweme/detail normalization
  const multiBody = redact({ status_code: 0, aweme_details: [sample.aweme] });
  const multiItem = projectDetailItem(
    {
      ...captureResult,
      response: multiBody,
      private_media: [
        { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_details', 0, 'video', 'origin_cover', 'url_list', 0], url: sample.rawCover },
      ],
    },
    { post_id: '7711030097416049594' },
  );
  assert.equal(multiItem.value.data.records[0].body.aweme_detail.video.origin_cover.url_list[0], sample.rawCover);

  // Unit guard checks
  assert.equal(isAllowedMediaUrl('https://p26-sign.douyinpic.com/a.webp'), true);
  assert.equal(isAllowedMediaUrl('https://p3.toutiaoimg.com/a.webp'), true);
  assert.equal(isAllowedMediaUrl('https://user:pass@p26-sign.douyinpic.com/a.webp'), false);
  assert.equal(isAllowedMediaUrl('https://evil-douyinpic.com/a.webp'), false);
  assert.equal(isAllowedMediaPath(['aweme_detail', 'video', 'origin_cover', 'url_list', 0]), true);
  assert.equal(isAllowedMediaPath(['aweme_detail', 'video', 'play_addr', 'url_list', 0]), false);
  assert.equal(cleanString('https://a.com/?x-signature=abc%2B1%3D&k=v'), 'https://a.com/?x-signature=REDACTED&k=v');
});

test('DouyinPhoneAdapter executes post.detail, profile.get (sec_uid & uid), and paginated profile.posts via passive Frida', async (t) => {
  const store = new Store();
  t.after(() => store.close());
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', clipboard_port: 38701 });
  const device = store.devices()[0];
  const lease = { device_id: device.id, token: 'tok', generation: 1 };
  const sample1 = sampleAweme('7711030097416049594');
  const sample2 = sampleAweme('7711030097416049595');
  const sample3 = sampleAweme('7711030097416049596');

  // 1. post.detail
  {
    const { gateway, executed } = makeGatewayMock(store, device);
    const committed = [];
    let runtimeClosed = null;
    const adapter = new DouyinPhoneAdapter({
      gateway,
      store,
      deviceId: device.id,
      pollIntervalMs: 5,
      overlayCheckAfterMs: 50,
      maxTriggerWaitMs: 200,
      runtimeFactory: () => ({
        ensure: async () => ({ pid: 25998, endpoint: '127.0.0.1:45001', app: { version: '40.8.0' } }),
        close: async (opts) => {
          runtimeClosed = opts;
        },
      }),
      capture: async ({ operation, values, trigger, privateMedia }) => {
        assert.equal(operation, 'detail');
        assert.equal(values.aweme_id, '7711030097416049594');
        assert.equal(privateMedia, true);
        let ready = false;
        await trigger({
          responseReady: () => ready,
          guard: () => {},
        });
        ready = true;
        return {
          operation: 'detail',
          status: 200,
          captured_at_ms: 1766664000000,
          request: { host: 'aweme.snssdk.com', path: '/aweme/v1/aweme/detail/', query: [{ name: 'aweme_id', value: '7711030097416049594' }] },
          response: redact({ status_code: 0, aweme_detail: sample1.aweme }),
          private_media: [
            { entity_type: 'aweme', entity_id: '7711030097416049594', path: ['aweme_detail', 'video', 'origin_cover', 'url_list', 0], url: sample1.rawCover },
          ],
        };
      },
    });

    await adapter.execute({
      claim: { device_id: device.id, lease, target: { post_id: '7711030097416049594' }, payload: { platform: 'douyin', operation: 'post.detail', params: {}, limits: { max_pages: 1 } } },
      resume: { seen_ids: [], binding: 'b1' },
      signal: new AbortController().signal,
      guard: () => {},
      input: async (fn) => fn(),
      commit: (p) => committed.push(p),
      waitForDecision: async () => 'continue',
    });

    assert.ok(executed.some((c) => c.args.join(' ').includes('snssdk1128://aweme/detail/7711030097416049594')));
    assert.equal(committed.length, 1);
    const item = committed[0].items[0];
    assert.equal(item.key, 'page:1');
    assert.equal(item.value.transport, 'android_passive');
    assert.equal(item.value.data.records[0].endpoint, 'aweme_v1_aweme_detail');
    assert.equal(item.value.data.records[0].body.aweme_detail.video.origin_cover.url_list[0], sample1.rawCover);
    assert.equal(item.value.data.records[0].body.aweme_detail.authentication_token, '[REDACTED]');
    assert.deepEqual(runtimeClosed, { keep: false });
  }

  // 2. profile.get with both sec_uid (MS4w...) and numeric uid
  for (const [uid, expectedLink] of [
    ['MS4wLjABAAAAjYgZnFjihSLwR2xJCzQexN6qTP7kFlEEZEwVxh2JouAWufEf9gULkRg7a6TUT5BS', 'snssdk1128://user/profile?sec_uid=MS4wLjABAAAAjYgZnFjihSLwR2xJCzQexN6qTP7kFlEEZEwVxh2JouAWufEf9gULkRg7a6TUT5BS'],
    ['2344610704669175', 'snssdk1128://user/profile/2344610704669175'],
  ]) {
    assert.equal(profileDeepLink(uid), expectedLink);
    const { gateway, executed } = makeGatewayMock(store, device);
    const committed = [];
    const adapter = new DouyinPhoneAdapter({
      gateway,
      store,
      deviceId: device.id,
      pollIntervalMs: 5,
      overlayCheckAfterMs: 50,
      maxTriggerWaitMs: 100,
      runtimeFactory: () => ({
        ensure: async () => ({ pid: 25998, endpoint: '127.0.0.1:45001', app: { version: '40.8.0' } }),
        close: async () => {},
      }),
      capture: async ({ operation, trigger }) => {
        assert.equal(operation, 'user_profile');
        await trigger({ responseReady: () => true, guard: () => {} });
        return {
          operation: 'user_profile',
          status: 200,
          captured_at_ms: 1766664001000,
          request: { host: 'aweme.snssdk.com', path: '/aweme/v1/user/profile/other/', query: [] },
          response: redact({ status_code: 0, user: sample1.aweme.author }),
          private_media: [
            { entity_type: 'user', entity_id: sample1.aweme.author.sec_uid, path: ['user', 'avatar_larger', 'url_list', 0], url: sample1.rawAvatar },
          ],
        };
      },
    });
    await adapter.execute({
      claim: { device_id: device.id, lease, target: { user_id: uid }, payload: { platform: 'douyin', operation: 'profile.get', params: {}, limits: { max_pages: 1 } } },
      resume: { seen_ids: [], binding: 'b2' },
      signal: new AbortController().signal,
      guard: () => {},
      input: async (fn) => fn(),
      commit: (p) => committed.push(p),
      waitForDecision: async () => 'continue',
    });
    assert.ok(executed.some((c) => c.args.join(' ').includes(expectedLink)));
    const rec = committed[0].items[0].value.data.records[0];
    assert.equal(rec.endpoint, 'aweme_v1_user_profile_other');
    assert.equal(rec.body.user.nickname, 'ROSEISLAND上海');
    assert.equal(rec.body.user.signature, sample1.aweme.author.signature);
    assert.equal(rec.body.user.avatar_larger.url_list[0], sample1.rawAvatar);
  }

  // 3. profile.posts with initial user_profile + page 1 + humanized scroll page 2
  {
    const { gateway, executed } = makeGatewayMock(store, device);
    const committed = [];
    let call = 0;
    const adapter = new DouyinPhoneAdapter({
      gateway,
      store,
      deviceId: device.id,
      pollIntervalMs: 5,
      overlayCheckAfterMs: 50,
      maxTriggerWaitMs: 100,
      scrollPauseRangeMs: [5, 10],
      runtimeFactory: () => ({
        ensure: async () => ({ pid: 25998, endpoint: '127.0.0.1:45001', app: { version: '40.8.0' } }),
        close: async () => {},
      }),
      capture: async ({ operation, values, trigger }) => {
        call++;
        assert.equal(operation, 'user_posts');
        if (call === 1) {
          assert.equal(values.include_profile, true);
          await trigger({ responseReady: () => true, guard: () => {} });
          return {
            operation: 'user_posts',
            status: 200,
            captured_at_ms: 1766664002000,
            request: { host: 'aweme.snssdk.com', path: '/aweme/v1/aweme/post/', query: [{ name: 'max_cursor', value: '0' }] },
            response: redact({
              status_code: 0,
              sec_uid: sample1.aweme.author.sec_uid,
              has_more: 1,
              max_cursor: 1763828000000,
              min_cursor: 1763828101000,
              aweme_list: [sample1.aweme, sample2.aweme],
            }),
            private_media: [
              { entity_type: 'aweme', entity_id: sample1.aweme.aweme_id, path: ['aweme_list', 0, 'video', 'origin_cover', 'url_list', 0], url: sample1.rawCover },
            ],
            related: {
              user_profile: {
                operation: 'user_profile',
                status: 200,
                captured_at_ms: 1766664001500,
                request: { host: 'aweme.snssdk.com', path: '/aweme/v1/user/profile/other/', query: [] },
                response: redact({ status_code: 0, user: sample1.aweme.author }),
                private_media: [
                  { entity_type: 'user', entity_id: sample1.aweme.author.sec_uid, path: ['user', 'avatar_larger', 'url_list', 0], url: sample1.rawAvatar },
                ],
              },
            },
          };
        }
        assert.equal(values.max_cursor, '1763828000000');
        let swiped = 0;
        await trigger({
          responseReady: () => swiped++ >= 1,
          guard: () => {},
        });
        return {
          operation: 'user_posts',
          status: 200,
          captured_at_ms: 1766664005000,
          request: { host: 'aweme.snssdk.com', path: '/aweme/v1/aweme/post/', query: [{ name: 'max_cursor', value: '1763828000000' }] },
          response: redact({
            status_code: 0,
            sec_uid: sample1.aweme.author.sec_uid,
            has_more: 0,
            max_cursor: 0,
            aweme_list: [sample3.aweme],
          }),
          private_media: [
            { entity_type: 'aweme', entity_id: sample3.aweme.aweme_id, path: ['aweme_list', 0, 'video', 'origin_cover', 'url_list', 0], url: sample3.rawCover },
          ],
        };
      },
    });

    await adapter.execute({
      claim: {
        device_id: device.id,
        lease,
        target: { user_id: sample1.aweme.author.sec_uid },
        payload: { platform: 'douyin', operation: 'profile.posts', params: { max_items: 5 }, limits: { max_pages: 5 } },
      },
      resume: { seen_ids: [], binding: 'b3' },
      signal: new AbortController().signal,
      guard: () => {},
      input: async (fn) => fn(),
      commit: (p) => committed.push(p),
      waitForDecision: async () => 'continue',
    });

    assert.equal(call, 2);
    assert.equal(committed.length, 2);
    assert.equal(committed[0].items[0].key, 'page:1');
    assert.deepEqual(
      committed[0].items[0].value.data.records.map((r) => r.endpoint),
      ['aweme_v1_user_profile_other', 'aweme_v1_aweme_post'],
    );
    assert.equal(committed[0].items[0].value.data.records[0].body.user.avatar_larger.url_list[0], sample1.rawAvatar);
    assert.equal(committed[0].items[0].value.data.records[1].body.aweme_list[0].video.origin_cover.url_list[0], sample1.rawCover);
    assert.equal(committed[1].items[0].key, 'page:2');
    assert.equal(committed[1].items[0].value.data.records[0].endpoint, 'aweme_v1_aweme_post');
    assert.equal(committed[1].items[0].value.data.records[0].body.aweme_list[0].aweme_id, '7711030097416049596');
    assert.ok(executed.some((c) => c.args.join(' ').includes('swipe')), 'page 2 should trigger humanized upward swipe');
  }
});

test('DouyinPhoneAdapter detects captcha and login overlays via uiautomator fallback with scope platform', async (t) => {
  const store = new Store();
  t.after(() => store.close());
  store.register({ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', clipboard_port: 38701 });
  const device = store.devices()[0];
  const lease = { device_id: device.id, token: 'tok', generation: 1 };

  for (const [xml, expectedCode] of [
    ['<hierarchy><node text="请完成安全验证" package="com.ss.android.ugc.aweme"/></hierarchy>', 'VERIFICATION_REQUIRED'],
    ['<hierarchy><node text="请先登录" package="com.ss.android.ugc.aweme"/></hierarchy>', 'LOGIN_OR_VERIFICATION_REQUIRED'],
  ]) {
    const { gateway } = makeGatewayMock(store, device, { uiXml: xml });
    const adapter = new DouyinPhoneAdapter({
      gateway,
      store,
      deviceId: device.id,
      pollIntervalMs: 5,
      overlayCheckAfterMs: 50,
      maxTriggerWaitMs: 100,
      runtimeFactory: () => ({
        ensure: async () => ({ pid: 25998, endpoint: '127.0.0.1:45001', app: { version: '40.8.0' } }),
        close: async () => {},
      }),
      capture: async () => {
        throw Object.assign(Error('CAPTURE_TIMEOUT'), { code: 'CAPTURE_TIMEOUT', scope: 'device', diagnostics: { observed_requests: [] } });
      },
    });
    await assert.rejects(
      adapter.execute({
        claim: { device_id: device.id, lease, target: { post_id: '7711030097416049594' }, payload: { platform: 'douyin', operation: 'post.detail', params: {}, limits: { max_pages: 1 } } },
        resume: { seen_ids: [], binding: 'b' },
        signal: new AbortController().signal,
        guard: () => {},
        input: async (fn) => fn(),
        commit: () => {},
      }),
      (err) => err.code === expectedCode && err.scope === 'platform',
    );
  }
});

test('DouyinPhoneAdapter.close() stops only observer without killing shared Frida server', async () => {
  let observerClosed = 0;
  let gatewayCalls = 0;
  const adapter = new DouyinPhoneAdapter({
    store: { devices: () => [] },
    gateway: {
      execute: () => {
        gatewayCalls++;
      },
      executeTrusted: () => {
        gatewayCalls++;
      },
    },
    observerFactory: () => ({
      close: async () => {
        observerClosed++;
      },
    }),
  });
  adapter.ensureObserver();
  await adapter.close();
  assert.equal(observerClosed, 1);
  assert.equal(gatewayCalls, 0);
});

test('douyin-phone android_clipboard accepts adb.clipboardBrowser (com.android.browser on Redmi) and rejects unknown browsers', async () => {
  const vm = require('node:vm');
  let launchedPkg = null;
  const elements = { textarea: { addEventListener() {}, focus() {} }, '#status': {}, '#read': {} };
  const adb = {
    serial: '7e9c701e',
    clipboardBrowser: 'com.android.browser',
    executable: 'mock-adb',
    execute: async () => ({ stdout: '' }),
    command: async () => '',
    wait: async () => {},
    shell: async (...args) => {
      const pIdx = args.indexOf('-p');
      if (pIdx >= 0) launchedPkg = args[pIdx + 1];
      const target = args.find((x) => String(x).startsWith('http://127.0.0.1:'));
      const html = await (await fetch(target)).text();
      const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
      vm.runInNewContext(script, {
        document: { querySelector: (sel) => elements[sel] },
        navigator: { clipboard: { writeText: async () => {} } },
        location: { pathname: new URL(target).pathname },
        fetch: async (_url, options) => fetch(target, options),
      });
      return '';
    },
    tapLabel: async () => {
      await elements['#read'].onclick();
      return true;
    },
  };
  await writeAndroidClipboard(adb, '测试词', { port: 0 });
  assert.equal(launchedPkg, 'com.android.browser');

  await assert.rejects(
    writeAndroidClipboard({ ...adb, clipboardBrowser: 'com.evil.browser' }, 'x', { port: 0 }),
    /Unsupported clipboard browser/,
  );
});
