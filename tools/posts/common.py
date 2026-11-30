"""Shared paths, persona loading and small helpers for the post-draft pipeline."""
import json
import os
import re
from datetime import timezone, timedelta
from pathlib import Path

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo('Asia/Shanghai')
except Exception:  # no tzdata: Shanghai has no DST, a fixed offset is exact
    TZ = timezone(timedelta(hours=8))

REPO = Path(__file__).resolve().parents[2]
PERSONA_DIR = REPO / 'config' / 'personas'


def posts_root():
    return Path(os.environ.get('XHS_POSTS_ROOT') or Path.home() / 'xhs-posts')


def slug(account):
    return re.sub(r'[^A-Za-z0-9_-]+', '_', account)


def load_personas(directory=None):
    out = {}
    for f in sorted(Path(directory or PERSONA_DIR).glob('*.json')):
        p = json.loads(f.read_text(encoding='utf-8'))
        out[p['account']] = p
    return out


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return default


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    tmp.replace(path)
