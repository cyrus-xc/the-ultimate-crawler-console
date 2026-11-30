"""Free-license China scenery from Wikimedia Commons (CC0 / public domain / plain CC BY only).

Share-alike, non-commercial and no-derivatives licenses are refused: the photo
is restyled, so SA would bind the whole post and ND forbids it outright.
"""
import html
import io
import json
import random
import re
import urllib.parse
import urllib.request

API = 'https://commons.wikimedia.org/w/api.php'
UA = 'uc-posts/0.1 (personal non-commercial scenery fetcher; python-urllib)'
MIN_YEAR = 1995
_CC_BY = re.compile(r'^cc[ -]by[ -]?(\d(\.\d)?)?$', re.I)


class NoScenery(Exception):
    pass


def license_ok(short_name):
    s = (short_name or '').strip()
    low = s.lower()
    tokens = set(re.split(r'[^a-z0-9.]+', low))
    if not s or tokens & {'sa', 'nc', 'nd', 'gfdl', 'fair'}:
        return None
    if low.startswith('cc0') or low.startswith('public domain') or low in ('pd', 'pdm', 'no restrictions'):
        return 'pd' if not low.startswith('cc0') else 'cc0'
    if _CC_BY.match(s):
        return 'cc-by'
    return None


def strip_html(s):
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', '', s or ''))).strip()


def http_get(url, timeout=30):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def search(query, get=http_get, limit=30):
    params = {'action': 'query', 'format': 'json', 'generator': 'search', 'gsrnamespace': 6,
              'gsrsearch': f'{query} filetype:bitmap', 'gsrlimit': limit,
              'prop': 'imageinfo', 'iiprop': 'url|extmetadata|size|mime', 'iiurlwidth': 1600}
    data = json.loads(get(API + '?' + urllib.parse.urlencode(params)))
    out = []
    for page in (data.get('query', {}).get('pages') or {}).values():
        info = (page.get('imageinfo') or [{}])[0]
        meta = info.get('extmetadata') or {}
        val = lambda k: (meta.get(k) or {}).get('value', '')
        kind = license_ok(val('LicenseShortName'))
        if not kind or info.get('mime') not in ('image/jpeg', 'image/png'):
            continue
        if strip_html(val('Restrictions')) or info.get('width', 0) < 1200 or info.get('height', 0) < 800:
            continue
        year = re.search(r'(?<!\d)(1[89]\d\d|20\d\d)(?!\d)', strip_html(val('DateTimeOriginal')))
        if year and int(year.group(1)) < MIN_YEAR:  # old scans and postcards stylize badly
            continue
        out.append({'title': page.get('title'), 'page_url': info.get('descriptionurl'),
                    'image_url': info.get('thumburl') or info.get('url'),
                    'license': strip_html(val('LicenseShortName')), 'license_kind': kind,
                    'license_url': val('LicenseUrl') or None,
                    'author': strip_html(val('Artist'))[:120] or 'unknown',
                    'width': info.get('width'), 'height': info.get('height')})
    return out


def credit_line(meta):
    """On-image credit; CC BY needs one, CC0/PD do not."""
    if meta['license_kind'] != 'cc-by':
        return None
    return f"Photo: {meta['author'][:40]} / {meta['license']} / Wikimedia Commons (modified)"


MIN_SATURATION = 45  # 0-255; old monochrome / sepia scans stylize badly


def colorful(img):
    from PIL import ImageStat
    small = img.convert('RGB').resize((64, 64))
    return ImageStat.Stat(small.convert('HSV')).mean[1] >= MIN_SATURATION


def pick(persona, used_titles=(), get=http_get, rng=None, tries=3):
    """(PIL image, metadata) for a persona scenery query, never reusing a title."""
    from PIL import Image
    rng = rng or random.Random()
    queries = list(persona.get('scenery_queries') or [])
    rng.shuffle(queries)
    used = set(used_titles)
    last = 'no results'
    for q in queries[:tries]:
        try:
            found = [x for x in search(q, get) if x['title'] not in used]
        except (OSError, ValueError) as e:
            last = e
            continue
        rng.shuffle(found)
        for item in found[:5]:
            try:
                img = Image.open(io.BytesIO(get(item['image_url'])))
                img.load()
            except (OSError, ValueError) as e:
                last = e
                continue
            if not colorful(img):
                last = f'{item["title"]}: monochrome'
                continue
            item['query'] = q
            return img, item
    raise NoScenery(f'no usable free-license photo ({last})')
