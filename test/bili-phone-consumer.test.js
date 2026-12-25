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
const vm = require('node:vm');

const {
  BiliPhoneAdapter,
  BILI_PHONE_OPS,
  DEFAULT_CONTRACT_PATH,
  parseBiliVideoId,
  parseBiliMid,
  normalizeSpaceProfile,
  normalizeSpaceArchiveItem,
  dismissBiliOverlays,
  readBiliUi,
} = require('../adapters/bili-phone/consumer');
const { BiliObserverHost } = require('../adapters/bili-phone/capture');
const { PhoneRuntime } = require('../adapters/xhs-phone/runtime');
const { persistResult } = require('../service/result_evidence');

const REPO_ROOT = path.resolve(__dirname, '..');
const PYTHON = fs.existsSync(path.join(REPO_ROOT, '.venv/bin/python'))
  ? path.join(REPO_ROOT, '.venv/bin/python')
  : process.env.PYTHON || 'python3';

function runPy(code) {
  const out = execFileSync(PYTHON, ['-B', '-c', code], {
    cwd: REPO_ROOT,
    env: { ...process.env, ENABLE_TIKHUB_NETWORK: '0', ENABLE_LLM_NETWORK: '0' },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

// ---------------------------------------------------------------------------
// 1. Contract & PhoneRuntime cross-version compatibility + preserveExistingServer
// ---------------------------------------------------------------------------

test('contracts/bili-app.json is version-tolerant across 9.18.0 and 9.25.0+ and preserves existing frida-server', async (t) => {
  const contract = JSON.parse(fs.readFileSync(DEFAULT_CONTRACT_PATH, 'utf8'));
  assert.equal(contract.package, 'tv.danmaku.bili');
  assert.equal(contract.frida_version, '16.7.19');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'frida');
  fs.writeFileSync(binary, 'bili-frida-fixture');
  const sha = crypto.createHash('sha256').update('bili-frida-fixture').digest('hex');

  function makeRuntimeFixture(version, { serverRunning = true } = {}) {
    const calls = [];
    const state = { running: serverRunning, forward: false, appPid: '30529' };
    const adb = {
      serial: '7e9c701e',
      devices: async () => [{ serial: '7e9c701e', state: 'device' }],
      wait: async () => {},
      shell: async (...args) => {
        calls.push(args);
        if (args[0] === 'pidof') return args[1] === 'tv.danmaku.bili' ? state.appPid : state.running ? '17535' : '';
        if (args[0] === 'dumpsys' && args[1] === 'package') return `versionName=${version}`;
        if (args[0] === 'dumpsys') {
          return (
            `mResumedActivity: ActivityRecord{abc u0 tv.danmaku.bili/.MainActivityV2}\n` +
            ` * Hist #0: ActivityRecord{abc u0 tv.danmaku.bili/.MainActivityV2}\n` +
            ` app=ProcessRecord{xyz ${state.appPid}:tv.danmaku.bili/u0}`
          );
        }
        if (args[0] === 'pm') return 'package:/data/app/~~bili==/base.apk';
        if (args[0] === 'cat') return 'tv.danmaku.bili\0';
        return '';
      },
      command: async (args) => {
        calls.push(args);
        if (args[0] === 'forward') {
          if (args[1] === 'tcp:0') {
            state.forward = true;
            return '42123';
          }
          if (args[1] === '--list') return state.forward ? '7e9c701e tcp:42123 tcp:27043' : '';
          if (args[1] === '--remove') {
            state.forward = false;
            return '';
          }
        }
        const cmd = args[3] || '';
        if (cmd.includes('sha256sum')) return `${sha} file`;
        if (cmd.includes(' -l ')) {
          state.running = true;
          return '';
        }
        if (cmd.includes('/stat')) return state.running ? `17535 (frida) ${['S', ...Array(18).fill('0'), '998877'].join(' ')}` : '';
        if (cmd.includes('kill ')) {
          state.running = false;
          return '';
        }
        return '';
      },
    };
    const runtime = new PhoneRuntime(adb, {
      binary,
      sha256: sha,
      contract,
      preserveExistingServer: true,
    });
    return { runtime, calls, state };
  }

  for (const ver of ['9.18.0', '9.25.0', '9.31.2']) {
    const f = makeRuntimeFixture(ver, { serverRunning: true });
    const ensured = await f.runtime.ensure();
    assert.equal(ensured.pid, 30529);
    assert.equal(ensured.app.version, ver);
    assert.equal(f.runtime.ownedServer, null, 'pre-existing frida-server is not adopted when preserveExistingServer=true');
    await f.runtime.close();
    assert.equal(f.state.running, true, 'pre-existing frida-server PID 17535 must NOT be killed');
    assert.ok(f.calls.some((a) => a[0] === 'forward' && a[1] === '--remove' && a[2] === 'tcp:42123'));
    assert.equal(f.calls.some((a) => String(a[3] || '').includes('kill ')), false);
  }

  const tooOld = makeRuntimeFixture('9.17.9');
  await assert.rejects(tooOld.runtime.ensure(), { code: 'APP_VERSION_MISMATCH' });
});

// ---------------------------------------------------------------------------
// 2. Pure-Python Protobuf decoding (ViewReply + SubtitleViewReply) & Subtitles
// ---------------------------------------------------------------------------

test('proto_decode.py decodes ViewReply (primary path + recursive fallback + proto3 zeros) and SubtitleViewReply', () => {
  const res = runPy(`
import json, sys
sys.path.insert(0, 'adapters/bili-phone')
from proto_decode import (
    decode_view_reply,
    decode_subtitle_view_reply,
    pick_best_subtitle_track,
    fetch_optional_subtitles,
    strip_subtitle_urls,
    validate_subtitle_url,
    redact_bili_json,
)

def enc_varint(n):
    out = bytearray()
    while True:
        b = n & 0x7f
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)

def f_int(num, val):
    return enc_varint((num << 3) | 0) + enc_varint(val)

def f_bytes(num, data):
    if isinstance(data, str):
        data = data.encode('utf-8')
    return enc_varint((num << 3) | 2) + enc_varint(len(data)) + data

# Build realistic ViewReply wire bytes matching Redmi 9.25.0 & OnePlus 9.18.0
stat = (
    f_bytes(1, f_int(1, 232874) + f_bytes(2, '23.3万播放')) +
    f_bytes(2, f_int(1, 260)) +
    f_int(3, 215) +
    f_int(4, 1216) +
    f_int(5, 1278) +
    f_int(6, 254) +
    f_int(7, 7736)
)
arc = (
    f_int(1, 117737619784785) +
    f_int(2, 44215633261) +
    f_int(3, 287) +
    f_bytes(4, stat) +
    f_bytes(5, 'BV1xECTzxEiS') +
    f_bytes(8, 'http://i1.hdslb.com/bfs/archive/912c92bb.jpg') +
    f_int(9, 212) +
    f_bytes(10, '中餐申遗成功！潮州菜位列其中！')
)
owner = (
    f_bytes(3, '渣叔爱酒') +
    f_bytes(4, '114.3万粉丝') +
    f_bytes(8, '浙江') +
    f_bytes(11, 'http://i2.hdslb.com/bfs/face/avatar.jpg') +
    f_int(12, 273831140)
)
ugc_intro = (
    f_bytes(1, f_int(1, 10) + f_bytes(2, '中餐')) +
    f_bytes(1, f_int(1, 11) + f_bytes(2, '潮汕美食')) +
    f_int(7, 1796548800) +
    f_bytes(8, f_bytes(1, '欣赏潮州菜，感受潮州菜！') + f_int(2, 1))
)
# Standard path tab.1.2.2.3
tab_standard = f_bytes(1, f_bytes(2, f_bytes(2, f_bytes(3, ugc_intro))))
view_raw = f_bytes(2, arc) + f_bytes(4, owner) + f_bytes(5, tab_standard)
decoded = decode_view_reply(view_raw)

# Fallback path tab.1.4.6.9 (shifted module nesting)
tab_shifted = f_bytes(1, f_bytes(4, f_bytes(6, f_bytes(9, ugc_intro))))
view_shifted = decode_view_reply(f_bytes(2, arc) + f_bytes(4, owner) + f_bytes(5, tab_shifted))

# Proto3 zero-value fidelity: stat present with only plays=12 (comments/fav/coin/share/like omitted on wire => 0)
stat_zeros = f_bytes(1, f_int(1, 12))
arc_zeros = f_int(1, 999) + f_bytes(4, stat_zeros) + f_bytes(5, 'BV1zero000001') + f_bytes(10, '零互动测试')
view_zeros = decode_view_reply(f_bytes(2, arc_zeros))

# SubtitleViewReply with ai-en, ai-zh, and human zh-CN tracks
item_en = (
    f_int(1, 1001) + f_bytes(2, '1001') + f_bytes(3, 'ai-en') + f_bytes(4, 'English') +
    f_bytes(5, 'http://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/en?auth_key=SECRET_EN') +
    f_int(7, 1) + f_bytes(8, 'EN') + f_int(10, 2)
)
item_ai_zh = (
    f_int(1, 1002) + f_bytes(2, '1002') + f_bytes(3, 'ai-zh') + f_bytes(4, '中文') +
    f_bytes(5, 'http://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/zh?auth_key=SECRET_AI_ZH') +
    f_int(7, 1) + f_bytes(8, '中文') + f_int(10, 2)
)
item_human_zh = (
    f_int(1, 1003) + f_bytes(2, '1003') + f_bytes(3, 'zh-CN') + f_bytes(4, '中文（中国）') +
    f_bytes(5, 'http://i0.hdslb.com/bfs/subtitle/human.json?auth_key=SECRET_HUMAN') +
    f_int(7, 0) + f_bytes(8, '中文') + f_int(10, 0)
)
video_sub_ai_only = f_bytes(3, item_en) + f_bytes(3, item_ai_zh)
sub_reply_ai = f_bytes(1, video_sub_ai_only)
sub_reply_human = f_bytes(1, video_sub_ai_only + f_bytes(3, item_human_zh))

tracks_ai = decode_subtitle_view_reply(sub_reply_ai)
tracks_human = decode_subtitle_view_reply(sub_reply_human)
tracks_direct = decode_subtitle_view_reply(video_sub_ai_only)

fetched_urls = []
def ok_fetcher(url, timeout, max_bytes):
    fetched_urls.append({'url': url, 'timeout': timeout, 'max_bytes': max_bytes})
    return json.dumps({
        'body': [
            {'from': 0.5, 'to': 2.1, 'content': '哈喽大家好'},
            {'from': 2.2, 'to': 4.8, 'content': '中餐申遗成功'},
        ]
    }, ensure_ascii=False).encode('utf-8')

def fail_fetcher(url, timeout, max_bytes):
    raise TimeoutError('network down')

subs_ai = fetch_optional_subtitles(tracks_ai, fetcher=ok_fetcher)
subs_human = fetch_optional_subtitles(tracks_human, fetcher=ok_fetcher)
subs_fail = fetch_optional_subtitles(tracks_ai, fetcher=fail_fetcher)
subs_evil = fetch_optional_subtitles([{'lan': 'zh-CN', 'lan_doc': '中文', 'subtitle_url': 'https://evil.example.com/sub.json?auth_key=LEAK', 'ai_type': 0}], fetcher=ok_fetcher)

# Redaction test: card.sign preserved, query sign & access_key & uri sign redacted
space_raw = {
    'code': 0,
    'sign': 'SHOULD_REDACT_TOP_SIGN',
    'data': {
        'card': {
            'mid': '273831140',
            'name': '渣叔爱酒',
            'sign': '专注潮汕美食与美酒，商务合作私信',
            'access_key': 'TOP_SECRET_KEY',
        },
        'archive': {
            'count': 462,
            'item': [
                {'bvid': 'BV1e4S4zVESf', 'uri': 'bilibili://video/1178?player_preload=https%3A%2F%2Fcdn.example%2Fa.m4s%3Fsign%3D8ff9d6%26auth_key%3DSECRET99'}
            ]
        }
    }
}
redacted_space = redact_bili_json(space_raw)

print(json.dumps({
    'decoded': decoded,
    'view_shifted_pub': view_shifted['published_at'],
    'view_shifted_tags': view_shifted['tags'],
    'view_shifted_path': view_shifted['raw']['ugc_intro_path'],
    'view_zeros': view_zeros['metrics'],
    'tracks_ai_count': len(tracks_ai),
    'tracks_direct_count': len(tracks_direct),
    'stripped_tracks': strip_subtitle_urls(tracks_ai),
    'subs_ai': subs_ai,
    'subs_human': subs_human,
    'subs_fail': subs_fail,
    'subs_evil': subs_evil,
    'fetched_urls': fetched_urls,
    'evil_url_ok': validate_subtitle_url('https://evil.example.com/a.json'),
    'redacted_space': redacted_space,
}, ensure_ascii=False))
`);

  // ViewReply verification
  assert.equal(res.decoded.platform, 'bili');
  assert.equal(res.decoded.bvid, 'BV1xECTzxEiS');
  assert.equal(res.decoded.aid, '117737619784785');
  assert.equal(res.decoded.title, '中餐申遗成功！潮州菜位列其中！');
  assert.equal(res.decoded.description, '欣赏潮州菜，感受潮州菜！');
  assert.deepEqual(res.decoded.tags, ['中餐', '潮汕美食']);
  assert.equal(res.decoded.pub_location, '浙江');
  assert.equal(res.decoded.published_at, '2026-12-06T09:20:00Z');
  assert.equal(res.decoded.duration_seconds, 287);
  assert.equal(res.decoded.cover_url, 'https://i1.hdslb.com/bfs/archive/912c92bb.jpg');
  assert.deepEqual(res.decoded.author, {
    user_id: '273831140',
    nickname: '渣叔爱酒',
    avatar_url: 'https://i2.hdslb.com/bfs/face/avatar.jpg',
  });
  assert.deepEqual(res.decoded.metrics, {
    plays: 232874,
    likes: 7736,
    coins: 1278,
    collects: 1216,
    comments: 215,
    shares: 254,
    danmaku: 260,
  });
  assert.equal(res.decoded.plays, 232874);
  assert.equal(res.decoded.danmaku, 260);
  assert.equal(res.decoded.raw.ugc_intro_path, 'tab.1.2.2.3');

  // Recursive fallback & proto3 zeros
  assert.equal(res.view_shifted_pub, '2026-12-06T09:20:00Z');
  assert.deepEqual(res.view_shifted_tags, ['中餐', '潮汕美食']);
  assert.equal(res.view_shifted_path, 'tab.1.4.6.9');
  assert.deepEqual(res.view_zeros, {
    plays: 12,
    likes: 0,
    coins: 0,
    collects: 0,
    comments: 0,
    shares: 0,
    danmaku: 0,
  });

  // Subtitle selection, https upgrade, zero auth_key persistence, graceful fallback
  assert.equal(res.tracks_ai_count, 2);
  assert.equal(res.tracks_direct_count, 2);
  assert.equal(res.fetched_urls.length, 2);
  assert.ok(res.fetched_urls[0].url.startsWith('https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/zh?'));
  assert.ok(res.fetched_urls[1].url.startsWith('https://i0.hdslb.com/bfs/subtitle/human.json?'));
  assert.deepEqual(res.subs_ai, [
    {
      language: 'ai-zh',
      label: '中文',
      auto: true,
      segments: [
        { start: 0.5, end: 2.1, text: '哈喽大家好' },
        { start: 2.2, end: 4.8, text: '中餐申遗成功' },
      ],
      text: '哈喽大家好\n中餐申遗成功',
    },
  ]);
  assert.equal(res.subs_human[0].language, 'zh-CN');
  assert.equal(res.subs_human[0].auto, false);
  assert.deepEqual(res.subs_fail, []);
  assert.deepEqual(res.subs_evil, []);
  assert.equal(res.evil_url_ok, null);
  assert.equal(JSON.stringify(res.subs_ai).includes('auth_key'), false);
  assert.equal(JSON.stringify(res.stripped_tracks).includes('auth_key'), false);
  assert.equal(JSON.stringify(res.stripped_tracks).includes('subtitle_url'), false);

  // Redaction preserves card.sign bio while redacting secret keys & nested query params
  assert.equal(res.redacted_space.sign, '[REDACTED]');
  assert.equal(res.redacted_space.data.card.sign, '专注潮汕美食与美酒，商务合作私信');
  assert.equal(res.redacted_space.data.card.access_key, '[REDACTED]');
  assert.equal(res.redacted_space.data.archive.item[0].uri.includes('8ff9d6'), false);
  assert.equal(res.redacted_space.data.archive.item[0].uri.includes('SECRET99'), false);
});

// ---------------------------------------------------------------------------
// 3. Python BiliCaptureRunner: grace window for optional subtitles + Space fallback
// ---------------------------------------------------------------------------

test('observer_host.py BiliCaptureRunner handles optional subtitles grace window, failure no-op, and space fallback', () => {
  const res = runPy(`
import base64, json, sys, threading, time
sys.path.insert(0, 'adapters/bili-phone')
from observer_host import PersistentScript, BiliCaptureRunner, VIEW_REPLY_CLS, SUBTITLE_REPLY_CLS

def enc_varint(n):
    out = bytearray()
    while True:
        b = n & 0x7f
        n >>= 7
        if n: out.append(b | 0x80)
        else: out.append(b); break
    return bytes(out)

def f_int(num, val): return enc_varint((num << 3) | 0) + enc_varint(val)
def f_bytes(num, data):
    if isinstance(data, str): data = data.encode('utf-8')
    return enc_varint((num << 3) | 2) + enc_varint(len(data)) + data

class FakeScript:
    def __init__(self):
        self.exports_sync = self
        self.resets = 0
        self.cb = None
    def on(self, sig, cb): self.cb = cb
    def reset(self): self.resets += 1; return {'at': 1}
    def send_ev(self, payload):
        self.cb({'type': 'send', 'payload': payload}, None)

contract = json.load(open('contracts/bili-app.json'))
raw_script = FakeScript()
persistent = PersistentScript(raw_script, 'src')
raw_script.on('message', persistent.dispatch)

arc = f_int(1, 117737619784785) + f_int(3, 287) + f_bytes(4, f_bytes(1, f_int(1, 5000)) + f_int(7, 120)) + f_bytes(5, 'BV1xECTzxEiS') + f_bytes(10, '测试标题')
view_b64 = base64.b64encode(f_bytes(2, arc)).decode('ascii')
sub_item = f_int(1, 1) + f_bytes(2, '1') + f_bytes(3, 'ai-zh') + f_bytes(4, '中文') + f_bytes(5, 'http://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/x?auth_key=TOP_SECRET_AUTH') + f_int(7, 1)
sub_b64 = base64.b64encode(f_bytes(1, f_bytes(3, sub_item))).decode('ascii')

# Case A: SubtitleViewReply arrives 80ms after ViewReply -> downloaded cleanly, zero auth_key persisted
def fetcher(url, timeout, max_bytes):
    return json.dumps({'body': [{'from': 0.0, 'to': 1.5, 'content': '字幕第一句'}]}).encode('utf-8')

runner = BiliCaptureRunner(persistent, contract, subtitle_fetcher=fetcher)
def trig_with_sub():
    raw_script.send_ev({'event': 'proto_captured', 'at': 100, 'cls': VIEW_REPLY_CLS, 'b64': view_b64})
    def delayed_sub():
        time.sleep(0.08)
        raw_script.send_ev({'event': 'proto_captured', 'at': 180, 'cls': SUBTITLE_REPLY_CLS, 'b64': sub_b64})
    threading.Thread(target=delayed_sub, daemon=True).start()

res_with_sub = runner.run('video_detail', {'bvid': 'BV1xECTzxEiS', 'subtitle_grace_seconds': 0.5}, trig_with_sub, timeout=5)

# Case B: No SubtitleViewReply fires -> returns subtitles=[] cleanly after brief grace window
res_no_sub = runner.run(
    'video_detail',
    {'bvid': 'BV1xECTzxEiS', 'subtitle_grace_seconds': 0.05},
    lambda: raw_script.send_ev({'event': 'proto_captured', 'at': 200, 'cls': VIEW_REPLY_CLS, 'b64': view_b64}),
    timeout=5,
)

# Case C: space_profile preserves card.sign bio while redacting access_key
space_body = {
    'code': 0,
    'data': {
        'card': {'mid': '273831140', 'name': '渣叔爱酒', 'sign': '我的简介不会被脱敏', 'fans': 1143292, 'access_key': 'LEAK'},
        'archive': {'count': 462, 'item': [{'bvid': 'BV1e4S4zVESf', 'title': '福建美食', 'play': 96228, 'danmaku': 219, 'ctime': 1798104000, 'duration': 479}]}
    }
}
res_space = runner.run(
    'space_profile',
    {'mid': '273831140'},
    lambda: raw_script.send_ev({
        'event': 'response_json', 'at': 300, 'status': 200,
        'request': {'method': 'GET', 'host': 'app.bilibili.com', 'path': '/x/v2/space', 'query': [{'name': 'vmid', 'value': '273831140'}, {'name': 'sign', 'value': '[REDACTED]'}]},
        'body': space_body,
    }),
    timeout=5,
)

# Case D: space_archive falls back cleanly to /x/v2/space when cursor does not fire
res_arch_fallback = runner.run(
    'space_archive',
    {'mid': '273831140', 'allow_space_fallback': True, 'space_fallback_grace_seconds': 0.05},
    lambda: raw_script.send_ev({
        'event': 'response_json', 'at': 400, 'status': 200,
        'request': {'method': 'GET', 'host': 'app.bilibili.com', 'path': '/x/v2/space', 'query': [{'name': 'vmid', 'value': '273831140'}]},
        'body': space_body,
    }),
    timeout=5,
)

print(json.dumps({
    'resets': raw_script.resets,
    'with_sub': res_with_sub['data'],
    'no_sub': res_no_sub['data'],
    'space_bio': res_space['body']['data']['card']['sign'],
    'space_access_key': res_space['body']['data']['card']['access_key'],
    'fallback_endpoint': res_arch_fallback['endpoint'],
}, ensure_ascii=False))
`);

  assert.equal(res.resets, 4);
  assert.equal(res.with_sub.subtitles.length, 1);
  assert.equal(res.with_sub.subtitles[0].text, '字幕第一句');
  assert.equal(JSON.stringify(res.with_sub).includes('TOP_SECRET_AUTH'), false);
  assert.equal(JSON.stringify(res.with_sub).includes('auth_key'), false);
  assert.deepEqual(res.no_sub.subtitles, []);
  assert.equal(res.space_bio, '我的简介不会被脱敏');
  assert.equal(res.space_access_key, '[REDACTED]');
  assert.equal(res.fallback_endpoint, '/x/v2/space');
});

// ---------------------------------------------------------------------------
// 4. BiliObserverHost JS wrapper sequential reuse
// ---------------------------------------------------------------------------

test('BiliObserverHost reuses one persistent observer_host.py across sequential video_detail and space captures', async () => {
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
      write(data, _enc, cb) {
        for (const line of String(data).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.operation) {
            pending = msg;
            out({ event: 'perform_action' });
          } else if (msg.action === 'done') {
            if (pending.operation === 'video_detail') {
              out({ event: 'result', result: { operation: 'video_detail', data: { bvid: 'BV1xECTzxEiS' } } });
            } else {
              out({ event: 'result', result: { operation: pending.operation, status: 200, body: { code: 0, data: {} } } });
            }
          }
        }
        cb();
      },
    });
    spawned.push(child);
    out({ event: 'host_ready', pid: 30529 });
    return child;
  };

  const host = new BiliObserverHost({ python: PYTHON, contractPath: DEFAULT_CONTRACT_PATH, spawnProcess, startTimeoutMs: 1000 });
  const r1 = await host.capture({
    endpoint: '127.0.0.1:42123',
    pid: 30529,
    operation: 'video_detail',
    values: { bvid: 'BV1xECTzxEiS' },
    guard: () => {},
    trigger: async () => {},
  });
  const r2 = await host.capture({
    endpoint: '127.0.0.1:42123',
    pid: 30529,
    operation: 'space_profile',
    values: { mid: '273831140' },
    guard: () => {},
    trigger: async () => {},
  });
  assert.equal(r1.data.bvid, 'BV1xECTzxEiS');
  assert.equal(r2.status, 200);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.some((a) => a.endsWith('observer_host.py')));
  await host.close();
  assert.equal(spawned[0].killed, true);
});

// ---------------------------------------------------------------------------
// 5. BiliPhoneAdapter: post.detail, post.metrics, profile.get, profile.posts + result_evidence
// ---------------------------------------------------------------------------

function makeAdapterHarness({ captureImpl, uiXml = null } = {}) {
  const adbCommands = [];
  const runtimeCloses = [];
  const evidenceCaptured = [];

  const fakeStore = {
    devices: () => [{ id: 'android:7e9c701e', kind: 'android', serial: '7e9c701e', health: 'ready', clipboard_port: 19999 }],
    assertLease: () => {},
    event: () => {},
    quarantine: () => {
      throw new Error('unexpected quarantine');
    },
    capture: (buf, meta) => {
      const id = `ev-${evidenceCaptured.length + 1}`;
      evidenceCaptured.push({ id, meta, raw: buf.toString('utf8') });
      return { id, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
    },
  };

  const fakeGateway = {
    drain: async () => {},
    execute: async (_lease, { args }) => {
      adbCommands.push(args);
      const joined = args.join(' ');
      if (joined.includes('wm') && joined.includes('size')) return { stdout: 'Physical size: 1080x2340\n', stderr: '' };
      if (joined.includes('uiautomator')) return { stdout: 'UI hierchary dumped to: /sdcard/handygadgets-ui.xml\n', stderr: '' };
      if (joined.includes('cat') && joined.includes('handygadgets-ui.xml')) return { stdout: uiXml || '<hierarchy/>', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    executeTrusted: async (_lease, { args }) => {
      adbCommands.push(['TRUSTED', ...args]);
      return { stdout: '', stderr: '' };
    },
  };

  const runtimeFactory = () => ({
    ensure: async () => ({ pid: 30529, endpoint: '127.0.0.1:42123', app: { version: '9.25.0' } }),
    restartApp: async () => ({ pid: 30530, endpoint: '127.0.0.1:42123', app: { version: '9.25.0' } }),
    close: async (opts) => {
      runtimeCloses.push(opts || {});
    },
  });

  const adapter = new BiliPhoneAdapter({
    store: fakeStore,
    gateway: fakeGateway,
    deviceId: 'android:7e9c701e',
    python: PYTHON,
    binary: __filename,
    sha256: '0'.repeat(64),
    runtimeFactory,
    capture: async (opts) => {
      const readyState = { ready: false };
      const res = await captureImpl(opts, () => {
        readyState.ready = true;
      });
      await opts.trigger({
        responseReady: () => readyState.ready,
        guard: opts.guard,
      });
      return res;
    },
    now: () => Date.parse('2026-12-25T13:20:00Z'),
    random: () => 0.5,
  });

  function makeCtx(operation, target, params = {}, limits = {}) {
    const committed = [];
    const claim = {
      request_id: 'req-1',
      device_id: 'android:7e9c701e',
      lease: { device_id: 'android:7e9c701e', generation: 1, token: 'tok' },
      payload: { platform: 'bili', operation, params, limits, cache: { mode: 'refresh' } },
      target,
    };
    const ctx = {
      claim,
      resume: { binding: 'b1', seen_ids: [], cursor: null },
      signal: new AbortController().signal,
      guard: () => {},
      input: (fn) => fn(),
      commit: ({ items, checkpoint }) => {
        for (const item of items) {
          const persisted = persistResult(fakeStore, claim, item.value);
          committed.push({ key: item.key, value: persisted, rawValue: item.value, checkpoint });
        }
      },
      waitForDecision: async () => ({ action: 'continue' }),
    };
    return { ctx, committed };
  }

  return { adapter, adbCommands, runtimeCloses, evidenceCaptured, makeCtx };
}

test('BiliPhoneAdapter post.detail & post.metrics emit flat bili.py-compatible shape with optional subtitles and zero auth_key', async () => {
  for (const op of ['post.detail', 'post.metrics']) {
    const h = makeAdapterHarness({
      captureImpl: async (opts, markReady) => {
        assert.equal(opts.operation, 'video_detail');
        assert.equal(opts.values.bvid, 'BV1xECTzxEiS');
        markReady();
        return {
          operation: 'video_detail',
          data: {
            platform: 'bili',
            platform_post_id: 'BV1xECTzxEiS',
            bvid: 'BV1xECTzxEiS',
            aid: '117737619784785',
            title: '中餐申遗成功！潮州菜位列其中！',
            description: '欣赏潮州菜，感受潮州菜！',
            dynamic: null,
            tname: '美食侦探',
            tname_v2: null,
            tags: ['中餐', '潮汕美食'],
            pub_location: '浙江',
            cover_url: 'http://i1.hdslb.com/bfs/archive/912c92bb.jpg',
            published_at: '2026-12-06T09:20:00Z',
            duration_seconds: 287,
            author: { user_id: '273831140', nickname: '渣叔爱酒', avatar_url: 'https://i2.hdslb.com/bfs/face/a.jpg' },
            metrics: { plays: 232874, likes: 7736, coins: 1278, collects: 1216, comments: 215, shares: 254, danmaku: 260 },
            plays: 232874,
            likes: 7736,
            coins: 1278,
            collects: 1216,
            comments: 215,
            shares: 254,
            danmaku: 260,
            subtitles: [
              {
                language: 'ai-zh',
                label: '中文',
                auto: true,
                segments: [{ start: 0.4, end: 2.0, text: '哈喽大家好，我是小渣' }],
                text: '哈喽大家好，我是小渣',
                subtitle_url: 'https://aisubtitle.hdslb.com/x?auth_key=MUST_BE_STRIPPED',
              },
            ],
            url: 'https://www.bilibili.com/video/BV1xECTzxEiS',
            raw: { endpoint: '/bilibili.app.viewunite.v1.View/View', type_id: 212, subtitle_url: 'https://aisubtitle.hdslb.com/x?auth_key=MUST_BE_STRIPPED' },
          },
        };
      },
    });

    const { ctx, committed } = h.makeCtx(op, { post_id: 'BV1xECTzxEiS' });
    await h.adapter.execute(ctx);

    assert.equal(committed.length, 1);
    assert.equal(committed[0].key, 'video:BV1xECTzxEiS');
    const val = committed[0].value;
    assert.equal(val.phase, 'result');
    assert.equal(val.transport, 'android_passive');
    // result_evidence.js externalizes raw -> raw_ref while keeping ALL flat fields + subtitles intact
    assert.equal(val.data.raw, undefined);
    assert.ok(val.data.raw_ref?.id);
    assert.equal(val.data.platform, 'bili');
    assert.equal(val.data.platform_post_id, 'BV1xECTzxEiS');
    assert.equal(val.data.bvid, 'BV1xECTzxEiS');
    assert.equal(val.data.aid, '117737619784785');
    assert.equal(val.data.title, '中餐申遗成功！潮州菜位列其中！');
    assert.equal(val.data.description, '欣赏潮州菜，感受潮州菜！');
    assert.deepEqual(val.data.tags, ['中餐', '潮汕美食']);
    assert.equal(val.data.cover_url, 'https://i1.hdslb.com/bfs/archive/912c92bb.jpg');
    assert.equal(val.data.plays, 232874);
    assert.equal(val.data.likes, 7736);
    assert.equal(val.data.coins, 1278);
    assert.equal(val.data.collects, 1216);
    assert.equal(val.data.comments, 215);
    assert.equal(val.data.shares, 254);
    assert.equal(val.data.danmaku, 260);
    assert.equal(val.data.subtitles.length, 1);
    assert.equal(val.data.subtitles[0].text, '哈喽大家好，我是小渣');
    // Zero auth_key leakage in committed result OR externalized raw evidence
    assert.equal(JSON.stringify(val).includes('auth_key'), false);
    assert.equal(JSON.stringify(val).includes('MUST_BE_STRIPPED'), false);
    assert.equal(h.evidenceCaptured[0].raw.includes('auth_key'), false);
    assert.equal(h.evidenceCaptured[0].raw.includes('MUST_BE_STRIPPED'), false);
    assert.ok(h.adbCommands.some((args) => args.join(' ').includes('bilibili://video/BV1xECTzxEiS')));
  }
});

test('BiliPhoneAdapter profile.get preserves unredacted card.sign bio, official verify, and IP location', async () => {
  const h = makeAdapterHarness({
    captureImpl: async (opts, markReady) => {
      assert.equal(opts.operation, 'space_profile');
      assert.equal(opts.values.mid, '273831140');
      markReady();
      return {
        operation: 'space_profile',
        status: 200,
        body: {
          code: 0,
          data: {
            card: {
              mid: '273831140',
              name: '渣叔爱酒',
              sign: '吃遍大江南北，专注分享地道美食！',
              face: 'http://i2.hdslb.com/bfs/face/5175.jpg',
              fans: 1143292,
              attention: 168,
              likes: { like_num: 15800804 },
              official_verify: { role: 1, title: 'bilibili 知名美食UP主' },
              space_tag: [
                { type: 'location', title: 'IP属地：浙江' },
                { type: 'real_name', title: '已实名' },
              ],
            },
            archive: { count: 462, item: [] },
          },
        },
      };
    },
  });

  const { ctx, committed } = h.makeCtx('profile.get', { user_id: '273831140' });
  await h.adapter.execute(ctx);

  assert.equal(committed.length, 1);
  assert.equal(committed[0].key, 'profile:273831140');
  const d = committed[0].value.data;
  assert.equal(d.platform, 'bili');
  assert.equal(d.user_id, '273831140');
  assert.equal(d.nickname, '渣叔爱酒');
  assert.equal(d.bio, '吃遍大江南北，专注分享地道美食！');
  assert.equal(d.avatar_url, 'https://i2.hdslb.com/bfs/face/5175.jpg');
  assert.equal(d.followers, 1143292);
  assert.equal(d.following, 168);
  assert.equal(d.post_count, 462);
  assert.equal(d.likes_total, 15800804);
  assert.equal(d.official_role, 1);
  assert.equal(d.official_title, 'bilibili 知名美食UP主');
  assert.equal(d.ip_location, 'IP属地：浙江');
  assert.equal(d.url, 'https://space.bilibili.com/273831140');
  assert.ok(d.raw_ref?.id);
  assert.ok(h.adbCommands.some((args) => args.join(' ').includes('bilibili://space/273831140')));
});

test('BiliPhoneAdapter profile.posts paginates across /x/v2/space/archive/cursor pages and stops at max_items', async () => {
  let callCount = 0;
  const h = makeAdapterHarness({
    captureImpl: async (opts, markReady) => {
      callCount++;
      assert.equal(opts.operation, 'space_archive');
      assert.equal(opts.values.mid, '273831140');
      markReady();
      if (callCount === 1) {
        return {
          operation: 'space_archive',
          endpoint: '/x/v2/space/archive/cursor',
          status: 200,
          body: {
            code: 0,
            data: {
              count: 3,
              has_next: true,
              next_cursor: 117800000,
              item: [
                { bvid: 'BV1page100001', param: '117840044691326', title: '视频一', tname: '美食侦探', cover: 'http://i0.hdslb.com/1.jpg', duration: 479, play: 96228, danmaku: 219, ctime: 1798104000, author: '渣叔爱酒' },
                { bvid: 'BV1page100002', param: '117823972051293', title: '视频二', tname: '美食侦探', cover: 'http://i0.hdslb.com/2.jpg', duration: 405, play: 185956, danmaku: 418, ctime: 1797851464, author: '渣叔爱酒' },
              ],
            },
          },
        };
      }
      return {
        operation: 'space_archive',
        endpoint: '/x/v2/space/archive/cursor',
        status: 200,
        body: {
          code: 0,
          data: {
            count: 3,
            has_next: false,
            item: [
              { bvid: 'BV1page200003', param: '117800000000003', title: '视频三', tname: '美食侦探', cover: 'http://i0.hdslb.com/3.jpg', duration: 150, play: 50000, danmaku: 100, ctime: 1797500000, author: '渣叔爱酒' },
            ],
          },
        },
      };
    },
  });

  const { ctx, committed } = h.makeCtx('profile.posts', { user_id: '273831140' }, { max_items: 3 }, { max_pages: 5 });
  await h.adapter.execute(ctx);

  assert.equal(callCount, 2);
  assert.equal(committed.length, 2);
  assert.equal(committed[0].key, 'page:1');
  assert.equal(committed[0].value.phase, 'page');
  assert.equal(committed[0].value.data.items.length, 2);
  assert.equal(committed[0].value.data.total_count, 3);
  assert.equal(committed[0].value.data.end_observed, false);
  assert.equal(committed[0].value.data.items[0].cover_url, 'https://i0.hdslb.com/1.jpg');
  assert.equal(committed[0].value.data.items[0].duration_seconds, 479);

  assert.equal(committed[1].key, 'page:2');
  assert.equal(committed[1].value.data.items.length, 1);
  assert.equal(committed[1].value.data.items[0].bvid, 'BV1page200003');
  assert.equal(committed[1].value.data.end_observed, true);
  // Page 2 is triggered via bounded vertical swipe (never bare ADB)
  assert.ok(h.adbCommands.some((args) => args.join(' ').includes('bilibili://space/273831140')));
});

test('dismissBiliOverlays dismisses youth mode without tripping on guest login buttons, and stops on verification', async () => {
  const tapped = [];
  const youthXml =
    '<hierarchy>' +
    '<node text="青少年模式" bounds="[100,400][980,600]"/>' +
    '<node text="登录后可发弹幕" bounds="[100,100][400,200]"/>' +
    '<node text="我知道了" bounds="[300,1200][780,1320]"/>' +
    '</hierarchy>';
  let round = 0;
  const adb = {
    shell: async (...args) => {
      if (args[0] === 'uiautomator') return 'UI hierchary dumped to: /sdcard/handygadgets-ui.xml';
      if (args[0] === 'cat') return round++ === 0 ? youthXml : '<hierarchy><node text="登录后查看更多" bounds="[0,0][200,100]"/></hierarchy>';
      return '';
    },
    tap: async (node) => tapped.push(node.text),
    wait: async () => {},
  };

  const dismissed = await dismissBiliOverlays(adb, { maxRounds: 3 });
  assert.deepEqual(dismissed, ['我知道了']);
  assert.deepEqual(tapped, ['我知道了']);

  // Captcha/verification MUST throw VERIFICATION_REQUIRED (scope='platform')
  const captchaAdb = {
    shell: async (...args) => {
      if (args[0] === 'uiautomator') return 'UI hierchary dumped';
      return '<hierarchy><node text="请完成安全验证" bounds="[0,0][500,500]"/></hierarchy>';
    },
  };
  await assert.rejects(readBiliUi(captchaAdb), (err) => err.code === 'VERIFICATION_REQUIRED' && err.scope === 'platform');
});

test('ID helpers parse BVids, av ids, space URLs, and deep links cleanly', () => {
  assert.deepEqual(parseBiliVideoId('BV1xECTzxEiS'), { bvid: 'BV1xECTzxEiS', aid: null });
  assert.deepEqual(parseBiliVideoId('av117737619784785'), { bvid: null, aid: '117737619784785' });
  assert.deepEqual(parseBiliVideoId(null, 'https://www.bilibili.com/video/BV1xECTzxEiS?p=1'), { bvid: 'BV1xECTzxEiS', aid: null });
  assert.equal(parseBiliMid('273831140'), '273831140');
  assert.equal(parseBiliMid(null, 'https://space.bilibili.com/273831140'), '273831140');
  assert.equal(parseBiliMid(null, 'bilibili://space/273831140'), '273831140');
  assert.deepEqual([...BILI_PHONE_OPS], ['post.detail', 'post.metrics', 'profile.get', 'profile.posts']);
});

test('observe-bili-app.js Frida script preserves data.card.sign, redacts query sign/access_key, avoids empty-body poisoning, and hooks ViewReply/SubtitleViewReply', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'adapters/bili-phone/observe-bili-app.js'), 'utf8');
  const sent = [];

  const protoOverload = {
    argumentTypes: [{ className: 'com.google.protobuf.GeneratedMessageLite' }, { className: 'com.google.protobuf.CodedInputStream' }],
    apply(_thisArg, args) {
      return args[0];
    },
  };
  const okBuildOverload = {
    call(builder) {
      return builder._res;
    },
  };

  const javaClasses = {
    'android.net.Uri': { decode: (s) => decodeURIComponent(s) },
    'android.util.Base64': { encodeToString: (buf) => Buffer.from(buf).toString('base64') },
    'android.app.ActivityThread': { currentApplication: () => ({ getPackageName: () => 'tv.danmaku.bili' }) },
    'com.google.protobuf.AbstractMessageLite': {
      class: {
        getDeclaredMethods: () => [
          {
            getName: () => 'toByteArray',
            getParameterTypes: () => [],
            getReturnType: () => ({ getName: () => '[B' }),
          },
        ],
      },
    },
    'com.google.protobuf.GeneratedMessageLite': {
      parsePartialFrom: { overloads: [protoOverload] },
    },
    'okhttp3.Response$Builder': {
      build: { overload: () => okBuildOverload },
    },
  };

  const sandbox = {
    rpc: { exports: {} },
    send: (obj) => sent.push(obj),
    Java: {
      perform: (fn) => fn(),
      use: (name) => javaClasses[name],
      cast: (obj) => obj,
    },
    Date,
    Set,
    Array,
    Object,
    String,
    Number,
    JSON,
    RegExp,
  };
  vm.runInNewContext(source, sandbox);

  const ready = sent.find((m) => m.event === 'observer_ready');
  assert.equal(ready.package, 'tv.danmaku.bili');
  assert.equal(ready.proto_hooked, true);
  assert.equal(ready.okhttp_hooked, true);

  // Test Hook 1: ViewReply & SubtitleViewReply captured, unrelated proto ignored
  const makeProto = (cls, bytes) => ({ getClass: () => ({ getName: () => cls }), toByteArray: () => bytes });
  protoOverload.implementation(makeProto('com.bapis.bilibili.app.viewunite.v1.ViewReply', Buffer.from([0x08, 0x01])));
  protoOverload.implementation(makeProto('com.bapis.bilibili.subtitle.SubtitleViewReply', Buffer.from([0x0a, 0x00])));
  protoOverload.implementation(makeProto('com.bapis.bilibili.app.playeronline.v1.PlayerOnlineReply', Buffer.from([0x08, 0x02])));

  const protos = sent.filter((m) => m.event === 'proto_captured');
  assert.equal(protos.length, 2);
  assert.deepEqual(
    protos.map((p) => p.cls),
    ['com.bapis.bilibili.app.viewunite.v1.ViewReply', 'com.bapis.bilibili.subtitle.SubtitleViewReply'],
  );

  // Test Hook 2: Empty intermediate body does NOT poison seenHttp; real /x/v2/space preserves card.sign & redacts query sign/access_key
  const mkRes = (bodyText) => ({
    code: () => 200,
    header: () => null,
    body: () => ({}),
    receivedResponseAtMillis: () => 1700000000000,
    peekBody: () => ({ string: () => bodyText, contentLength: () => Buffer.byteLength(bodyText) }),
    request: () => ({
      method: () => 'GET',
      headers: () => ({ names: () => ({ toArray: () => ['User-Agent', 'Cookie', 'Authorization'] }) }),
      url: () => ({
        host: () => 'app.bilibili.com',
        encodedPath: () => '/x/v2/space',
        querySize: () => 3,
        queryParameterName: (i) => ['vmid', 'sign', 'access_key'][i],
        queryParameterValue: (i) => ['273831140', 'QUERY_SIGN_SECRET', 'ACCESS_KEY_SECRET'][i],
      }),
    }),
  });

  // First builder call has empty body; second has full JSON — second MUST still be captured!
  okBuildOverload.implementation.call({ _res: mkRes('') });
  okBuildOverload.implementation.call({
    _res: mkRes(
      JSON.stringify({
        code: 0,
        data: {
          card: {
            mid: '273831140',
            name: '渣叔爱酒',
            sign: '热爱潮州菜的真实UP简介',
            access_key: 'BODY_KEY_SECRET',
          },
          archive: {
            count: 462,
            item: [{ bvid: 'BV1e4S4zVESf', uri: 'bilibili://video/1?sign=URI_SIGN_SECRET&auth_key=URI_AUTH_SECRET' }],
          },
        },
      }),
    ),
  });

  const httpEvs = sent.filter((m) => m.event === 'response_json');
  assert.equal(httpEvs.length, 1);
  assert.equal(httpEvs[0].body.data.card.sign, '热爱潮州菜的真实UP简介');
  assert.equal(httpEvs[0].body.data.card.access_key, '[REDACTED]');
  assert.deepEqual(JSON.parse(JSON.stringify(httpEvs[0].request.query)), [
    { name: 'vmid', value: '273831140' },
    { name: 'sign', value: '[REDACTED]' },
    { name: 'access_key', value: '[REDACTED]' },
  ]);
  assert.equal(JSON.stringify(httpEvs[0]).includes('QUERY_SIGN_SECRET'), false);
  assert.equal(JSON.stringify(httpEvs[0]).includes('ACCESS_KEY_SECRET'), false);
  assert.equal(JSON.stringify(httpEvs[0]).includes('BODY_KEY_SECRET'), false);
  assert.equal(JSON.stringify(httpEvs[0]).includes('URI_SIGN_SECRET'), false);
  assert.equal(JSON.stringify(httpEvs[0]).includes('URI_AUTH_SECRET'), false);

  // reset() clears seenHttp & counters for subsequent captures
  const resetInfo = sandbox.rpc.exports.reset();
  assert.equal(resetInfo.proto_hooked, true);
  assert.equal(resetInfo.okhttp_hooked, true);
});

