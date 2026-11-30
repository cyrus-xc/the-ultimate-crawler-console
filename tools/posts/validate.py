"""Code-side checks every draft must pass, whoever wrote it."""
import re

from .common import posts_root, slug

BANNED_WORDS = [
    # contact / off-platform
    '微信', '威信', '薇信', 'vx', 'wx', 'v信', '加v', '加我', '私信我', '私我', '扫码', '二维码', 'qq', '电话', '手机号',
    '公众号', '链接', '网址', '主页链接',
    # selling / marketing
    '价格', '多少钱', '优惠', '折扣', '打折', '团购', '下单', '购买', '秒杀', '限时', '抢购', '包邮', '代购', '推广', '广告位',
    '合作', '赞助', '福利', '抽奖', '免费送', '领取', '返现', '种草', '拔草', '探店', '必吃', '必买', '安利',
    # absolute claims (广告法)
    '最好吃', '最便宜', '全网最', '第一名', '顶级', '国家级', '史上最', '绝对',
]
_BANNED_RE = re.compile('|'.join(re.escape(w) for w in BANNED_WORDS), re.I)
_PATTERNS = [
    ('link', re.compile(r'https?://|www\.|\.com\b|\.cn\b|\.net\b', re.I)),
    ('phone', re.compile(r'1[3-9]\d{9}|\d{3,4}[- ]\d{7,8}')),
    ('price', re.compile(r'[¥￥$]\s*\d|\d+(?:\.\d+)?\s*(?:元|块钱|块|rmb|RMB|刀)')),
    ('handle', re.compile(r'@\S')),
]
FAMOUS = ['生活不止眼前的苟且', '世界那么大', '人生若只如初见', '面朝大海，春暖花开', '车马很慢', '你若安好便是晴天',
          '愿你出走半生', '生活明朗，万物可爱', '山有木兮', '海内存知己', '人间值得', '凡是过往，皆为序章']

LIMITS = {'quote': (10, 48), 'caption': (100, 300), 'title': (4, 20), 'tags': (3, 5), 'tag': (2, 15)}
SIMILAR = {'quote': 0.45, 'caption': 0.5}


def _len(s):
    return len(re.sub(r'\s', '', s or ''))


def bigrams(s):
    s = re.sub(r'[\s\W_]+', '', s or '')
    return {s[i:i + 2] for i in range(len(s) - 1)} or ({s} if s else set())


def similarity(a, b):
    x, y = bigrams(a), bigrams(b)
    return len(x & y) / len(x | y) if x and y else 0.0


def clean_tags(tags):
    out = []
    for t in tags or []:
        t = re.sub(r'^[#＃]+', '', str(t)).strip().strip('#＃').strip()
        if t and t not in out:
            out.append(t)
    return out


def check(draft, history=(), theme_ids=None):
    """Return a list of problems (empty = ok). `history` = earlier drafts, newest last."""
    errors = []
    for field in ('title', 'quote', 'caption'):
        v = draft.get(field)
        if not isinstance(v, str) or not v.strip():
            errors.append(f'{field}: missing')
            continue
        lo, hi = LIMITS[field]
        if not lo <= _len(v) <= hi:
            errors.append(f'{field}: length {_len(v)} not in {lo}-{hi}')
    tags = clean_tags(draft.get('tags'))
    lo, hi = LIMITS['tags']
    if not lo <= len(tags) <= hi:
        errors.append(f'tags: {len(tags)} not in {lo}-{hi}')
    for t in tags:
        if not LIMITS['tag'][0] <= _len(t) <= LIMITS['tag'][1]:
            errors.append(f'tag "{t}": bad length')
    if theme_ids is not None and draft.get('theme') not in theme_ids:
        errors.append(f'theme: {draft.get("theme")!r} not one of {sorted(theme_ids)}')
    text = '\n'.join(str(draft.get(k) or '') for k in ('title', 'quote', 'caption')) + '\n' + ' '.join(tags)
    for m in sorted({m.group(0).lower() for m in _BANNED_RE.finditer(text)}):
        errors.append(f'banned word: {m}')
    for name, rx in _PATTERNS:
        if rx.search(text):
            errors.append(f'banned pattern: {name}')
    for f in FAMOUS:
        if f in text:
            errors.append(f'famous quote: {f}')
    for old in list(history)[-30:]:
        for field, limit in SIMILAR.items():
            s = similarity(draft.get(field, ''), old.get(field, ''))
            if s >= limit:
                errors.append(f'{field}: {s:.2f} similar to {old.get("id")}')
    return errors


class History:
    """Every proposed draft per account, one JSON line each (newest last)."""
    def __init__(self, account, root=None):
        self.path = (root or posts_root()) / 'history' / f'{slug(account)}.jsonl'

    def load(self, limit=30):
        import json
        try:
            lines = self.path.read_text(encoding='utf-8').splitlines()
        except OSError:
            return []
        out = []
        for line in lines[-limit:]:
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
        return out

    def add(self, entry):
        import json
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open('a', encoding='utf-8') as f:
            f.write(json.dumps(entry, ensure_ascii=False) + '\n')
