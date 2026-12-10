"""Draft text: the local model (OpenAI-compatible proxy) first, persona fallback bank when it is down.

generate() returns (draft, source) or (None, reason). A model draft that fails
validation is retried once with the problems fed back; a second failure skips
the post (no fallback: the model is up, the idea was just bad).
"""
import json
import os
import random
import re
import urllib.error
import urllib.request

from pathlib import Path

from . import validate
from .themes import context

MODEL_URL = 'http://127.0.0.1:18199'  # the local model proxy: whatever model hpc serves


class LLMUnavailable(Exception):
    pass


def llm_config():
    # No reasoning by default: the qwen3.8 served on 12-04 thinks ~1200 tokens
    # unasked, so a 1200-token draft came back empty.
    return {'base_url': (os.environ.get('LOCAL_LLM_URL') or MODEL_URL).rstrip('/'), 'model': 'local',
            'reasoning_effort': os.environ.get('LOCAL_LLM_REASONING') or 'none'}


def chat(messages, cfg=None, timeout=180):
    """One chat completion; raises LLMUnavailable when the server cannot answer."""
    if os.environ.get('ENABLE_LLM_NETWORK') == '0':
        raise LLMUnavailable('ENABLE_LLM_NETWORK=0')
    cfg = cfg or llm_config()
    base = cfg['base_url'] if cfg['base_url'].endswith('/v1') else cfg['base_url'] + '/v1'
    body = json.dumps({'model': cfg['model'], 'messages': messages, 'temperature': 0.9,
                       'max_tokens': 1200, 'reasoning_effort': cfg.get('reasoning_effort') or 'none'}).encode()
    req = urllib.request.Request(base + '/chat/completions', body, {'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.load(r)
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise LLMUnavailable(str(e)) from e
    try:
        return data['choices'][0]['message']['content']
    except (KeyError, IndexError, TypeError) as e:
        raise LLMUnavailable('bad response shape') from e


def parse_json(text):
    text = re.sub(r'<think>.*?</think>', '', text or '', flags=re.S)
    m = re.search(r'\{.*\}', text, re.S)
    if not m:
        raise ValueError('no JSON object')
    return json.loads(m.group(0))


SYSTEM = """你是一个小红书普通用户，正在为自己的账号写一篇笔记。只输出一个 JSON 对象，不要任何解释或 markdown。
JSON 字段：
{"theme": 从给定候选里选一个 id,
 "title": 4-20 个字的标题,
 "quote": 10-48 个字的一句原创短句（会印在图片上）,
 "caption": 100-300 个字的正文,
 "tags": 3-5 个话题词（不带#号）}
硬性规则：
- quote 必须是你自己写的原创句子，不能引用或改写名人名言、歌词、影视台词、网络流行金句。
- 写给上班族看：生活、工作、人际关系里真实的小情绪，能让人共鸣，不说教，不鸡汤。
- 严禁出现：微信/vx/QQ/电话/手机号/链接/网址/@某人/价格/金额/优惠/团购/下单/探店/合作/广告/推广/“最好吃”“第一”之类的极限词。
- 不写具体店名、地址、品牌名；不提真实公司和真实人名。
- 不要显得像营销号，不要号召“关注我”“点赞收藏”。"""


_HINT_FORBID = re.compile(r'(微信|vx|v信|QQ|电话|手机号|http|www\.|广告|推广|团购|优惠|下单|价格|金额)', re.I)


def load_post_performance_hint(hint_path=None):
    """Optional Q3 content feedback hint from XHS_PERFORMANCE_HINTS_FILE or shared posts root."""
    raw_path = hint_path or os.environ.get('XHS_PERFORMANCE_HINTS_FILE')
    if not raw_path:
        if os.environ.get('PYTEST_CURRENT_TEST') or os.environ.get('CRAWLER_FIX_SANDBOX'):
            return None
        from .common import posts_root
        candidate = posts_root() / 'performance-hints.json'
        if not candidate.exists():
            return None
        raw_path = str(candidate)
    try:
        data = json.loads(Path(raw_path).read_text(encoding='utf-8'))
        hint = str(data.get('post_hint') or '').strip()
        if not hint or _HINT_FORBID.search(hint):
            return None
        return hint[:180]
    except Exception:
        return None


def build_messages(persona, theme_ids, day, food_angle, recent, problems=None, performance_hint=None):
    themes = {t['id']: t['label'] for t in persona['themes']}
    v = persona['voice']
    ctx = context(day)
    when = f"{ctx['date']}，{ctx['weekday']}，{ctx['season']}"
    if ctx['holiday']:
        when += f"，{ctx['holiday']}{'当天' if ctx['holiday_in_days'] == 0 else '前后'}（可以轻轻带到，不必硬套）"
    user = [
        f"你是{persona['name']}，{persona['age']}岁，住{persona['area']}，职业：{persona['job']}。喜欢：{'、'.join(persona['interests'])}。",
        f"说话风格：{v['tone']}。",
        '写作习惯：\n- ' + '\n- '.join(v['rules']),
        f"避免：{'、'.join(v.get('avoid', []))}。",
        f"发布时间：{when}。",
        '主题候选（选一个，theme 填 id）：' + '；'.join(f'{t}={themes[t]}' for t in theme_ids),
        ('这一篇可以自然地带一点吃饭/小馆子/甜品的生活感（不写店名和价格）。' if food_angle else
         '这一篇不要写吃的，专注在情绪和生活本身。'),
    ]
    if recent:
        user.append('最近发过的句子（不要重复相似的意思和句式）：\n- ' + '\n- '.join(r['quote'] for r in recent[-10:] if r.get('quote')))
    perf_hint = performance_hint if performance_hint is not None else load_post_performance_hint()
    if perf_hint and not _HINT_FORBID.search(perf_hint):
        user.append(f'近期互动反馈（仅作语气与选题参考，严格遵守上述所有禁令）：{perf_hint}')
    if problems:
        user.append('上一版没有通过检查，问题：' + '；'.join(problems) + '。请重写并全部修正。')
    return [{'role': 'system', 'content': SYSTEM}, {'role': 'user', 'content': '\n'.join(user)}]


def normalize(raw):
    d = {k: raw.get(k) for k in ('theme', 'title', 'quote', 'caption', 'tags')}
    for k in ('title', 'quote', 'caption'):
        if isinstance(d[k], str):
            d[k] = d[k].strip().strip('"“”')
    d['tags'] = validate.clean_tags(d['tags'] if isinstance(d['tags'], list) else [])
    return d


def from_model(persona, theme_ids, day, food_angle, history, chat_fn=chat):
    problems = None
    for attempt in (1, 2):
        try:
            draft = normalize(parse_json(chat_fn(build_messages(persona, theme_ids, day, food_angle, history, problems))))
        except LLMUnavailable:
            raise
        except (ValueError, AttributeError) as e:
            problems = [f'输出不是合法 JSON: {e}']
            continue
        problems = validate.check(draft, history, set(theme_ids))
        if not problems:
            return draft, {'attempts': attempt}
    return None, {'attempts': 2, 'problems': problems}


def from_fallback(persona, history, theme_ids, rng=None):
    """A hand-written persona draft not used before (theme candidates first)."""
    rng = rng or random.Random()
    used = {h.get('quote') for h in history}
    pool = [f for f in persona.get('fallback', []) if f['quote'] not in used]
    rng.shuffle(pool)
    pool.sort(key=lambda f: theme_ids.index(f['theme']) if f['theme'] in theme_ids else len(theme_ids))
    for f in pool:
        draft = normalize(f)
        if not validate.check(draft, history, {t['id'] for t in persona['themes']}):
            return draft
    return None


def generate(persona, theme_ids, day, history, rng=None, chat_fn=chat, allow_fallback=True):
    rng = rng or random.Random()
    food_angle = rng.random() < persona.get('posting', {}).get('food_angle_prob', 0.3)
    try:
        draft, info = from_model(persona, theme_ids, day, food_angle, history, chat_fn)
        if draft:
            return draft, {'source': 'deepseek', 'food_angle': food_angle, **info}
        return None, {'source': 'deepseek', 'skipped': 'validation failed twice', **info}
    except LLMUnavailable as e:
        if not allow_fallback:
            return None, {'source': 'deepseek', 'skipped': f'llm unavailable: {e}'}
        draft = from_fallback(persona, history, theme_ids, rng)
        if draft:
            return draft, {'source': 'fallback', 'llm_error': str(e)[:200]}
        return None, {'source': 'fallback', 'skipped': 'fallback bank exhausted', 'llm_error': str(e)[:200]}
