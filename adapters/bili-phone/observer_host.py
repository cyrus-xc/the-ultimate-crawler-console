"""Long-lived passive Frida observer host for Bilibili (tv.danmaku.bili).

Attaches once per Bilibili main App PID (NEVER enumerates processes, NEVER invokes
App internal RPCs), loads observe-bili-app.js once, and serves sequential captures
over stdio JSON-lines:
  - Startup: emits {"event": "host_ready", "pid": <pid>}
  - Request: {"operation": "video_detail"|"space_profile"|"space_archive",
              "values": {...}, "timeout": 45}
  - Flow:    emits {"event": "perform_action"}, waits for {"action": "done"|"failed"},
             emits {"event": "response_ready"} when matched, then
             {"event": "result", "result": ...} or {"event": "error", ...}.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from proto_decode import (  # noqa: E402
    DEFAULT_SUBTITLE_HOST_SUFFIXES,
    DEFAULT_SUBTITLE_MAX_BYTES,
    DEFAULT_SUBTITLE_TIMEOUT_S,
    decode_subtitle_view_reply,
    decode_view_reply,
    fetch_optional_subtitles,
    redact_bili_json,
    strip_subtitle_urls,
)

SCRIPT_PATH = Path(__file__).with_name("observe-bili-app.js")
VIEW_REPLY_CLS = "com.bapis.bilibili.app.viewunite.v1.ViewReply"
SUBTITLE_REPLY_CLS = "com.bapis.bilibili.subtitle.SubtitleViewReply"
VIDEO_SUBTITLE_CLS = "com.bapis.bilibili.community.service.dm.v1.VideoSubtitle"

PACKAGE_PROBE = (
    "Java.perform(function(){"
    " const app=Java.use('android.app.ActivityThread').currentApplication();"
    " send({package:app ? String(app.getPackageName()) : null});"
    "});"
)

_emit_lock = threading.Lock()


def emit(value: dict[str, Any]) -> None:
    with _emit_lock:
        print(json.dumps(value, ensure_ascii=False), flush=True)


class CaptureError(RuntimeError):
    def __init__(self, code: str, diagnostics: dict[str, Any] | None = None):
        super().__init__(code)
        self.diagnostics = diagnostics or {}


class AttachError(RuntimeError):
    def __init__(self, code: str, cause: str):
        super().__init__(code)
        self.diagnostics = {"exception_type": cause}


def error_event(error: Exception, stage: str) -> dict[str, Any]:
    code = str(error)
    if type(error).__name__ == "InvalidOperationError":
        code = "OBSERVER_DETACHED"
    elif not re.fullmatch(r"[A-Z][A-Z0-9_]{1,100}", code):
        code = "CAPTURE_FAILED"
    return {
        "event": "error",
        "code": code,
        "diagnostics": {
            "exception_type": type(error).__name__,
            "stage": stage,
            **(getattr(error, "diagnostics", None) or {}),
        },
    }


def load_contract(path: str | Path, frida_version: str) -> dict[str, Any]:
    contract = json.loads(Path(path).read_text(encoding="utf-8"))
    if frida_version != contract.get("frida_version"):
        raise RuntimeError("FRIDA_VERSION_MISMATCH")
    return contract


def app_package(session: Any, timeout: float = 5.0) -> str | None:
    checked = threading.Event()
    packages: list[str | None] = []
    script = session.create_script(PACKAGE_PROBE)

    def identify(message: dict[str, Any], _data: Any) -> None:
        if message.get("type") == "send":
            packages.append((message.get("payload") or {}).get("package"))
        checked.set()

    script.on("message", identify)
    try:
        script.load()
        return packages[0] if checked.wait(timeout) and packages else None
    finally:
        try:
            script.unload()
        except Exception:
            pass


def verify_package(
    read: Callable[[], str | None],
    expected: str,
    first: str | None = None,
    *,
    tries: int = 4,
    pause: float = 1.5,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    package = first if first is not None else read()
    for attempt in range(tries + 1):
        if package == expected:
            return
        if package is not None:
            raise AttachError("APP_MAIN_PROCESS_MISMATCH", "OtherPackage")
        if attempt == tries:
            break
        sleep(pause)
        package = read()
    raise AttachError("APP_NOT_READY", "ApplicationNotCreated")


def attach(frida_mod: Any, endpoint: str, pid: int) -> Any:
    if not re.fullmatch(r"127\.0\.0\.1:[0-9]{1,5}", endpoint) or pid <= 0:
        raise RuntimeError("INVALID_CAPTURE_TARGET")
    remote = frida_mod.get_device_manager().add_remote_device(endpoint)
    # Never enumerate processes: attach strictly by PID.
    try:
        return remote.attach(pid)
    except frida_mod.ProcessNotFoundError:
        raise AttachError("APP_MAIN_PROCESS_MISMATCH", "ProcessNotFound")


def map_bili_api_error(code: Any) -> str:
    try:
        num = int(code)
    except Exception:
        return "UPSTREAM_ERROR"
    if num in (-412, -509, -799):
        return "RATE_LIMITED"
    if num in (-101, -352, -111):
        return "AUTH_REQUIRED"
    if num in (-404, 62002, 62003, 62004, 62012):
        return "VIDEO_PRIVATE_OR_DELETED"
    if num in (-400, -403):
        return "NOT_FOUND"
    return "UPSTREAM_ERROR"


def _query_value(request: dict[str, Any], name: str) -> str | None:
    for item in request.get("query") or ():
        if isinstance(item, dict) and item.get("name") == name and item.get("value") is not None:
            return str(item["value"]).strip()
    return None


class PersistentScript:
    """Facade keeping one loaded Frida script alive across sequential captures."""

    def __init__(self, script: Any, source: str):
        self.script = script
        self.source = source
        self.handler: Callable[[dict[str, Any], Any], None] | None = None
        self.lock = threading.Lock()

    def dispatch(self, message: dict[str, Any], data: Any) -> None:
        with self.lock:
            handler = self.handler
        if handler is not None:
            handler(message, data)

    def on(self, signal: str, handler: Callable[[dict[str, Any], Any], None]) -> None:
        if signal != "message":
            raise ValueError("UNSUPPORTED_SCRIPT_SIGNAL")
        with self.lock:
            self.handler = handler

    def reset_for_capture(self) -> dict[str, Any]:
        return self.script.exports_sync.reset()

    def clear_handler(self) -> None:
        with self.lock:
            self.handler = None


class BiliCaptureRunner:
    """Executes one passive capture (video_detail, space_profile, or space_archive)."""

    def __init__(
        self,
        persistent_script: PersistentScript,
        contract: dict[str, Any],
        *,
        subtitle_fetcher: Callable[[str, float, int], bytes | None] | None = None,
        monotonic: Callable[[], float] = time.monotonic,
        now_ms: Callable[[], int] = lambda: int(time.time() * 1000),
    ):
        self.script = persistent_script
        self.contract = contract
        self.subtitle_fetcher = subtitle_fetcher
        self.monotonic = monotonic
        self.now_ms = now_ms

    def run(
        self,
        operation: str,
        values: dict[str, Any],
        trigger: Callable[[], None],
        *,
        timeout: float = 45.0,
        notify_response: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        if not isinstance(values, dict):
            raise RuntimeError("INVALID_CAPTURE_INPUT")
        op_spec = (self.contract.get("operations") or {}).get(operation)
        if not op_spec:
            raise RuntimeError("UNSUPPORTED_OPERATION")

        sub_cfg = self.contract.get("subtitle_download") or {}
        grace_default = float(sub_cfg.get("grace_window_seconds", 4.0))
        sub_grace = float(values.get("subtitle_grace_seconds", grace_default))
        sub_grace = max(0.0, min(sub_grace, 8.0))
        sub_timeout = float(sub_cfg.get("timeout_seconds", DEFAULT_SUBTITLE_TIMEOUT_S))
        sub_max_bytes = int(sub_cfg.get("max_bytes", DEFAULT_SUBTITLE_MAX_BYTES))
        sub_suffixes = tuple(sub_cfg.get("allowed_host_suffixes") or DEFAULT_SUBTITLE_HOST_SUFFIXES)

        lock = threading.Lock()
        ready_ev = threading.Event()
        sub_ev = threading.Event()
        notified = False
        event_counts: dict[str, int] = {}
        observed_classes: list[str] = []
        observed_paths: list[str] = []

        matched_view: dict[str, Any] | None = None
        view_matched_at: float | None = None
        subtitle_tracks: list[dict[str, Any]] | None = None
        subtitle_from_wrapper = False

        matched_http: dict[str, Any] | None = None
        fallback_space: dict[str, Any] | None = None
        fallback_at: float | None = None
        fallback_timer: threading.Timer | None = None
        api_error: tuple[str, dict[str, Any]] | None = None

        target_bvid = str(values.get("bvid") or "").strip() or None
        target_aid = str(values.get("aid") or "").strip() or None
        target_mid = str(values.get("mid") or "").strip() or None
        allow_space_fallback = bool(values.get("allow_space_fallback"))
        space_fallback_grace = float(values.get("space_fallback_grace_seconds", 1.5))
        space_fallback_grace = max(0.0, min(space_fallback_grace, 5.0))

        def fire_notify() -> None:
            nonlocal notified
            if not notified:
                notified = True
                if notify_response is not None:
                    notify_response()

        def promote_fallback() -> None:
            nonlocal matched_http
            with lock:
                if matched_http is None and fallback_space is not None:
                    matched_http = fallback_space
                    ready_ev.set()
                    fire_notify()

        def on_message(message: dict[str, Any], _data: Any) -> None:
            nonlocal matched_view, view_matched_at, subtitle_tracks, subtitle_from_wrapper
            nonlocal matched_http, fallback_space, fallback_at, fallback_timer, api_error

            if message.get("type") == "error":
                with lock:
                    event_counts["script_error"] = event_counts.get("script_error", 0) + 1
                return
            payload = message.get("payload")
            if not isinstance(payload, dict):
                return
            ev = str(payload.get("event") or "unknown")
            with lock:
                event_counts[ev] = event_counts.get(ev, 0) + 1

            if operation == "video_detail" and ev == "proto_captured":
                cls = str(payload.get("cls") or "")
                b64 = payload.get("b64")
                if not isinstance(b64, str) or not b64:
                    return
                with lock:
                    if len(observed_classes) < 20:
                        observed_classes.append(cls)
                try:
                    raw = base64.b64decode(b64)
                except Exception:
                    return

                if cls == VIEW_REPLY_CLS:
                    try:
                        decoded = decode_view_reply(raw)
                    except Exception:
                        return
                    if not decoded.get("bvid") and not decoded.get("aid"):
                        return
                    if target_bvid and decoded.get("bvid") != target_bvid:
                        with lock:
                            if matched_view is None:
                                subtitle_tracks = None
                                subtitle_from_wrapper = False
                        return
                    if not target_bvid and target_aid and decoded.get("aid") != target_aid:
                        with lock:
                            if matched_view is None:
                                subtitle_tracks = None
                                subtitle_from_wrapper = False
                        return
                    with lock:
                        if matched_view is None:
                            matched_view = decoded
                            view_matched_at = self.monotonic()
                            ready_ev.set()
                            if subtitle_tracks is not None:
                                sub_ev.set()
                            fire_notify()
                elif cls in (SUBTITLE_REPLY_CLS, VIDEO_SUBTITLE_CLS):
                    try:
                        tracks = decode_subtitle_view_reply(raw)
                    except Exception:
                        return
                    is_wrapper = cls == SUBTITLE_REPLY_CLS
                    with lock:
                        # Prefer SubtitleViewReply over VideoSubtitle, or accept newer non-empty tracks.
                        if subtitle_tracks is None or is_wrapper or (tracks and not subtitle_from_wrapper):
                            subtitle_tracks = tracks
                            if is_wrapper:
                                subtitle_from_wrapper = True
                        if matched_view is not None:
                            sub_ev.set()
                return

            if operation in ("space_profile", "space_archive") and ev == "response_json":
                req = payload.get("request") or {}
                host = str(req.get("host") or "")
                req_path = str(req.get("path") or "")
                status = int(payload.get("status") or 0)
                body = payload.get("body")
                with lock:
                    if len(observed_paths) < 20:
                        observed_paths.append(f"{host}{req_path}:{status}")

                allowed_hosts = set(op_spec.get("allowed_hosts") or ("app.bilibili.com",))
                if host not in allowed_hosts:
                    return
                primary_path = op_spec.get("path")
                fallback_path = op_spec.get("fallback_path") if allow_space_fallback else None
                if req_path != primary_path and req_path != fallback_path:
                    return
                if status != 200 or not isinstance(body, dict):
                    return

                # Verify mid matches when specified.
                req_vmid = _query_value(req, "vmid") or _query_value(req, "mid")
                card_mid = None
                if isinstance(body.get("data"), dict) and isinstance(body["data"].get("card"), dict):
                    raw_mid = body["data"]["card"].get("mid")
                    if raw_mid is not None:
                        card_mid = str(raw_mid)
                if target_mid:
                    if req_vmid and req_vmid != target_mid:
                        return
                    if not req_vmid and card_mid and card_mid != target_mid:
                        return

                sanitized = redact_bili_json(body)
                if sanitized.get("code") != 0:
                    err_code = map_bili_api_error(sanitized.get("code"))
                    with lock:
                        if matched_http is None and api_error is None:
                            api_error = (err_code, {"biz_code": sanitized.get("code"), "endpoint": req_path})
                            ready_ev.set()
                            fire_notify()
                    return

                record = {
                    "operation": operation,
                    "transport": "android_passive",
                    "endpoint": req_path,
                    "status": status,
                    "captured_at_ms": int(payload.get("at") or self.now_ms()),
                    "request": req,
                    "body": sanitized,
                }

                with lock:
                    if matched_http is not None:
                        return
                    if req_path == primary_path:
                        if fallback_timer is not None:
                            fallback_timer.cancel()
                            fallback_timer = None
                        matched_http = record
                        ready_ev.set()
                        fire_notify()
                    elif req_path == fallback_path:
                        arch = (sanitized.get("data") or {}).get("archive") if isinstance(sanitized.get("data"), dict) else None
                        if isinstance(arch, dict):
                            fallback_space = record
                            fallback_at = self.monotonic()
                            if space_fallback_grace <= 0:
                                matched_http = record
                                ready_ev.set()
                                fire_notify()
                            elif fallback_timer is None:
                                fallback_timer = threading.Timer(space_fallback_grace, promote_fallback)
                                fallback_timer.daemon = True
                                fallback_timer.start()

        deadline = self.monotonic() + timeout
        self.script.on("message", on_message)
        try:
            self.script.reset_for_capture()
            trigger()

            remaining = max(0.0, deadline - self.monotonic())
            ready_ev.wait(remaining)

            if operation == "video_detail":
                with lock:
                    view = matched_view
                    matched_at = view_matched_at
                if view is None:
                    raise CaptureError(
                        "CAPTURE_TIMEOUT",
                        {"operation": operation, "events": dict(event_counts), "observed_classes": list(observed_classes)},
                    )

                # Wait briefly for optional SubtitleViewReply without delaying subtitle-less videos.
                if sub_grace > 0:
                    with lock:
                        already_sub = subtitle_tracks is not None
                    if not already_sub and matched_at is not None:
                        elapsed_since_view = self.monotonic() - matched_at
                        wait_s = min(max(0.0, sub_grace - elapsed_since_view), max(0.0, deadline - self.monotonic()))
                        if wait_s > 0:
                            sub_ev.wait(wait_s)

                with lock:
                    tracks = list(subtitle_tracks) if subtitle_tracks else []

                subtitles: list[dict[str, Any]] = []
                if tracks and values.get("skip_subtitles") is not True:
                    subtitles = fetch_optional_subtitles(
                        tracks,
                        timeout=sub_timeout,
                        max_bytes=sub_max_bytes,
                        allowed_suffixes=sub_suffixes,
                        fetcher=self.subtitle_fetcher,
                    )

                view["subtitles"] = subtitles
                if isinstance(view.get("raw"), dict):
                    view["raw"]["subtitle_tracks_observed"] = strip_subtitle_urls(tracks)

                return {
                    "operation": operation,
                    "transport": "android_passive",
                    "captured_at_ms": self.now_ms(),
                    "data": view,
                }

            # space_profile / space_archive
            with lock:
                if matched_http is None and fallback_space is not None:
                    matched_http = fallback_space
                res_http = matched_http
                err_info = api_error

            if err_info is not None:
                raise CaptureError(err_info[0], err_info[1])
            if res_http is None:
                raise CaptureError(
                    "CAPTURE_TIMEOUT",
                    {"operation": operation, "events": dict(event_counts), "observed_paths": list(observed_paths)},
                )
            return res_http
        finally:
            if fallback_timer is not None:
                fallback_timer.cancel()
            self.script.clear_handler()


def start(frida_mod: Any, contract: dict[str, Any], endpoint: str, pid: int, *, ready_timeout: float = 15.0) -> tuple[Any, PersistentScript]:
    session = attach(frida_mod, endpoint, pid)
    source = SCRIPT_PATH.read_text(encoding="utf-8")
    script = session.create_script(source)
    persistent = PersistentScript(script, source)
    ready = threading.Event()
    first: dict[str, Any] = {}

    def initial(message: dict[str, Any], _data: Any) -> None:
        payload = message.get("payload") or {}
        if message.get("type") == "error":
            first.setdefault("error", "CAPTURE_OBSERVER_FAILED")
            ready.set()
        elif isinstance(payload, dict) and payload.get("event") == "observer_ready":
            first.setdefault("package", payload.get("package"))
            ready.set()

    persistent.handler = initial
    script.on("message", persistent.dispatch)
    script.load()
    if not ready.wait(ready_timeout):
        raise RuntimeError("CAPTURE_OBSERVER_TIMEOUT")
    if first.get("error"):
        raise RuntimeError(first["error"])
    verify_package(lambda: app_package(session), contract["package"], first=first.get("package"))
    persistent.clear_handler()
    return session, persistent


def run_capture(
    persistent: PersistentScript,
    contract: dict[str, Any],
    operation_name: str,
    values: dict[str, Any],
    *,
    timeout: float,
    read_line: Callable[[], str],
    subtitle_fetcher: Callable[[str, float, int], bytes | None] | None = None,
) -> dict[str, Any]:
    def trigger() -> None:
        emit({"event": "perform_action"})
        line = read_line()
        if not line:
            raise RuntimeError("ACTION_NOT_CONFIRMED")
        action = json.loads(line)
        if action.get("action") == "failed" and action.get("code") in {
            "PHONE_FIRST_PAGE_UNOBSERVED",
            "PHONE_PAGE_RESPONSE_UNOBSERVED",
        }:
            raise CaptureError(action["code"])
        if action.get("action") != "done":
            raise RuntimeError("ACTION_NOT_CONFIRMED")

    runner = BiliCaptureRunner(persistent, contract, subtitle_fetcher=subtitle_fetcher)
    return runner.run(
        operation_name,
        values,
        trigger,
        timeout=timeout,
        notify_response=lambda: emit({"event": "response_ready"}),
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--contract", required=True)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--pid", type=int, required=True)
    args = parser.parse_args()

    stage = "configuration"
    try:
        import frida

        contract = load_contract(args.contract, frida.__version__)
        stage = "attachment"
        session, persistent = start(frida, contract, args.endpoint, args.pid)
    except Exception as error:
        emit(error_event(error, stage))
        return 1

    def detached(reason: Any, crash: Any = None) -> None:
        emit({
            "event": "error",
            "code": "OBSERVER_DETACHED",
            "diagnostics": {"exception_type": "SessionDetached", "stage": "host", "reason": str(reason)},
        })
        os._exit(3)

    session.on("detached", detached)
    emit({"event": "host_ready", "pid": args.pid})

    while True:
        line = sys.stdin.readline()
        if not line:
            break
        stage = "capture"
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise RuntimeError("INVALID_CAPTURE_INPUT")
            timeout = float(request.get("timeout", 45))
            if not 0 < timeout <= 300:
                raise RuntimeError("INVALID_CAPTURE_INPUT")
            result = run_capture(
                persistent,
                contract,
                str(request.get("operation") or ""),
                request.get("values") if isinstance(request.get("values"), dict) else {},
                timeout=timeout,
                read_line=sys.stdin.readline,
            )
            emit({"event": "result", "result": result})
        except Exception as error:
            emit(error_event(error, stage))

    try:
        session.detach()
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
