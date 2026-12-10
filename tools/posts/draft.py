"""One post draft end to end: theme -> text -> image -> files -> history -> proposal."""
import random
import secrets
from datetime import datetime

from . import cards, scenery, stylize, text, themes, vision
from .client import ServiceError
from .common import TZ, posts_root, slug, write_json
from .schedule import logical_day
from .validate import History

WEEKDAY = '一二三四五六日'


def choose_image_kind(persona, history, rng):
    mix = persona.get('image_mix', {'card': 0.5, 'scenery': 0.5})
    kinds = list(mix)
    weights = [mix[k] for k in kinds]
    last = [h.get('image_kind') for h in history[-2:]]
    if len(last) == 2 and last[0] == last[1] and last[0] in kinds and len(kinds) > 1:  # no three in a row
        weights[kinds.index(last[0])] = 0
    return rng.choices(kinds, weights=weights)[0]


def make_draft(persona, when=None, *, root=None, rng=None, chat_fn=text.chat, http_get=scenery.http_get,
               use_comfy=True, image_kind=None, client=None, vision_fn=vision.review_image):
    rng = rng or random.Random()
    root = root or posts_root()
    when = (when or datetime.now(TZ)).astimezone(TZ)
    account = persona['account']
    hist = History(account, root)
    history = hist.load(30)
    day = logical_day(when)
    theme_ids = themes.candidates(persona, history, day, rng)
    draft, info = text.generate(persona, theme_ids, day, history, rng, chat_fn)
    if not draft:
        return {'account': account, 'skipped': info.get('skipped'), 'text': info}

    draft_id = datetime.now(TZ).strftime('%Y%m%d-%H%M%S-') + secrets.token_hex(2)
    out = root / 'drafts' / slug(account) / draft_id
    out.mkdir(parents=True, exist_ok=True)
    footer = f"{persona['card']['label']} · {day.month:02d}.{day.day:02d} 周{WEEKDAY[day.weekday()]}"
    seed = rng.randrange(2**31)
    kind = image_kind or choose_image_kind(persona, history, rng)
    image = {'kind': kind}
    image_path = out / 'image_1.jpg'
    if kind == 'scenery':
        try:
            used = [h.get('scenery_title') for h in history if h.get('scenery_title')]
            photo, meta = scenery.pick(persona, used, http_get, rng)
            photo.convert('RGB').save(out / 'source.jpg', quality=92)
            styled, how = stylize.stylize(photo, seed, use_comfy=use_comfy)
            styled.save(out / 'styled.jpg', quality=92)
            credit = scenery.credit_line(meta)
            cards.overlay_quote(styled, draft['quote'], persona, footer, image_path, credit)
            image.update(source=meta, stylize=how, credit=credit)
        except scenery.NoScenery as e:
            image = {'kind': 'card', 'scenery_fallback_reason': str(e)[:200]}
    if image['kind'] == 'card':
        cards.render_card(draft['quote'], persona, footer, image_path, seed)

    payload = {'title': draft['title'], 'content': draft['caption'], 'tags': draft['tags'],
               'images': [str(image_path)], 'persona': persona['name'], 'theme': draft['theme'],
               'quote': draft['quote'], 'not_before': when.isoformat(), 'draft_id': draft_id,
               'text_source': info['source']}
    meta = {'id': draft_id, 'account': account, 'created': datetime.now(TZ).isoformat(), 'post_at': when.isoformat(),
            'theme_candidates': theme_ids, 'text': info, 'image': image, 'payload': payload, 'proposal': None}
    entry = {'id': draft_id, 'at': meta['created'], 'theme': draft['theme'], 'title': draft['title'],
             'quote': draft['quote'], 'caption': draft['caption'], 'tags': draft['tags'],
             'image_kind': image['kind'], 'scenery_title': (image.get('source') or {}).get('title'),
             'text_source': info['source']}
    vrev = vision_fn(image_path, draft, persona) if callable(vision_fn) else {'ok': True, 'skipped': True}
    meta['vision_review'] = vrev
    note = f"{persona['name']} · {draft['theme']} · text:{info['source']} · image:{image['kind']}{vision.format_badge(vrev)}"
    meta['note'] = note
    if client is not None:
        try:
            meta['proposal'] = {'ok': True, 'activity': client.propose_post(account, payload, note)}
        except ServiceError as e:
            meta['proposal'] = {'ok': False, 'code': e.code, 'status': e.status}
    write_json(out / 'meta.json', meta)
    hist.add(entry)
    return meta
