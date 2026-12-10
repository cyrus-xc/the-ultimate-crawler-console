"""Qwen 3.8FN Vision quality check for generated XHS post drafts (Phase B1a).

Inspects the rendered image before proposing to Feishu:
- Text overlay readability (no clipping/garbled characters)
- No accidental phone numbers, WeChat IDs, QR codes, or watermarks
- Clean visual quality and tone fit with persona

Always fail-soft: when ENABLE_LLM_NETWORK=0 or the local proxy is down, returns
{'ok': True, 'skipped': True, ...} so offline tests and fallback drafting never break.
"""
import base64
import json
import mimetypes
import os
import re
import urllib.error
import urllib.request
from pathlib import Path

from . import text as post_text

MAX_IMAGE_BYTES = 4 * 1024 * 1024

VISION_SYSTEM = (
    'You are a strict visual QA reviewer for Xiaohongshu post drafts before human Feishu approval. '
    'Inspect the attached image and draft metadata. Check: '
    '(1) overlay text is legible, unclipped, not garbled; '
    '(2) no phone numbers, WeChat IDs, QR codes, third-party watermarks, or commercial ads; '
    '(3) image is not blank, corrupted, or severely mismatched with the caption. '
    'Reply ONLY with JSON: {"ok": boolean, "score": 1-5, "issues": [string], "summary": "concise English <=120 chars"}.'
)


def _encode_image(image_path):
    p = Path(image_path)
    if not p.is_file():
        return None
    raw = p.read_bytes()
    if not raw or len(raw) > MAX_IMAGE_BYTES:
        return None
    mime = mimetypes.guess_type(str(p))[0] or 'image/jpeg'
    return f'data:{mime};base64,{base64.b64encode(raw).decode("ascii")}'


def _parse_review(raw_text):
    cleaned = re.sub(r'<think>.*?</think>', '', raw_text or '', flags=re.S)
    m = re.search(r'\{.*\}', cleaned, re.S)
    if not m:
        raise ValueError('no JSON object')
    data = json.loads(m.group(0))
    ok = bool(data.get('ok', True))
    score = data.get('score')
    if not isinstance(score, (int, float)) or isinstance(score, bool):
        score = 4 if ok else 2
    score = max(1, min(5, int(round(score))))
    issues = [str(x).strip()[:120] for x in (data.get('issues') or []) if str(x).strip()][:5]
    summary = str(data.get('summary') or '').strip()[:160]
    return {'ok': ok, 'score': score, 'issues': issues, 'summary': summary, 'skipped': False}


def vision_chat(messages, cfg=None, timeout=45):
    if os.environ.get('ENABLE_LLM_NETWORK') == '0':
        raise post_text.LLMUnavailable('ENABLE_LLM_NETWORK=0')
    cfg = cfg or post_text.llm_config()
    base = cfg['base_url'] if cfg['base_url'].endswith('/v1') else cfg['base_url'] + '/v1'
    body = json.dumps({
        'model': cfg['model'],
        'messages': messages,
        'temperature': 0.1,
        'max_tokens': 300,
        'reasoning_effort': cfg.get('reasoning_effort') or 'none',
    }).encode('utf-8')
    req = urllib.request.Request(base + '/chat/completions', body, {'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.load(r)
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise post_text.LLMUnavailable(str(e)) from e
    try:
        return data['choices'][0]['message']['content']
    except (KeyError, IndexError, TypeError) as e:
        raise post_text.LLMUnavailable('bad vision response') from e


def review_image(image_path, draft, persona, *, chat_fn=None, cfg=None):
    """Run Qwen 3.8FN Vision QA on a rendered draft image. Fail-soft on offline/errors."""
    if os.environ.get('ENABLE_LLM_NETWORK') == '0' and chat_fn is None:
        return {'ok': True, 'skipped': True, 'reason': 'ENABLE_LLM_NETWORK=0'}
    data_url = _encode_image(image_path)
    if not data_url:
        return {'ok': True, 'skipped': True, 'reason': 'IMAGE_UNREADABLE'}
    meta = {
        'persona': (persona or {}).get('name'),
        'theme': (draft or {}).get('theme'),
        'title': (draft or {}).get('title'),
        'quote': (draft or {}).get('quote'),
        'caption_preview': str((draft or {}).get('caption') or '')[:220],
    }
    messages = [
        {'role': 'system', 'content': VISION_SYSTEM},
        {'role': 'user', 'content': [
            {'type': 'text', 'text': json.dumps(meta, ensure_ascii=False)},
            {'type': 'image_url', 'image_url': {'url': data_url}},
        ]},
    ]
    fn = chat_fn or (lambda msgs: vision_chat(msgs, cfg=cfg))
    try:
        raw = fn(messages)
        return _parse_review(raw)
    except (post_text.LLMUnavailable, ValueError, KeyError, TypeError) as e:
        return {'ok': True, 'skipped': True, 'reason': str(e)[:120]}


def format_badge(review):
    if not isinstance(review, dict) or review.get('skipped'):
        return ''
    if review.get('ok'):
        return f" · vision:ok({review.get('score', 4)}/5)"
    issues = '; '.join((review.get('issues') or [])[:2]) or review.get('summary') or 'check image'
    return f" · vision:warn({issues[:80]})"

