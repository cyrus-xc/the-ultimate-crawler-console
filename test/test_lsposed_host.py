import json
import socket
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ADAPTER_DIR = ROOT / 'adapters/xhs-phone'
CONTRACT_PATH = ROOT / 'contracts/xhs-app-9.51.0.json'
sys.path.insert(0, str(ADAPTER_DIR))

import lsposed_host  # noqa: E402
from capture_cli import AttachError, run_capture  # noqa: E402
from ui_capture import UiResponseCapture  # noqa: E402
from note_links import valid_note_url  # noqa: E402

NOTE_ID = 'a' * 24
SHARE_URL = f'https://www.xiaohongshu.com/discovery/item/{NOTE_ID}?xsec_token=tok123'
CDN_URL = 'https://sns-webpic-qc.xhscdn.com/2026/sample.jpg'


class MockLsposedServer:
    """Real loopback TCP mock speaking the LSPosed JSON-RPC + event protocol."""

    def __init__(self, *, package='com.xingin.xhs', pid=4242, cronet=True, drop_first_n=0, bind_port=0):
        self.package = package
        self.pid = pid
        self.cronet = cronet
        self.drop_first_n = drop_first_n
        self.rpc_log = []
        self.paths = {
            '/api/sns/v10/note', '/api/sns/v1/note/imagefeed',
            '/api/sns/v4/note/videofeed', '/api/sns/v5/note/comment/list',
            '/api/sns/v3/note/comment/sub_comments',
        }
        self.shares = {}
        self.media = {}
        self.private_media_enabled = False
        self.share_target = None
        self._io_lock = threading.Lock()
        self._client = None
        self._stop = False
        self._accepts = 0
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(('127.0.0.1', bind_port))
        self.sock.listen(5)
        self.sock.settimeout(0.2)
        self.port = self.sock.getsockname()[1]
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _send(self, conn, obj):
        data = (json.dumps(obj, ensure_ascii=False) + '\n').encode('utf-8')
        with self._io_lock:
            conn.sendall(data)

    def push_event(self, payload):
        conn = self._client
        if conn is None:
            raise RuntimeError('no connected client')
        self._send(conn, payload)

    def drop_client(self):
        conn = self._client
        if conn is not None:
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                conn.close()
            except OSError:
                pass

    def _serve(self):
        while not self._stop:
            try:
                conn, _ = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self._accepts += 1
            if self._accepts <= self.drop_first_n:
                conn.close()
                continue
            self._client = conn
            self._handle(conn)

    def _handle(self, conn):
        try:
            self._send(conn, {
                'event': 'observer_ready', 'at': int(time.time() * 1000),
                'package': self.package, 'pid': self.pid, 'paths': sorted(self.paths),
            })
            if self.cronet:
                self._send(conn, {'event': 'cronet_observer_ready', 'at': int(time.time() * 1000)})
            with conn.makefile('rb') as stream:
                for raw in stream:
                    line = raw.decode('utf-8').strip()
                    if not line:
                        continue
                    req = json.loads(line)
                    req_id = req.get('id', 0)
                    method = req.get('rpc')
                    args = req.get('args') or []
                    self.rpc_log.append((method, args))
                    try:
                        res = self._dispatch(method, args)
                        self._send(conn, {'reply': req_id, 'ok': True, 'result': res})
                    except Exception as exc:
                        self._send(conn, {'reply': req_id, 'ok': False, 'error': str(exc)})
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def _dispatch(self, method, args):
        now = int(time.time() * 1000)
        if method == 'ping':
            return {'package': self.package, 'pid': self.pid, 'cronet': self.cronet, 'paths': sorted(self.paths), 'at': now}
        if method == 'reset':
            self.shares.clear()
            self.media.clear()
            self.private_media_enabled = False
            self.share_target = None
            return {'at': now, 'cronet': self.cronet, 'paths': sorted(self.paths)}
        if method == 'observerclock':
            return now
        if method == 'allowpath':
            path = args[0]
            self.paths.add(path)
            return sorted(self.paths)
        if method == 'allowmedia':
            self.private_media_enabled = True
            self.media.clear()
            return True
        if method == 'takemedia':
            return self.media.pop(str(args[0]), [])
        if method == 'allowshare':
            self.share_target = (args[0], args[1])
            self.shares.clear()
            return True
        if method == 'takeshare':
            link = self.shares.get(str(args[0]))
            self.shares.clear()
            self.share_target = None
            return link
        raise RuntimeError('UNKNOWN_RPC_METHOD')

    def close(self):
        self._stop = True
        self.drop_client()
        try:
            self.sock.close()
        except OSError:
            pass


def make_detail_events(at_ms):
    req = {
        'method': 'GET',
        'host': 'edith.xiaohongshu.com',
        'path': '/api/sns/v1/note/imagefeed',
        'query': [{'name': 'note_id', 'value': NOTE_ID}],
        'header_names': ['x-t'],
    }
    cronet_ev = {
        'event': 'cronet_response_started',
        'at': at_ms,
        'request': {'host': 'edith.xiaohongshu.com', 'path': '/api/sns/v1/note/imagefeed', 'query': [{'name': 'note_id', 'value': NOTE_ID}]},
        'status': 200,
        'was_cached': False,
        'protocol': 'h2',
        'received_byte_count': 512,
    }
    resp_ev = {
        'event': 'response_json',
        'at': at_ms,
        'request': req,
        'status': 200,
        'observation_id': '1',
        'received_at_ms': str(at_ms),
        'body': {
            'code': 0,
            'success': True,
            'data': [{
                'note_list': [{
                    'id': NOTE_ID,
                    'title': 'Sample',
                    'images_list': [{'url': CDN_URL}],
                    'share_info': {'link': 'https://www.xiaohongshu.com/discovery/item/' + NOTE_ID + '?xsec_token=REDACTED'},
                }]
            }],
        },
        'transport': {'network_response_present': True, 'cache_response_present': False, 'sent_at_ms': at_ms - 5, 'received_at_ms': at_ms, 'protocol': 'h2', 'tls': None},
        'body_bytes': 400,
        'at_peek_limit': False,
    }
    return cronet_ev, resp_ev


class LsposedHostTests(unittest.TestCase):
    def setUp(self):
        self.contract = lsposed_host.load_contract(CONTRACT_PATH)

    def test_zero_frida_import(self):
        self.assertNotIn('frida', sys.modules)
        src = (ADAPTER_DIR / 'lsposed_host.py').read_text('utf-8')
        self.assertNotIn('import frida', src)
        self.assertNotIn('from frida', src)

    def test_direct_capture_share_media_cronet_and_reuse(self):
        srv = MockLsposedServer(package='com.xingin.xhs', pid=4242, cronet=True)
        self.addCleanup(srv.close)
        session = lsposed_host.start(self.contract, f'127.0.0.1:{srv.port}', 4242, ready_timeout=3.0)
        self.addCleanup(session.detach)

        op = self.contract['operations']['image_detail']
        def trigger():
            now = int(time.time() * 1000) + 2
            srv.shares['1'] = SHARE_URL
            srv.media['1'] = [{'note_id': NOTE_ID, 'path': ['images_list', 0, 'url'], 'url': CDN_URL}]
            cronet_ev, resp_ev = make_detail_events(now)
            srv.push_event(cronet_ev)
            srv.push_event(resp_ev)

        res1 = UiResponseCapture(session).read(
            'image_detail', op, {'note_id': NOTE_ID}, trigger,
            timeout=5, private_media_enabled=True, valid_note_url=valid_note_url,
        )
        self.assertEqual(res1['status'], 200)
        self.assertEqual(res1['transport_evidence']['classification'], 'fresh_cronet_network_response')
        self.assertEqual(res1['private_media'][0]['url'], CDN_URL)
        self.assertEqual(res1['response']['data'][0]['note_list'][0]['share_info']['link'], SHARE_URL)

        # Second capture reuses the same session and resets observer state.
        res2 = UiResponseCapture(session).read('image_detail', op, {'note_id': NOTE_ID}, trigger, timeout=5)
        self.assertEqual(res2['status'], 200)
        methods = [m for m, _ in srv.rpc_log]
        self.assertEqual(methods.count('reset'), 2)
        self.assertIn('allowpath', methods)
        self.assertIn('allowmedia', methods)
        self.assertIn('takemedia', methods)
        self.assertIn('allowshare', methods)
        self.assertIn('takeshare', methods)
        self.assertIn('observerclock', methods)

    def test_retry_after_adb_forward_early_eof(self):
        srv = MockLsposedServer(package='com.xingin.xhs', pid=4242, drop_first_n=2)
        self.addCleanup(srv.close)
        session = lsposed_host.start(self.contract, f'127.0.0.1:{srv.port}', 4242, ready_timeout=4.0, retry_interval=0.05)
        self.addCleanup(session.detach)
        self.assertGreaterEqual(srv._accepts, 3)

    def test_package_and_pid_mismatch_raise_app_main_process_mismatch(self):
        wrong_pkg = MockLsposedServer(package='com.other.app', pid=4242)
        self.addCleanup(wrong_pkg.close)
        with self.assertRaises(AttachError) as ctx1:
            lsposed_host.start(self.contract, f'127.0.0.1:{wrong_pkg.port}', 4242, ready_timeout=2.0)
        self.assertEqual(str(ctx1.exception), 'APP_MAIN_PROCESS_MISMATCH')

        wrong_pid = MockLsposedServer(package='com.xingin.xhs', pid=9999)
        self.addCleanup(wrong_pid.close)
        with self.assertRaises(AttachError) as ctx2:
            lsposed_host.start(self.contract, f'127.0.0.1:{wrong_pid.port}', 4242, ready_timeout=2.0)
        self.assertEqual(str(ctx2.exception), 'APP_MAIN_PROCESS_MISMATCH')

    def test_subprocess_capture_and_clean_exit(self):
        srv = MockLsposedServer(package='com.xingin.xhs', pid=4242, cronet=True)
        self.addCleanup(srv.close)
        proc = subprocess.Popen(
            [sys.executable, '-B', str(ADAPTER_DIR / 'lsposed_host.py'),
             '--contract', str(CONTRACT_PATH), '--endpoint', f'127.0.0.1:{srv.port}', '--pid', '4242'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(lambda: (proc.kill() if proc.poll() is None else None, proc.wait(timeout=2), [f.close() for f in (proc.stdin, proc.stdout, proc.stderr) if f and not f.closed]))
        ready = json.loads(proc.stdout.readline())
        self.assertEqual(ready, {'event': 'host_ready', 'pid': 4242})

        proc.stdin.write(json.dumps({'operation': 'image_detail', 'values': {'note_id': NOTE_ID}, 'timeout': 10, 'private_media': True}) + '\n')
        proc.stdin.flush()
        action_msg = json.loads(proc.stdout.readline())
        self.assertEqual(action_msg['event'], 'perform_action')

        now = int(time.time() * 1000) + 5
        srv.shares['1'] = SHARE_URL
        srv.media['1'] = [{'note_id': NOTE_ID, 'path': ['images_list', 0, 'url'], 'url': CDN_URL}]
        cronet_ev, resp_ev = make_detail_events(now)
        srv.push_event(cronet_ev)
        srv.push_event(resp_ev)

        proc.stdin.write(json.dumps({'action': 'done'}) + '\n')
        proc.stdin.flush()

        events = []
        while True:
            ev = json.loads(proc.stdout.readline())
            events.append(ev)
            if ev['event'] in ('result', 'error'):
                break
        self.assertEqual(events[-1]['event'], 'result')
        self.assertEqual(events[-1]['result']['operation'], 'image_detail')
        self.assertEqual(events[-1]['result']['transport_evidence']['classification'], 'fresh_cronet_network_response')
        proc.stdin.close()
        self.assertEqual(proc.wait(timeout=5), 0)

    def test_subprocess_detached_emits_error_and_exits_3(self):
        srv = MockLsposedServer(package='com.xingin.xhs', pid=4242)
        self.addCleanup(srv.close)
        proc = subprocess.Popen(
            [sys.executable, '-B', str(ADAPTER_DIR / 'lsposed_host.py'),
             '--contract', str(CONTRACT_PATH), '--endpoint', f'127.0.0.1:{srv.port}', '--pid', '4242'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(lambda: (proc.kill() if proc.poll() is None else None, proc.wait(timeout=2), [f.close() for f in (proc.stdin, proc.stdout, proc.stderr) if f and not f.closed]))
        self.assertEqual(json.loads(proc.stdout.readline())['event'], 'host_ready')
        srv.drop_client()
        err = json.loads(proc.stdout.readline())
        self.assertEqual(err['event'], 'error')
        self.assertEqual(err['code'], 'OBSERVER_DETACHED')
        self.assertEqual(proc.wait(timeout=5), 3)



    def test_missing_pid_fails_closed_as_app_main_process_mismatch(self):
        no_pid = MockLsposedServer(package='com.xingin.xhs', pid=None)
        self.addCleanup(no_pid.close)
        with self.assertRaises(AttachError) as ctx:
            lsposed_host.start(self.contract, f'127.0.0.1:{no_pid.port}', 4242, ready_timeout=2.0)
        self.assertEqual(str(ctx.exception), 'APP_MAIN_PROCESS_MISMATCH')
        self.assertEqual(ctx.exception.diagnostics.get('exception_type'), 'PidMismatch')

    def test_subprocess_overlong_line_disconnects_as_observer_detached(self):
        srv = MockLsposedServer(package='com.xingin.xhs', pid=4242)
        self.addCleanup(srv.close)
        proc = subprocess.Popen(
            [sys.executable, '-B', str(ADAPTER_DIR / 'lsposed_host.py'),
             '--contract', str(CONTRACT_PATH), '--endpoint', f'127.0.0.1:{srv.port}', '--pid', '4242'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(lambda: (proc.kill() if proc.poll() is None else None, proc.wait(timeout=2), [f.close() for f in (proc.stdin, proc.stdout, proc.stderr) if f and not f.closed]))
        self.assertEqual(json.loads(proc.stdout.readline())['event'], 'host_ready')
        # Push a line strictly larger than MAX_LINE_BYTES (8 MiB) without crashing host.
        oversized = b'{"event":"response_json","pad":"' + (b'x' * (lsposed_host.MAX_LINE_BYTES + 128)) + b'"}\n'
        try:
            with srv._io_lock:
                srv._client.sendall(oversized)
        except OSError:
            pass
        err = json.loads(proc.stdout.readline())
        self.assertEqual(err['event'], 'error')
        self.assertEqual(err['code'], 'OBSERVER_DETACHED')
        self.assertEqual(err['diagnostics'].get('reason'), 'line_overflow')
        self.assertEqual(proc.wait(timeout=5), 3)


if __name__ == '__main__':
    unittest.main()
