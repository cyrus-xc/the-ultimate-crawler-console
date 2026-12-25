"""Pure-Python Protobuf wire decoder & optional subtitle fetcher for Bilibili Android.

Decodes wire bytes passively captured from tv.danmaku.bili:
- com.bapis.bilibili.app.viewunite.v1.ViewReply (video detail + metrics + tags + desc)
- com.bapis.bilibili.subtitle.SubtitleViewReply / VideoSubtitle (optional subtitle tracks)

Security invariants:
- Subtitle downloads allowlist ONLY *.hdslb.com and *.bilibili.com over HTTPS.
- Zero cookies are ever sent; bounded timeout (8s) and body size (2 MB).
- Signed subtitle_url (auth_key) is NEVER persisted in returned data or raw evidence.
- Space JSON redaction redacts tokens/cookies/query `sign` while EXEMPTING `card.sign` (bio).
"""
from __future__ import annotations

import datetime as dt
import json
import re
import urllib.parse
import urllib.request
from typing import Any, Callable

SUBTITLE_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
SUBTITLE_REFERER = "https://www.bilibili.com/"
DEFAULT_SUBTITLE_HOST_SUFFIXES = ("hdslb.com", "bilibili.com")
DEFAULT_SUBTITLE_TIMEOUT_S = 8.0
DEFAULT_SUBTITLE_MAX_BYTES = 2 * 1024 * 1024

_SECRET_KEY_RE = re.compile(
    r"token|cookie|authorization|session|shield|password|credential|secret|signature|"
    r"access_key|auth_key|sessdata|bili_jct|^sign$|^sid$|^csrf$",
    re.IGNORECASE,
)
_QUERY_SECRET_RE = re.compile(
    r"([?&]|^)([a-z0-9_.-]*(?:token|cookie|authorization|session|shield|password|"
    r"credential|secret|signature|access_key|auth_key|sessdata|bili_jct)[a-z0-9_.-]*|"
    r"sign|sid|csrf)=([^&#\s]*)",
    re.IGNORECASE,
)


def _https_url(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s:
        return None
    if s.startswith("//"):
        return "https:" + s
    if s.startswith("http://"):
        return "https://" + s[len("http://"):]
    return s


def _text_or_none(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    s = value.strip()
    return s if s else None


# ---------------------------------------------------------------------------
# Minimal dependency-free Protobuf wire decoder
# ---------------------------------------------------------------------------

def read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    n = len(buf)
    while pos < n:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift > 70:
            raise ValueError("varint too long")
    raise ValueError("truncated varint")


def decode_proto_fields(buf: bytes) -> dict[int, list[tuple[int, Any]]]:
    fields: dict[int, list[tuple[int, Any]]] = {}
    pos = 0
    n = len(buf)
    while pos < n:
        tag, pos = read_varint(buf, pos)
        field_num = tag >> 3
        wire_type = tag & 0x7
        if field_num == 0:
            raise ValueError("invalid field_num 0")
        if wire_type == 0:
            val, pos = read_varint(buf, pos)
        elif wire_type == 1:
            if pos + 8 > n:
                raise ValueError("truncated fixed64")
            val = int.from_bytes(buf[pos : pos + 8], "little")
            pos += 8
        elif wire_type == 2:
            length, pos = read_varint(buf, pos)
            if pos + length > n:
                raise ValueError("truncated length-delimited field")
            val = buf[pos : pos + length]
            pos += length
        elif wire_type == 5:
            if pos + 4 > n:
                raise ValueError("truncated fixed32")
            val = int.from_bytes(buf[pos : pos + 4], "little")
            pos += 4
        else:
            raise ValueError(f"unsupported wire_type {wire_type}")
        fields.setdefault(field_num, []).append((wire_type, val))
    return fields


def as_str(fields: dict[int, list[tuple[int, Any]]], num: int) -> str | None:
    for wt, v in fields.get(num) or ():
        if wt == 2 and isinstance(v, bytes):
            try:
                return v.decode("utf-8")
            except UnicodeDecodeError:
                return None
    return None


def as_int(fields: dict[int, list[tuple[int, Any]]], num: int) -> int | None:
    for wt, v in fields.get(num) or ():
        if wt == 0 and isinstance(v, int):
            return v
    return None


def as_msg(fields: dict[int, list[tuple[int, Any]]], num: int) -> dict[int, list[tuple[int, Any]]] | None:
    for wt, v in fields.get(num) or ():
        if wt == 2 and isinstance(v, bytes):
            try:
                return decode_proto_fields(v)
            except Exception:
                return None
    return None


def as_msgs(fields: dict[int, list[tuple[int, Any]]], num: int) -> list[dict[int, list[tuple[int, Any]]]]:
    out: list[dict[int, list[tuple[int, Any]]]] = []
    for wt, v in fields.get(num) or ():
        if wt == 2 and isinstance(v, bytes):
            try:
                out.append(decode_proto_fields(v))
            except Exception:
                pass
    return out


def _looks_plain_text(value: str | None) -> bool:
    if not value:
        return False
    # Reject raw embedded protobuf blobs containing control chars like \x01..\x08, \x10..\x1f
    return all(ch in ("\n", "\r", "\t") or ord(ch) >= 32 for ch in value)


def _extract_ugc_intro(sub: dict[int, list[tuple[int, Any]]]) -> tuple[int | None, list[str], list[str]]:
    pubdate = as_int(sub, 7)
    if pubdate is not None and not (1_356_998_400 <= pubdate <= 2_100_000_000):
        pubdate = None

    tags: list[str] = []
    for tm in as_msgs(sub, 1):
        t = _text_or_none(as_str(tm, 2))
        if t and t not in tags:
            tags.append(t)

    desc_parts: list[str] = []
    for dm in as_msgs(sub, 8):
        txt = as_str(dm, 1)
        if txt:
            desc_parts.append(txt)

    if not desc_parts:
        for df in (10, 6, 11, 12):
            candidate = as_str(sub, df)
            if candidate and _looks_plain_text(candidate) and len(candidate.strip()) > 0:
                desc_parts.append(candidate)
                break

    return pubdate, tags, desc_parts


def _find_ugc_introduction(tab: dict[int, list[tuple[int, Any]]]) -> tuple[int | None, list[str], list[str], str | None]:
    # Primary cross-version verified path: tab.1[].2.2[].3
    for tab_mod in as_msgs(tab, 1):
        for intro_tab in as_msgs(tab_mod, 2):
            for mod in as_msgs(intro_tab, 2):
                for ugc in as_msgs(mod, 3):
                    pubdate, tags, desc_parts = _extract_ugc_intro(ugc)
                    if pubdate is not None or tags or desc_parts:
                        return pubdate, tags, desc_parts, "tab.1.2.2.3"

    # Recursive module search fallback so minor layout tweaks across versions never break.
    best: tuple[int | None, list[str], list[str], str | None] = (None, [], [], None)

    def walk(node: dict[int, list[tuple[int, Any]]], depth: int, path: str) -> None:
        nonlocal best
        if depth > 6 or best[0] is not None:
            return
        for fnum, items in sorted(node.items()):
            for wt, val in items:
                if wt != 2 or not isinstance(val, bytes) or len(val) < 2:
                    continue
                try:
                    sub = decode_proto_fields(val)
                except Exception:
                    continue
                sub_path = f"{path}.{fnum}"
                pd = as_int(sub, 7)
                if pd is not None and 1_356_998_400 <= pd <= 2_100_000_000:
                    pubdate, tags, desc_parts = _extract_ugc_intro(sub)
                    if tags or desc_parts or as_msgs(sub, 1) or as_msgs(sub, 8):
                        best = (pubdate, tags, desc_parts, sub_path)
                        return
                walk(sub, depth + 1, sub_path)
                if best[0] is not None:
                    return

    walk(tab, 0, "tab")
    return best


def decode_view_reply(raw: bytes) -> dict[str, Any]:
    """Decode bilibili.app.viewunite.v1.ViewReply wire bytes into bili.py post contract.

    Verified identical across Bilibili 9.18.0 (OnePlus) and 9.25.0+ (Redmi):
      - Arc (field 2): aid=1, cid=2, duration=3, stat=4, bvid=5, cover=8, type_id=9, title=10
      - Stat (2.4): vt=1 (plays=1.1), danmaku=2 (danmaku=2.1), reply=3, fav=4, coin=5, share=6, like=7
      - Owner (field 4): title/name=3, fans_text=4, pub_location=8, face=11, mid=12, fans_num=15
      - UgcIntroduction (tab path 1.2.2.3 / recursive fallback): tags=1[].2, pubdate=7, desc_v2=8[].1
    """
    top = decode_proto_fields(raw)
    arc = as_msg(top, 2) or {}
    owner = as_msg(top, 4) or {}
    tab = as_msg(top, 5) or {}

    aid = as_int(arc, 1)
    cid = as_int(arc, 2)
    duration = as_int(arc, 3)
    bvid = _text_or_none(as_str(arc, 5))
    cover = _https_url(as_str(arc, 8))
    type_id = as_int(arc, 9)
    title = as_str(arc, 10)
    if title is not None:
        title = title.strip()

    # In Protobuf3, zero-valued scalar ints inside a present Stat message are omitted on the wire.
    stat = as_msg(arc, 4)
    if stat is not None:
        vt_msg = as_msg(stat, 1) or {}
        dm_msg = as_msg(stat, 2) or {}
        plays = as_int(vt_msg, 1)
        plays = plays if plays is not None else 0
        danmaku = as_int(dm_msg, 1)
        danmaku = danmaku if danmaku is not None else 0
        comments = as_int(stat, 3)
        comments = comments if comments is not None else 0
        collects = as_int(stat, 4)
        collects = collects if collects is not None else 0
        coins = as_int(stat, 5)
        coins = coins if coins is not None else 0
        shares = as_int(stat, 6)
        shares = shares if shares is not None else 0
        likes = as_int(stat, 7)
        likes = likes if likes is not None else 0
    else:
        plays = danmaku = comments = collects = coins = shares = likes = None

    owner_name = _text_or_none(as_str(owner, 3))
    owner_fans_text = _text_or_none(as_str(owner, 4))
    pub_location = _text_or_none(as_str(owner, 8))
    owner_face = _https_url(as_str(owner, 11))
    owner_mid = as_int(owner, 12)

    pubdate, tags, desc_parts, ugc_intro_path = _find_ugc_introduction(tab)

    # Report map fallback for pub_location / tname / tname_v2.
    tname: str | None = None
    tname_v2: str | None = None
    report_kv: dict[str, str] = {}
    for rep_fnum in (7, 8, 9, 10):
        for entry in as_msgs(top, rep_fnum):
            k = as_str(entry, 1)
            v = as_str(entry, 2)
            if k and v is not None:
                report_kv[k] = v
    if not pub_location and report_kv.get("pub_location"):
        pub_location = _text_or_none(report_kv["pub_location"])
    if report_kv.get("tname"):
        tname = _text_or_none(report_kv["tname"])
    if report_kv.get("tname_v2"):
        tname_v2 = _text_or_none(report_kv["tname_v2"])

    description = "".join(desc_parts).strip() if desc_parts else ""
    published_at: str | None = None
    if pubdate is not None:
        published_at = (
            dt.datetime.fromtimestamp(pubdate, tz=dt.timezone.utc)
            .isoformat()
            .replace("+00:00", "Z")
        )

    platform_post_id = bvid or (f"av{aid}" if aid is not None else None)
    url = (
        f"https://www.bilibili.com/video/{bvid}"
        if bvid
        else (f"https://www.bilibili.com/video/av{aid}" if aid is not None else None)
    )

    return {
        "platform": "bili",
        "platform_post_id": platform_post_id,
        "bvid": bvid,
        "aid": str(aid) if aid is not None else None,
        "title": title,
        "description": description,
        "dynamic": None,
        "tname": tname,
        "tname_v2": tname_v2,
        "tags": tags,
        "pub_location": pub_location,
        "cover_url": cover,
        "published_at": published_at,
        "duration_seconds": duration,
        "author": {
            "user_id": str(owner_mid) if owner_mid is not None else None,
            "nickname": owner_name,
            "avatar_url": owner_face,
        },
        "metrics": {
            "plays": plays,
            "likes": likes,
            "coins": coins,
            "collects": collects,
            "comments": comments,
            "shares": shares,
            "danmaku": danmaku,
        },
        "plays": plays,
        "likes": likes,
        "coins": coins,
        "collects": collects,
        "comments": comments,
        "shares": shares,
        "danmaku": danmaku,
        "subtitles": [],
        "url": url,
        "raw": {
            "endpoint": "/bilibili.app.viewunite.v1.View/View",
            "bvid": bvid,
            "aid": str(aid) if aid is not None else None,
            "cid": str(cid) if cid is not None else None,
            "type_id": type_id,
            "pubdate": pubdate,
            "owner_fans_text": owner_fans_text,
            "ugc_intro_path": ugc_intro_path,
        },
    }


def decode_subtitle_view_reply(raw: bytes) -> list[dict[str, Any]]:
    """Decode SubtitleViewReply (field 1 -> VideoSubtitle -> field 3[]) or VideoSubtitle (field 3[]).

    SubtitleItem wire tags:
      1=id (varint), 2=id_str (str), 3=lan (str), 4=lan_doc (str),
      5=subtitle_url (str), 7=ai_type (varint), 8=lan_doc_brief (str), 10=ai_status (varint)
    """
    top = decode_proto_fields(raw)
    video_sub = as_msg(top, 1)
    if video_sub is not None and 3 in video_sub:
        items = as_msgs(video_sub, 3)
    else:
        items = as_msgs(top, 3)

    tracks: list[dict[str, Any]] = []
    for item in items:
        track_id = as_int(item, 1)
        id_str = _text_or_none(as_str(item, 2)) or (str(track_id) if track_id is not None else None)
        lan = _text_or_none(as_str(item, 3))
        lan_doc = _text_or_none(as_str(item, 4))
        subtitle_url = _text_or_none(as_str(item, 5))
        ai_type = as_int(item, 7) or 0
        lan_doc_brief = _text_or_none(as_str(item, 8))
        ai_status = as_int(item, 10)
        if not lan and not subtitle_url:
            continue
        tracks.append({
            "id": track_id,
            "id_str": id_str,
            "lan": lan,
            "lan_doc": lan_doc,
            "subtitle_url": subtitle_url,
            "ai_type": ai_type,
            "lan_doc_brief": lan_doc_brief,
            "ai_status": ai_status,
        })
    return tracks


# ---------------------------------------------------------------------------
# Optional subtitle track selection, allowlisted fetch, and parsing
# ---------------------------------------------------------------------------

def validate_subtitle_url(
    raw_url: str | None,
    *,
    allowed_suffixes: tuple[str, ...] = DEFAULT_SUBTITLE_HOST_SUFFIXES,
) -> str | None:
    if not isinstance(raw_url, str) or not raw_url.strip():
        return None
    url = _https_url(raw_url)
    if not url:
        return None
    try:
        parsed = urllib.parse.urlsplit(url)
    except Exception:
        return None
    if parsed.scheme != "https":
        return None
    if parsed.username or parsed.password:
        return None
    if parsed.port not in (None, 443):
        return None
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        return None
    if not any(host == suffix or host.endswith("." + suffix) for suffix in allowed_suffixes):
        return None
    return url


def _is_auto_track(track: dict[str, Any]) -> bool:
    lan = str(track.get("lan") or "").strip().lower()
    return lan.startswith("ai-") or bool(track.get("ai_type"))


def pick_best_subtitle_track(
    tracks: list[dict[str, Any]],
    *,
    allowed_suffixes: tuple[str, ...] = DEFAULT_SUBTITLE_HOST_SUFFIXES,
) -> dict[str, Any] | None:
    valid: list[tuple[dict[str, Any], str]] = []
    for t in tracks or ():
        if not isinstance(t, dict):
            continue
        url = validate_subtitle_url(t.get("subtitle_url"), allowed_suffixes=allowed_suffixes)
        if url:
            valid.append((t, url))
    if not valid:
        return None

    def rank(pair: tuple[dict[str, Any], str]) -> tuple[int, int]:
        track = pair[0]
        lan = str(track.get("lan") or "").strip().lower()
        auto = _is_auto_track(track)
        # 1. Human Chinese (prefer zh-cn / zh-hans / zh over zh-hant/zh-tw/zh-hk)
        if lan.startswith("zh") and not auto:
            sub_rank = 0 if lan in ("zh-cn", "zh-hans", "zh") else 1
            return (0, sub_rank)
        # 2. AI Chinese (ai-zh)
        if lan == "ai-zh" or lan.startswith("ai-zh"):
            return (1, 0)
        # 3. Any other zh* track (e.g. zh-CN with ai_type=1)
        if "zh" in lan:
            return (2, 0)
        # 4. Fallback: first available track
        return (3, 0)

    best_idx = min(range(len(valid)), key=lambda i: (*rank(valid[i]), i))
    best_track, safe_url = valid[best_idx]
    return {**best_track, "_safe_url": safe_url}


def parse_subtitle_body(payload: Any, track: dict[str, Any]) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []
    body = payload.get("body")
    if not isinstance(body, list):
        return []
    segments: list[dict[str, Any]] = []
    lines: list[str] = []
    for seg in body:
        if not isinstance(seg, dict):
            continue
        content = seg.get("content")
        if content is None:
            continue
        text = str(content)
        segments.append({
            "start": seg.get("from"),
            "end": seg.get("to"),
            "text": text,
        })
        stripped = text.strip()
        if stripped:
            lines.append(stripped)
    joined = "\n".join(lines).strip()
    if not joined:
        return []
    return [{
        "language": _text_or_none(track.get("lan")),
        "label": _text_or_none(track.get("lan_doc")) or _text_or_none(track.get("lan_doc_brief")),
        "auto": _is_auto_track(track),
        "segments": segments,
        "text": joined,
    }]


class _AllowlistedRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, allowed_suffixes: tuple[str, ...]):
        self.allowed_suffixes = allowed_suffixes

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        safe = validate_subtitle_url(newurl, allowed_suffixes=self.allowed_suffixes)
        if not safe:
            raise urllib.error.URLError("SUBTITLE_REDIRECT_BLOCKED")
        return super().redirect_request(req, fp, code, msg, headers, safe)


def _default_subtitle_fetch(
    url: str,
    *,
    timeout: float,
    max_bytes: int,
    allowed_suffixes: tuple[str, ...],
) -> bytes | None:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": SUBTITLE_UA,
            "Referer": SUBTITLE_REFERER,
            "Accept": "application/json, text/plain, */*",
        },
        method="GET",
    )
    opener = urllib.request.build_opener(_AllowlistedRedirectHandler(allowed_suffixes))
    with opener.open(req, timeout=timeout) as resp:
        status = getattr(resp, "status", 200)
        if status != 200:
            return None
        data = resp.read(max_bytes + 1)
        if len(data) > max_bytes:
            return None
        return data


def fetch_optional_subtitles(
    tracks: list[dict[str, Any]],
    *,
    timeout: float = DEFAULT_SUBTITLE_TIMEOUT_S,
    max_bytes: int = DEFAULT_SUBTITLE_MAX_BYTES,
    allowed_suffixes: tuple[str, ...] = DEFAULT_SUBTITLE_HOST_SUFFIXES,
    fetcher: Callable[[str, float, int], bytes | None] | None = None,
) -> list[dict[str, Any]]:
    """Best-effort download of the preferred subtitle track. Never raises; never persists URLs."""
    try:
        chosen = pick_best_subtitle_track(tracks, allowed_suffixes=allowed_suffixes)
        if not chosen:
            return []
        url = chosen["_safe_url"]
        if fetcher is not None:
            raw = fetcher(url, timeout, max_bytes)
        else:
            raw = _default_subtitle_fetch(
                url,
                timeout=timeout,
                max_bytes=max_bytes,
                allowed_suffixes=allowed_suffixes,
            )
        if not raw or len(raw) > max_bytes:
            return []
        parsed = json.loads(raw.decode("utf-8"))
        return parse_subtitle_body(parsed, chosen)
    except Exception:
        return []


def strip_subtitle_urls(tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return safe, URL-free track metadata (zero auth_key ever retained)."""
    out: list[dict[str, Any]] = []
    for t in tracks or ():
        if not isinstance(t, dict):
            continue
        out.append({
            "lan": t.get("lan"),
            "lan_doc": t.get("lan_doc"),
            "ai_type": t.get("ai_type"),
            "ai_status": t.get("ai_status"),
        })
    return out


# ---------------------------------------------------------------------------
# Defense-in-depth redaction for OkHttp /x/v2/space JSON (exempting card.sign)
# ---------------------------------------------------------------------------

def redact_bili_json(value: Any, *, key: str = "", parent_key: str = "") -> Any:
    is_card_bio = key == "sign" and parent_key == "card"
    if not is_card_bio and key and _SECRET_KEY_RE.search(key):
        return "[REDACTED]"
    if isinstance(value, list):
        return [redact_bili_json(item, key="", parent_key=key) for item in value]
    if isinstance(value, dict):
        return {k: redact_bili_json(v, key=str(k), parent_key=key) for k, v in value.items()}
    if isinstance(value, str):
        if is_card_bio:
            return value
        s = value
        for _ in range(3):
            decoded = urllib.parse.unquote(s)
            if decoded == s:
                break
            s = decoded
        return _QUERY_SECRET_RE.sub(r"\1\2=REDACTED", s)
    return value
