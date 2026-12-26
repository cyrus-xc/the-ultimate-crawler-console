"""Long-lived passive observer host for the LSPosed Java observer module.

Drop-in replacement for observer_host.py with zero Frida dependency. Connects
over adb-forwarded loopback TCP (default device port 27044) to the in-process
LSPosed observer inside com.xingin.xhs, speaks newline-delimited JSON-RPC, and
delegates capture logic directly to capture_cli.run_capture().
"""
import argparse, json, os, re, socket, sys, threading, time
from pathlib import Path
from capture_cli import AttachError, emit, error_event, run_capture, verify_package

SCRIPT_PATH = Path(__file__).with_name('observe-note-http.js')
MAX_LINE_BYTES = 8 * 1024 * 1024


def load_contract(path):
    contract = json.loads(Path(path).read_text('utf-8'))
    if not isinstance(contract, dict) or not contract.get('package') or not isinstance(contract.get('operations'), dict):
        raise RuntimeError('INVALID_APP_CONTRACT')
    return contract


def parse_endpoint(endpoint):
    if not isinstance(endpoint, str) or not re.fullmatch(r'127\.0\.0\.1:[0-9]{1,5}', endpoint):
        raise RuntimeError('INVALID_CAPTURE_TARGET')
    host, raw_port = endpoint.split(':', 1)
    port = int(raw_port)
    if not 1 <= port <= 65535:
        raise RuntimeError('INVALID_CAPTURE_TARGET')
    return host, port


class LsposedRpcClient:
    """Thread-safe newline-delimited JSON-RPC + async event client over TCP."""

    def __init__(self, sock, *, max_line_bytes=MAX_LINE_BYTES):
        self.sock = sock
        self._max_line_bytes = max_line_bytes
        self._write_lock, self._state_lock = threading.Lock(), threading.Lock()
        self._next_id, self._pending = 0, {}
        self._event_cb = self._detached_cb = None
        self._detached_fired = self._closing = self._closed = False
        threading.Thread(target=self._read_loop, name='lsposed-rpc-reader', daemon=True).start()

    def set_event_handler(self, handler):
        with self._state_lock:
            self._event_cb = handler

    def set_detached_handler(self, handler):
        fire = False
        with self._state_lock:
            self._detached_cb = handler
            if self._closed and not self._closing and not self._detached_fired and handler is not None:
                self._detached_fired, fire = True, True
        if fire:
            handler('tcp_closed')

    def _read_loop(self):
        reason = 'tcp_eof'
        try:
            with self.sock.makefile('rb') as stream:
                while True:
                    raw = stream.readline(self._max_line_bytes + 1)
                    if not raw:
                        break
                    if len(raw) > self._max_line_bytes:
                        reason = 'line_overflow'
                        break
                    line = raw.decode('utf-8', errors='replace').strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    if 'reply' in msg:
                        with self._state_lock:
                            entry = self._pending.pop(msg['reply'], None)
                        if entry is not None:
                            entry['response'] = msg
                            entry['event'].set()
                    elif 'event' in msg:
                        with self._state_lock:
                            cb = self._event_cb
                        if cb is not None:
                            cb(msg)
        except OSError as exc:
            reason = f'tcp_error:{type(exc).__name__}'
        finally:
            for op in (lambda: self.sock.shutdown(socket.SHUT_RDWR), self.sock.close):
                try: op()
                except OSError: pass
            self._handle_disconnect(reason)

    def _handle_disconnect(self, reason):
        cb = None
        with self._state_lock:
            self._closed = True
            pending = list(self._pending.values())
            self._pending.clear()
            if not self._closing and not self._detached_fired and self._detached_cb is not None:
                self._detached_fired, cb = True, self._detached_cb
        for entry in pending:
            entry['error'] = RuntimeError('OBSERVER_DETACHED')
            entry['event'].set()
        if cb is not None:
            cb(reason)

    def call(self, method, *args, timeout=10.0):
        event = threading.Event()
        entry = {'event': event, 'response': None, 'error': None}
        with self._state_lock:
            if self._closed:
                raise RuntimeError('OBSERVER_DETACHED')
            self._next_id += 1
            req_id = self._next_id
            self._pending[req_id] = entry
        payload = (json.dumps({'rpc': method, 'id': req_id, 'args': list(args)}, ensure_ascii=False) + '\n').encode('utf-8')
        try:
            with self._write_lock:
                self.sock.sendall(payload)
        except OSError:
            with self._state_lock:
                self._pending.pop(req_id, None)
            raise RuntimeError('OBSERVER_DETACHED')
        if not event.wait(timeout):
            with self._state_lock:
                self._pending.pop(req_id, None)
            raise RuntimeError('OBSERVER_RPC_TIMEOUT')
        if entry['error'] is not None:
            raise entry['error']
        resp = entry['response'] or {}
        if not resp.get('ok'):
            raise RuntimeError(resp.get('error') or 'OBSERVER_RPC_FAILED')
        return resp.get('result')

    def close(self):
        with self._state_lock:
            self._closing = self._closed = True
            pending = list(self._pending.values())
            self._pending.clear()
        for entry in pending:
            entry['error'] = RuntimeError('OBSERVER_DETACHED')
            entry['event'].set()
        for op in (lambda: self.sock.shutdown(socket.SHUT_RDWR), self.sock.close):
            try: op()
            except OSError: pass


class _LsposedExports:
    """Synchronous RPC facade matching observe-note-http.js rpc.exports."""
    def __init__(self, client): self._c = client
    def reset(self): return self._c.call('reset')
    def allowmedia(self): return self._c.call('allowmedia')
    def takemedia(self, observation_id): return self._c.call('takemedia', observation_id)
    def observerclock(self): return self._c.call('observerclock')
    def allowshare(self, note_id, path): return self._c.call('allowshare', note_id, path)
    def takeshare(self, observation_id): return self._c.call('takeshare', observation_id)
    def allowpath(self, path): return self._c.call('allowpath', path)
    def ping(self): return self._c.call('ping')


class LsposedPersistentScript:
    """Script facade for UiResponseCapture: load() resets, unload() releases."""

    def __init__(self, client, source):
        self.client, self.source = client, source
        self.handler, self.lock = None, threading.Lock()
        self._exports = _LsposedExports(client)

    def dispatch(self, message, data=None):
        with self.lock: handler = self.handler
        if handler is not None: handler(message, data)

    def on(self, signal, handler):
        if signal != 'message': raise ValueError('UNSUPPORTED_SCRIPT_SIGNAL')
        with self.lock: self.handler = handler

    def load(self):
        state = self.exports_sync.reset() or {}
        self.dispatch({'type': 'send', 'payload': {'event': 'observer_ready', 'at': state.get('at'), 'paths': state.get('paths'), 'reused': True}}, None)
        if state.get('cronet'):
            self.dispatch({'type': 'send', 'payload': {'event': 'cronet_observer_ready', 'at': state.get('at'), 'reused': True}}, None)

    def unload(self):
        with self.lock: self.handler = None

    @property
    def exports_sync(self): return self._exports


class LsposedPersistentSession:
    """Session facade matching observer_host.PersistentSession + detach/on."""

    def __init__(self, client, script): self.client, self.script = client, script

    def create_script(self, source):
        if source != self.script.source: raise RuntimeError('OBSERVER_SOURCE_CHANGED')
        return self.script

    def on(self, signal, handler):
        if signal != 'detached': raise ValueError('UNSUPPORTED_SESSION_SIGNAL')
        self.client.set_detached_handler(handler)

    def detach(self): self.client.close()


def _handshake_once(host, port, remaining):
    sock = socket.create_connection((host, port), timeout=min(2.0, max(0.2, remaining)))
    sock.settimeout(None)
    client, initial_ready = LsposedRpcClient(sock), {}
    client.set_event_handler(lambda p: initial_ready.update(p) if p.get('event') == 'observer_ready' and not initial_ready else None)
    try:
        info = client.call('ping', timeout=min(3.0, max(0.5, remaining)))
        return client, (info if isinstance(info, dict) else {}), initial_ready
    except Exception:
        client.close()
        raise


def start(contract, endpoint, pid, *, ready_timeout=15.0, retry_interval=0.25):
    host, port = parse_endpoint(endpoint)
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        raise RuntimeError('INVALID_CAPTURE_TARGET')
    source, deadline = SCRIPT_PATH.read_text('utf-8'), time.monotonic() + ready_timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise AttachError('CAPTURE_OBSERVER_TIMEOUT', 'ObserverConnectTimeout')
        try:
            client, info, initial_ready = _handshake_once(host, port, remaining)
            break
        except (OSError, RuntimeError):
            left = deadline - time.monotonic()
            if left <= 0:
                raise AttachError('CAPTURE_OBSERVER_TIMEOUT', 'ObserverConnectTimeout')
            time.sleep(min(retry_interval, left))
    try:
        reported_pid = info.get('pid') if info.get('pid') is not None else initial_ready.get('pid')
        if reported_pid is None or isinstance(reported_pid, bool) or not isinstance(reported_pid, int) or reported_pid != pid:
            raise AttachError('APP_MAIN_PROCESS_MISMATCH', 'PidMismatch')
        first_pkg = info.get('package') if info.get('package') is not None else initial_ready.get('package')
        verify_package(lambda: (client.call('ping', timeout=3.0) or {}).get('package'), contract['package'], first=first_pkg)
    except Exception:
        client.close()
        raise
    script = LsposedPersistentScript(client, source)
    client.set_event_handler(lambda payload: script.dispatch({'type': 'send', 'payload': payload}, None))
    return LsposedPersistentSession(client, script)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--contract', required=True)
    parser.add_argument('--endpoint', required=True)
    parser.add_argument('--pid', type=int, required=True)
    args = parser.parse_args()
    stage = 'configuration'
    try:
        contract = load_contract(args.contract)
        stage = 'attachment'
        session = start(contract, args.endpoint, args.pid)
    except Exception as error:
        emit(error_event(error, stage))
        return 1

    def detached(reason):
        emit({'event': 'error', 'code': 'OBSERVER_DETACHED', 'diagnostics': {'exception_type': 'SessionDetached', 'stage': 'host', 'reason': str(reason)}})
        os._exit(3)

    session.on('detached', detached)
    emit({'event': 'host_ready', 'pid': args.pid})
    while True:
        line = sys.stdin.readline()
        if not line: break
        stage = 'capture'
        try:
            request = json.loads(line)
            if not isinstance(request, dict): raise RuntimeError('INVALID_CAPTURE_INPUT')
            timeout = float(request.get('timeout', 45))
            if not 0 < timeout <= 300: raise RuntimeError('INVALID_CAPTURE_INPUT')
            result = run_capture(
                session, contract, request.get('operation'), request.get('values'),
                timeout=timeout, private_media=request.get('private_media') is True,
                read_line=sys.stdin.readline,
            )
            emit({'event': 'result', 'result': result})
        except Exception as error:
            emit(error_event(error, stage))
    session.detach()
    return 0


if __name__ == '__main__':
    sys.exit(main())
