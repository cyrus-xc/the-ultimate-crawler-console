"""Long-lived passive Frida observer host for Douyin (com.ss.android.ugc.aweme).

Attaches once per App PID (never enumerates processes), loads observe-aweme-http.js
once, verifies ActivityThread package identity, and serves sequential passive
captures over a strict JSON-lines stdio protocol. Never invokes App internal RPCs.
"""
import argparse
import copy
import json
import os
import re
import sys
import threading
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

SCRIPT_PATH = Path(__file__).with_name('observe-aweme-http.js')
DEFAULT_MEDIA_HOSTS = ('douyinpic.com', 'byteimg.com', 'toutiaoimg.com')

SECRET_KEY = re.compile(
    r'token|cookie|authorization|session|shield|password|credential|secret|signature|'
    r'^sign$|^sid$|^x-mini-|^x-tt-token|^x-gorgon|^x-argus|^x-ladon|^x-khronos|'
    r'^mstoken$|^ttwid$|^odin_tt$|^ticket$',
    re.I,
)
SECRET_PARAM = re.compile(
    r'([?&]|^)([a-z0-9_.-]*(?:token|cookie|authorization|session|shield|password|credential|secret|signature|ticket)[a-z0-9_.-]*|sign|sid|ttwid|odin_tt)=([^&#\s]*)',
    re.I,
)
AUTH_MSG_RE = re.compile(r'登录|验证|滑块|拼图|captcha|verify|login|risk|限制|频繁', re.I)

_protocol_out = sys.stdout
_emit_lock = threading.Lock()


def isolate_stdout():
    """Reserve fd 1 strictly for JSON-RPC lines; redirect stray stdout writes to stderr."""
    global _protocol_out
    if _protocol_out is not sys.stdout:
        return _protocol_out
    try:
        proto_fd = os.dup(1)
        os.dup2(2, 1)
        _protocol_out = os.fdopen(proto_fd, 'w', encoding='utf-8', buffering=1)
    except OSError:
        _protocol_out = sys.stdout
    sys.stdout = sys.stderr
    return _protocol_out


def emit(value):
    with _emit_lock:
        _protocol_out.write(json.dumps(value, ensure_ascii=False) + '\n')
        _protocol_out.flush()


class CaptureError(RuntimeError):
    def __init__(self, code, diagnostics=None):
        super().__init__(code)
        self.diagnostics = diagnostics


class AttachError(RuntimeError):
    def __init__(self, code, cause):
        super().__init__(code)
        self.diagnostics = {'exception_type': cause}


def error_event(error, stage):
    code = str(error)
    if type(error).__name__ == 'InvalidOperationError':
        code = 'OBSERVER_DETACHED'
    elif not re.fullmatch(r'[A-Z][A-Z0-9_]{1,100}', code):
        code = 'CAPTURE_FAILED'
    return {
        'event': 'error',
        'code': code,
        'diagnostics': {
            'exception_type': type(error).__name__,
            'stage': stage,
            **(getattr(error, 'diagnostics', None) or {}),
        },
    }


def is_user_bio(key, parent_key, value):
    return key == 'signature' and parent_key in {'user', 'author'} and isinstance(value, str)


def clean_string(value):
    text = value
    for _ in range(4):
        decoded = unquote(text)
        if decoded == text:
            break
        text = decoded
    if text.lstrip().startswith(('{', '[')):
        try:
            return json.dumps(clean(json.loads(text)), ensure_ascii=False, separators=(',', ':'))
        except ValueError:
            pass
    return SECRET_PARAM.sub(lambda m: m[1] + m[2] + '=REDACTED', text)


def clean(value, key='', parent_key=''):
    if key and SECRET_KEY.search(key) and not is_user_bio(key, parent_key, value):
        return '[REDACTED]'
    if isinstance(value, dict):
        out = {k: clean(v, k, key) for k, v in value.items()}
        if parent_key == 'query' and isinstance(value.get('name'), str) and 'value' in value:
            out['value'] = None if value['value'] is None else clean(value['value'], value['name'], 'query')
        return out
    if isinstance(value, list):
        return [clean(v, '', key) for v in value]
    if isinstance(value, str):
        return clean_string(value)
    return value


def normalize_path(path_value):
    s = str(path_value or '').strip()
    if not s:
        return ''
    return s.rstrip('/') or '/'


def load_contract(path, frida_version):
    contract = json.loads(Path(path).read_text('utf-8'))
    if frida_version != contract['frida_version']:
        raise RuntimeError('FRIDA_VERSION_MISMATCH')
    return contract


def host_allowed(host, op_contract):
    h = str(host or '').lower().strip()
    if not h:
        return False
    allowed_hosts = {str(x).lower() for x in (op_contract.get('allowed_hosts') or [])}
    if h in allowed_hosts:
        return True
    for suffix in (op_contract.get('allowed_host_suffixes') or []):
        sfx = str(suffix).lower()
        if sfx and (h == sfx.lstrip('.') or h.endswith(sfx)):
            return True
    return False


def path_allowed(req_path, op_contract):
    norm = normalize_path(req_path)
    allowed = {normalize_path(p) for p in (op_contract.get('paths') or ([op_contract['path']] if op_contract.get('path') else []))}
    return bool(norm) and norm in allowed


def query_map(request):
    out = {}
    for item in (request or {}).get('query') or []:
        if isinstance(item, dict) and isinstance(item.get('name'), str):
            out[item['name']] = item.get('value')
    return out


def request_matches(wire, op_contract):
    request = wire.get('request') or {}
    return path_allowed(request.get('path'), op_contract) and host_allowed(request.get('host'), op_contract)


def _match_user_id(candidate_sec, candidate_uid, values):
    req_sec = values.get('sec_user_id')
    req_uid = values.get('user_id')
    if req_sec and candidate_sec:
        return str(candidate_sec) == str(req_sec)
    if req_uid and candidate_uid:
        return str(candidate_uid) == str(req_uid)
    if req_sec and candidate_uid and not candidate_sec:
        return False
    if req_uid and candidate_sec and not candidate_uid:
        return False
    return None


def wire_matches_target(operation, values, wire, op_contract):
    """Check whether an observed response matches the requested Douyin entity and page."""
    if not request_matches(wire, op_contract):
        return False
    q = query_map(wire.get('request'))
    body = wire.get('body') if isinstance(wire.get('body'), dict) else {}

    if operation == 'detail':
        target_id = str(values.get('aweme_id') or '').strip()
        if not target_id:
            return False
        if q.get('aweme_id') is not None:
            return str(q['aweme_id']) == target_id
        if isinstance(body.get('aweme_detail'), dict):
            return str(body['aweme_detail'].get('aweme_id') or '') == target_id
        if isinstance(body.get('aweme_details'), list):
            return any(isinstance(item, dict) and str(item.get('aweme_id') or '') == target_id for item in body['aweme_details'])
        # Error response on multi/detail without query aweme_id: match if status != 200 or biz error
        if wire.get('status') != 200 or body.get('status_code') not in (0, None):
            return True
        return False

    if operation == 'user_profile':
        q_check = _match_user_id(q.get('sec_user_id'), q.get('user_id'), values)
        if q_check is False:
            return False
        if q_check is True:
            return True
        user = body.get('user') if isinstance(body.get('user'), dict) else {}
        b_check = _match_user_id(user.get('sec_uid'), user.get('uid'), values)
        if b_check is True:
            return True
        if b_check is False:
            return False
        return wire.get('status') != 200 or body.get('status_code') not in (0, None)

    if operation == 'user_posts':
        expected_cursor = values.get('max_cursor')
        actual_cursor = q.get('max_cursor')
        if expected_cursor is not None and str(expected_cursor) not in {'', '0'}:
            if actual_cursor is not None and str(actual_cursor) != str(expected_cursor):
                return False
        elif expected_cursor in {'', '0', 0}:
            if actual_cursor is not None and str(actual_cursor) not in {'', '0'}:
                return False
        q_check = _match_user_id(q.get('sec_user_id'), q.get('user_id'), values)
        if q_check is False:
            return False
        if q_check is True:
            return True
        b_check = _match_user_id(body.get('sec_uid'), body.get('uid'), values)
        if b_check is True:
            return True
        if b_check is False:
            return False
        aweme_list = body.get('aweme_list') if isinstance(body.get('aweme_list'), list) else []
        for item in aweme_list:
            if isinstance(item, dict) and isinstance(item.get('author'), dict):
                au = item['author']
                a_check = _match_user_id(au.get('sec_uid'), au.get('uid'), values)
                if a_check is not None:
                    return a_check
        return wire.get('status') != 200 or body.get('status_code') not in (0, None)

    return False


def verify_payload(operation, values, wire, op_contract):
    body = wire.get('body')
    http_status = wire.get('status')
    biz_code = body.get('status_code') if isinstance(body, dict) else None
    status_msg = str(body.get('status_msg') or '') if isinstance(body, dict) else ''

    if http_status in {401, 403, 451, 461, 471} or biz_code in {8, 2154, 2155, 2483} or (
        biz_code not in (0, None) and AUTH_MSG_RE.search(status_msg)
    ):
        diag = {}
        if isinstance(http_status, int) and not isinstance(http_status, bool):
            diag['http_status'] = http_status
        if isinstance(biz_code, (int, str)) and not isinstance(biz_code, bool):
            diag['biz_code'] = biz_code
        raise CaptureError('LOGIN_OR_VERIFICATION_REQUIRED', diag or None)

    if not isinstance(body, dict) or http_status != 200 or biz_code not in (0, None):
        diag = {}
        if isinstance(http_status, int) and not isinstance(http_status, bool):
            diag['http_status'] = http_status
        if isinstance(biz_code, (int, str)) and not isinstance(biz_code, bool):
            diag['biz_code'] = biz_code
        raise CaptureError('NATIVE_API_BUSINESS_FAILURE', diag or None)

    if wire.get('at_peek_limit'):
        raise CaptureError('CAPTURE_BODY_LIMIT')

    if operation == 'detail':
        target_id = str(values.get('aweme_id') or '')
        detail = body.get('aweme_detail')
        details = body.get('aweme_details')
        if isinstance(detail, dict):
            if str(detail.get('aweme_id') or '') != target_id:
                raise CaptureError('NATIVE_DETAIL_IDENTITY_MISMATCH')
        elif isinstance(details, list):
            if not any(isinstance(a, dict) and str(a.get('aweme_id') or '') == target_id for a in details):
                raise CaptureError('NATIVE_DETAIL_IDENTITY_MISMATCH')
        else:
            raise CaptureError('NATIVE_DETAIL_SHAPE_MISMATCH')
    elif operation == 'user_profile':
        user = body.get('user')
        if not isinstance(user, dict):
            raise CaptureError('NATIVE_USER_SHAPE_MISMATCH')
        matched = _match_user_id(user.get('sec_uid'), user.get('uid'), values)
        if matched is False:
            raise CaptureError('NATIVE_USER_IDENTITY_MISMATCH')
    elif operation == 'user_posts':
        if not isinstance(body.get('aweme_list'), list):
            raise CaptureError('NATIVE_POSTS_SHAPE_MISMATCH')
    return body


def is_allowed_media_url(url, allowed_hosts=DEFAULT_MEDIA_HOSTS):
    if not isinstance(url, str) or not url or len(url) > 4096:
        return False
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme not in {'http', 'https'}:
        return False
    if parsed.username or parsed.password:
        return False
    if parsed.port not in {None, 80, 443}:
        return False
    host = (parsed.hostname or '').lower()
    if not host:
        return False
    return any(host == d or host.endswith('.' + d) for d in allowed_hosts)


def _is_nonneg_int(value):
    return type(value) is int and value >= 0


def _is_aweme_media_subpath(subpath):
    if len(subpath) == 4 and subpath[0] == 'video' and subpath[1] in {'origin_cover', 'cover'} and subpath[2] == 'url_list' and _is_nonneg_int(subpath[3]):
        return True
    if len(subpath) == 4 and subpath[0] == 'images' and _is_nonneg_int(subpath[1]) and subpath[2] == 'url_list' and _is_nonneg_int(subpath[3]):
        return True
    if len(subpath) == 4 and subpath[0] == 'author' and subpath[1] in {'avatar_larger', 'avatar_medium', 'avatar_thumb'} and subpath[2] == 'url_list' and _is_nonneg_int(subpath[3]):
        return True
    return False


def is_allowed_media_path(path):
    if not isinstance(path, list) or len(path) < 4:
        return False
    root = path[0]
    if root == 'aweme_detail':
        return _is_aweme_media_subpath(path[1:])
    if root in {'aweme_details', 'aweme_list'}:
        return len(path) == 6 and _is_nonneg_int(path[1]) and _is_aweme_media_subpath(path[2:])
    if root == 'user':
        return len(path) == 4 and path[1] in {'avatar_larger', 'avatar_medium', 'avatar_thumb'} and path[2] == 'url_list' and _is_nonneg_int(path[3])
    return False


def validate_private_media(response_body, records, allowed_hosts=DEFAULT_MEDIA_HOSTS):
    """Validate raw CDN URLs against host/scheme/path allowlists and redaction equivalence."""
    if not isinstance(response_body, dict) or not isinstance(records, list):
        return []
    out = []
    seen_paths = set()
    for record in records:
        try:
            if not isinstance(record, dict):
                continue
            path = record.get('path')
            url = record.get('url')
            if not is_allowed_media_url(url, allowed_hosts):
                continue
            if not is_allowed_media_path(path):
                continue
            path_key = tuple(path)
            if path_key in seen_paths:
                continue

            # Verify entity identity at entity root
            root = path[0]
            entity_id = record.get('entity_id')
            if root == 'aweme_detail':
                entity_obj = response_body.get('aweme_detail')
                if not isinstance(entity_obj, dict):
                    continue
                if entity_id and str(entity_obj.get('aweme_id') or '') != str(entity_id):
                    continue
            elif root in {'aweme_details', 'aweme_list'}:
                entity_list = response_body.get(root)
                if not isinstance(entity_list, list) or path[1] >= len(entity_list):
                    continue
                entity_obj = entity_list[path[1]]
                if not isinstance(entity_obj, dict):
                    continue
                if entity_id and str(entity_obj.get('aweme_id') or '') != str(entity_id):
                    continue
            elif root == 'user':
                entity_obj = response_body.get('user')
                if not isinstance(entity_obj, dict):
                    continue
                if entity_id and str(entity_id) not in {str(entity_obj.get('sec_uid') or ''), str(entity_obj.get('uid') or '')}:
                    continue

            # Walk response_body along exact path to fetch redacted value
            value = response_body
            for key in path:
                value = value[key]
            if not isinstance(value, str):
                continue

            # Critical invariant: redacting the raw URL must reproduce the exact redacted value at path
            if clean_string(url) != value:
                continue

            seen_paths.add(path_key)
            out.append({
                'entity_type': record.get('entity_type') or ('user' if root == 'user' else 'aweme'),
                'entity_id': str(entity_id or ''),
                'path': list(path),
                'url': url,
            })
        except (ValueError, TypeError, KeyError, IndexError, AttributeError):
            continue
    return out


PACKAGE_PROBE = (
    "Java.perform(function(){ const app=Java.use('android.app.ActivityThread').currentApplication();"
    " send({package:app ? String(app.getPackageName()) : null}); });"
)


def app_package(session, timeout=5):
    checked = threading.Event()
    packages = []
    script = session.create_script(PACKAGE_PROBE)

    def identify(message, data):
        if message.get('type') == 'send':
            packages.append((message.get('payload') or {}).get('package'))
        checked.set()

    script.on('message', identify)
    try:
        script.load()
        return packages[0] if checked.wait(timeout) and packages else None
    finally:
        try:
            script.unload()
        except Exception:
            pass


def verify_package(read, expected, first=None, *, tries=4, pause=1.5, sleep=time.sleep):
    package = first if first is not None else read()
    for attempt in range(tries + 1):
        if package == expected:
            return
        if package is not None:
            raise AttachError('APP_MAIN_PROCESS_MISMATCH', 'OtherPackage')
        if attempt == tries:
            break
        sleep(pause)
        package = read()
    raise AttachError('APP_NOT_READY', 'ApplicationNotCreated')


def attach(frida, endpoint, pid):
    if not re.fullmatch(r'127\.0\.0\.1:[0-9]{1,5}', endpoint) or pid <= 0:
        raise RuntimeError('INVALID_CAPTURE_TARGET')
    remote = frida.get_device_manager().add_remote_device(endpoint)
    # Never enumerate processes (Frida injects into system_server when listing processes).
    try:
        return remote.attach(pid)
    except frida.ProcessNotFoundError:
        raise AttachError('APP_MAIN_PROCESS_MISMATCH', 'ProcessNotFound')


class PersistentScript:
    """Single loaded Frida script reused across actions via reset()."""

    def __init__(self, script, source):
        self.script = script
        self.source = source
        self.handler = None
        self.lock = threading.Lock()

    def dispatch(self, message, data):
        with self.lock:
            handler = self.handler
        if handler is not None:
            handler(message, data)

    def on(self, signal, handler):
        if signal != 'message':
            raise ValueError('UNSUPPORTED_SCRIPT_SIGNAL')
        with self.lock:
            self.handler = handler

    def load(self):
        state = self.script.exports_sync.reset()
        self.dispatch(
            {
                'type': 'send',
                'payload': {
                    'event': 'observer_ready',
                    'at': state.get('at'),
                    'paths': state.get('paths'),
                    'hooked': state.get('hooked'),
                    'reused': True,
                },
            },
            None,
        )

    def unload(self):
        with self.lock:
            self.handler = None

    @property
    def exports_sync(self):
        return self.script.exports_sync


class PersistentSession:
    def __init__(self, script):
        self.script = script

    def create_script(self, source):
        if source != self.script.source:
            raise RuntimeError('OBSERVER_SOURCE_CHANGED')
        return self.script


def start(frida, contract, endpoint, pid, *, ready_timeout=15):
    session = attach(frida, endpoint, pid)
    source = SCRIPT_PATH.read_text('utf-8')
    script = session.create_script(source)
    persistent = PersistentScript(script, source)
    ready = threading.Event()
    first = {}

    def initial(message, data):
        payload = message.get('payload') or {}
        if message.get('type') == 'error':
            first.setdefault('error', 'CAPTURE_OBSERVER_FAILED')
            ready.set()
        elif payload.get('event') == 'observer_ready':
            first.setdefault('package', payload.get('package'))
            first.setdefault('hooked', payload.get('hooked'))
            ready.set()

    persistent.handler = initial
    script.on('message', persistent.dispatch)
    script.load()
    if not ready.wait(ready_timeout):
        raise RuntimeError('CAPTURE_OBSERVER_TIMEOUT')
    if first.get('error'):
        raise RuntimeError(first['error'])
    verify_package(lambda: app_package(session), contract['package'], first=first.get('package'))
    persistent.unload()
    return session, PersistentSession(persistent)


def _post_page_groups(first_body, extras, first_cursor=None):
    """Order prefetched user_posts pages by contiguous max_cursor progression."""
    remaining = list(extras)
    following = []
    previous = first_body
    visited = {str(first_cursor)} if first_cursor not in (None, '') else {'0'}
    while True:
        if not previous.get('has_more'):
            break
        cursor = previous.get('max_cursor')
        if cursor in (None, '', 0) or str(cursor) in visited:
            break
        visited.add(str(cursor))
        next_page = next(
            (p for p in remaining if str(query_map(p.get('request')).get('max_cursor') or '') == str(cursor)),
            None,
        )
        if next_page is None:
            break
        remaining.remove(next_page)
        following.append(next_page)
        previous = next_page['response']
    return following, remaining


def run_capture(
    session,
    contract,
    operation_name,
    values,
    *,
    timeout=45,
    private_media=True,
    read_line=None,
    notify_response=None,
    clock_ms=None,
    monotonic=time.monotonic,
    script_path=None,
    trigger_fn=None,
):
    """One passive UI-triggered capture over an attached session."""
    if not isinstance(values, dict):
        raise RuntimeError('INVALID_CAPTURE_INPUT')
    op_contract = contract['operations'].get(operation_name)
    if not op_contract:
        raise RuntimeError('UNSUPPORTED_OPERATION')
    if not 0 < timeout <= 300:
        raise RuntimeError('INVALID_CAPTURE_INPUT')

    clock = clock_ms or (lambda: time.time() * 1000)
    media_hosts = tuple(contract.get('media_allowed_hosts') or DEFAULT_MEDIA_HOSTS)
    ready = threading.Event()
    changed = threading.Event()
    responses = []
    errors = []
    event_counts = {}
    clock_offset = [0]
    action_start = [None]
    notified = [False]
    src = Path(script_path or SCRIPT_PATH).read_text('utf-8')
    script = session.create_script(src)

    def receive(message, unused):
        payload = clean(message).get('payload', {})
        if isinstance(payload.get('at'), (int, float)):
            payload['device_at_ms'] = payload['at']
            payload['at'] += clock_offset[0]
        event = payload.get('event', 'unknown')
        event_counts[event] = event_counts.get(event, 0) + 1
        if message.get('type') == 'error':
            errors.append('CAPTURE_OBSERVER_FAILED')
            ready.set()
        elif event == 'observer_ready':
            ready.set()
        elif event == 'response_json':
            responses.append(payload)
            if notify_response and action_start[0] is not None and not notified[0] and payload.get('at', -1) >= action_start[0]:
                if wire_matches_target(operation_name, values, payload, op_contract):
                    notified[0] = True
                    notify_response()
        changed.set()

    def build_result(op_name, wire, body, finished_ms, input_vals):
        res = {
            'operation': op_name,
            'input': clean(input_vals),
            'response': body,
            'request': wire['request'],
            'status': wire['status'],
            'captured_at_ms': wire['at'],
            'device_captured_at_ms': wire.get('device_at_ms'),
            'observer_clock_offset_ms': clock_offset[0],
            'at_peek_limit': bool(wire.get('at_peek_limit', False)),
            'trigger': 'ui',
            'action_started_at_ms': action_start[0],
            'action_finished_at_ms': finished_ms,
        }
        if private_media:
            try:
                raw_media = script.exports_sync.takemedia(wire.get('observation_id'))
            except Exception:
                raw_media = []
            res['private_media'] = validate_private_media(body, raw_media, allowed_hosts=media_hosts)
        return res

    def diagnostics():
        return {
            'expected_paths': op_contract.get('paths') or [],
            'events': event_counts,
            'observed_requests': [
                {
                    'path': r.get('request', {}).get('path'),
                    'host': r.get('request', {}).get('host'),
                    'status': r.get('status'),
                    'query_names': [q.get('name') for q in r.get('request', {}).get('query', [])],
                    'target_match': wire_matches_target(operation_name, values, r, op_contract),
                    'status_code': r.get('body', {}).get('status_code') if isinstance(r.get('body'), dict) else None,
                }
                for r in responses[:20]
            ],
        }

    def default_trigger():
        emit({'event': 'perform_action'})
        raw_line = read_line()
        if not raw_line:
            raise RuntimeError('ACTION_NOT_CONFIRMED')
        action = json.loads(raw_line)
        if action.get('action') == 'failed' and action.get('code') in {
            'PHONE_FIRST_PAGE_UNOBSERVED',
            'PHONE_PAGE_RESPONSE_UNOBSERVED',
        }:
            raise CaptureError(action['code'])
        if action.get('action') != 'done':
            raise RuntimeError('ACTION_NOT_CONFIRMED')

    trigger = trigger_fn or default_trigger
    script.on('message', receive)
    try:
        script.load()
        deadline = monotonic() + timeout
        while not ready.is_set():
            if monotonic() >= deadline:
                raise CaptureError('CAPTURE_OBSERVER_TIMEOUT')
            ready.wait(min(0.1, max(0, deadline - monotonic())))
        if errors:
            raise CaptureError(errors[0])

        for p in op_contract.get('paths') or []:
            script.exports_sync.allowpath(p)
        if operation_name == 'user_posts' and values.get('include_profile') is True:
            prof_contract = contract['operations'].get('user_profile')
            if prof_contract:
                for p in prof_contract.get('paths') or []:
                    script.exports_sync.allowpath(p)
        if private_media:
            script.exports_sync.allowmedia()

        # Calibrate phone clock offset to host clock
        try:
            device_clock = getattr(script.exports_sync, 'observerclock', None)
            if callable(device_clock):
                before = clock()
                device_now = device_clock()
                after = clock()
                if isinstance(device_now, (int, float)):
                    clock_offset[0] = (before + after) / 2 - device_now
        except Exception:
            pass

        responses.clear()
        start_ms = clock()
        action_start[0] = start_ms

        try:
            trigger()
        except CaptureError as error:
            error.diagnostics = diagnostics()
            raise

        while True:
            if errors:
                raise CaptureError(errors[0])
            now_ms = clock()
            matching = [
                r
                for r in responses
                if isinstance(r.get('at'), (int, float))
                and start_ms <= r['at'] <= now_ms + 5000
                and wire_matches_target(operation_name, values, r, op_contract)
            ]
            if matching:
                wire = matching[0]
                body = verify_payload(operation_name, values, wire, op_contract)
                result = build_result(operation_name, wire, body, now_ms, values)

                # For user_posts, also collect any prefetched pages + optional user_profile
                if operation_name == 'user_posts':
                    if values.get('include_profile') is True:
                        prof_contract = contract['operations'].get('user_profile')
                        if prof_contract:
                            prof_values = {k: values[k] for k in ('sec_user_id', 'user_id') if k in values}
                            prof_deadline = min(deadline, monotonic() + 2.0)
                            while True:
                                prof_matches = [
                                    r
                                    for r in responses
                                    if isinstance(r.get('at'), (int, float))
                                    and start_ms <= r['at'] <= clock() + 5000
                                    and wire_matches_target('user_profile', prof_values, r, prof_contract)
                                ]
                                if prof_matches:
                                    pw = prof_matches[0]
                                    try:
                                        pb = verify_payload('user_profile', prof_values, pw, prof_contract)
                                        result['related'] = {
                                            'user_profile': build_result('user_profile', pw, pb, clock(), prof_values)
                                        }
                                    except CaptureError:
                                        pass
                                    break
                                if monotonic() >= prof_deadline:
                                    break
                                changed.wait(max(0, min(0.1, prof_deadline - monotonic())))
                                changed.clear()

                    broad_values = {k: values[k] for k in ('sec_user_id', 'user_id') if k in values}
                    extras = []
                    for extra in responses:
                        if extra is wire or not isinstance(extra.get('at'), (int, float)) or extra['at'] < start_ms:
                            continue
                        if not wire_matches_target('user_posts', broad_values, extra, op_contract):
                            continue
                        try:
                            eb = verify_payload('user_posts', broad_values, extra, op_contract)
                        except CaptureError:
                            continue
                        eq = query_map(extra.get('request'))
                        extra_vals = {**broad_values, **({'max_cursor': eq['max_cursor']} if eq.get('max_cursor') is not None else {})}
                        extras.append(build_result('user_posts', extra, eb, clock(), extra_vals))
                    if extras:
                        ordered, replayed = _post_page_groups(body, extras, values.get('max_cursor'))
                        if ordered:
                            result['related_pages'] = ordered
                        if replayed:
                            result['replayed_pages'] = replayed

                return result

            remaining = deadline - monotonic()
            if remaining <= 0:
                raise CaptureError('CAPTURE_TIMEOUT', diagnostics())
            changed.wait(min(0.1, remaining))
            changed.clear()
    finally:
        try:
            script.unload()
        except Exception:
            pass


def main():
    isolate_stdout()
    parser = argparse.ArgumentParser()
    parser.add_argument('--contract', required=True)
    parser.add_argument('--endpoint', required=True)
    parser.add_argument('--pid', type=int, required=True)
    args = parser.parse_args()
    stage = 'configuration'
    try:
        import frida

        contract = load_contract(args.contract, frida.__version__)
        stage = 'attachment'
        session, persistent = start(frida, contract, args.endpoint, args.pid)
    except Exception as error:
        emit(error_event(error, stage))
        return 1

    def detached(reason, crash=None):
        emit({
            'event': 'error',
            'code': 'OBSERVER_DETACHED',
            'diagnostics': {'exception_type': 'SessionDetached', 'stage': 'host', 'reason': str(reason)},
        })
        os._exit(3)

    session.on('detached', detached)
    emit({'event': 'host_ready', 'pid': args.pid})

    while True:
        line = sys.stdin.readline()
        if not line:
            break
        stage = 'capture'
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise RuntimeError('INVALID_CAPTURE_INPUT')
            timeout = float(request.get('timeout', 45))
            if not 0 < timeout <= 300:
                raise RuntimeError('INVALID_CAPTURE_INPUT')
            result = run_capture(
                persistent,
                contract,
                request.get('operation'),
                request.get('values'),
                timeout=timeout,
                private_media=request.get('private_media', True) is True,
                read_line=sys.stdin.readline,
                notify_response=lambda: emit({'event': 'response_ready'}),
            )
            emit({'event': 'result', 'result': result})
        except Exception as error:
            emit(error_event(error, stage))

    try:
        session.detach()
    except Exception:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
