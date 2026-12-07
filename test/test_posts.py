"""Post-draft pipeline (tools/posts). No network: DeepSeek, Wikimedia, ComfyUI and the service are stubbed."""
import io
import json
import os
import random
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tools.posts import schedule, scenery, text, themes, validate  # noqa: E402
from tools.posts.client import Client, ServiceError  # noqa: E402
from tools.posts.common import TZ, load_personas  # noqa: E402

try:
    import PIL  # noqa: F401
    HAVE_PIL = True
except ImportError:  # the shared .venv has no Pillow; run with system python3 for image tests
    HAVE_PIL = False

PERSONAS = load_personas()
WEB, REDMI, GM = 'web:xhs:default', 'android:7e9c701e', 'android:c7dee0b3'


def in_active(persona, dt):
    h = dt.hour + dt.minute / 60
    for a, b in persona['active_hours']:
        if a <= h < b or (b > 24 and h < b - 24):
            return True
    return False


class StubServer:
    """Tiny HTTP server; `routes` maps (method, path-prefix) -> fn(handler, body) -> (status, bytes, ctype)."""
    def __init__(self, routes):
        self.routes, self.seen = routes, []
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _go(self):
                n = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(n) if n else b''
                outer.seen.append((self.command, self.path, dict(self.headers), body))
                for (m, prefix), fn in outer.routes.items():
                    if m == self.command and self.path.startswith(prefix):
                        status, data, ctype = fn(self, body)
                        break
                else:
                    status, data, ctype = 404, b'{"error":{"code":"NOT_FOUND"}}', 'application/json'
                self.send_response(status)
                self.send_header('Content-Type', ctype)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            do_GET = do_POST = _go

        self.httpd = HTTPServer(('127.0.0.1', 0), H)
        self.url = f'http://127.0.0.1:{self.httpd.server_port}'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def js(v, status=200):
    return lambda h, b: (status, json.dumps(v).encode(), 'application/json')


class PersonaTest(unittest.TestCase):
    def test_three_personas_from_contract(self):
        self.assertEqual(set(PERSONAS), {WEB, REDMI, GM})
        for p in PERSONAS.values():
            for key in ('voice', 'themes', 'active_hours', 'card', 'posting', 'fallback', 'scenery_queries'):
                self.assertIn(key, p, p['account'])
            self.assertEqual((p['posting']['min_days'], p['posting']['max_days']), (3, 7))

    def test_every_fallback_draft_passes_validation(self):
        for p in PERSONAS.values():
            ids = {t['id'] for t in p['themes']}
            for f in p['fallback']:
                self.assertEqual(validate.check(text.normalize(f), [], ids), [], f['quote'])


class ScheduleTest(unittest.TestCase):
    def test_draws_3_to_7_days_inside_active_hours(self):
        last = datetime(2026, 12, 1, 20, 0, tzinfo=TZ)
        for acc, p in PERSONAS.items():
            seen = set()
            for seed in range(300):
                nxt = schedule.draw_next(p, last, (), random.Random(seed), now=last)
                gap = (schedule.logical_day(nxt) - schedule.logical_day(last)).days
                self.assertTrue(3 <= gap <= 7, (acc, nxt))
                self.assertTrue(in_active(p, nxt), (acc, nxt))
                seen.add(gap)
            self.assertEqual(seen, {3, 4, 5, 6, 7}, acc)  # really random, not a fixed interval

    def test_after_midnight_window_counts_as_the_evening_before(self):
        p = PERSONAS[REDMI]
        late = [schedule.draw_next(p, datetime(2026, 12, 1, 22, tzinfo=TZ), (), random.Random(s),
                                   now=datetime(2026, 12, 1, 22, tzinfo=TZ)) for s in range(400)]
        self.assertTrue(any(d.hour == 0 for d in late))

    def test_avoids_days_other_accounts_hold(self):
        p = PERSONAS[WEB]
        last = datetime(2026, 12, 1, 20, tzinfo=TZ)
        base = schedule.logical_day(last)
        taken = {base + timedelta(days=d) for d in (3, 4, 5, 6)}
        for seed in range(50):
            nxt = schedule.draw_next(p, last, taken, random.Random(seed), now=last)
            self.assertEqual(schedule.logical_day(nxt), base + timedelta(days=7))
        taken.add(base + timedelta(days=7))  # nothing free: still posts
        self.assertIsNotNone(schedule.draw_next(p, last, taken, random.Random(1), now=last))

    def test_redraw_after_post_and_due(self):
        with tempfile.TemporaryDirectory() as d:
            now = [datetime(2026, 12, 1, 10, tzinfo=TZ)]
            s = Schedule(PERSONAS, Path(d) / 's.json', random.Random(3), lambda: now[0])
            first = {a: s.next_at(a) for a in PERSONAS}
            self.assertEqual(len({schedule.logical_day(v) for v in first.values()}), 3)  # three different days
            self.assertEqual(s.due(), [])
            now[0] = datetime.fromisoformat(s.state[WEB]['draft_at']) + timedelta(minutes=1)
            self.assertIn(WEB, s.due())
            s.mark_drafted(WEB, 'x')
            self.assertNotIn(WEB, s.due())
            posted = first[WEB]
            nxt = datetime.fromisoformat(s.record_post(WEB, posted)['next_at'])
            self.assertTrue(3 <= (schedule.logical_day(nxt) - schedule.logical_day(posted)).days <= 7)
            self.assertIsNone(s.state[WEB]['drafted_id'])
            self.assertEqual(Schedule(PERSONAS, Path(d) / 's.json').state[WEB]['next_at'], nxt.isoformat())


Schedule = schedule.Schedule


class ValidateTest(unittest.TestCase):
    base = {'theme': 'growth', 'title': '今天的小感悟', 'quote': '把今天过好，就是对明天最好的准备。',
            'caption': '今天下班走了一段路，' * 12, 'tags': ['职场', '成长', '生活感']}

    def test_ok(self):
        self.assertEqual(validate.check(self.base, [], {'growth'}), [])

    def test_banned_and_patterns(self):
        for bad, why in [('加我微信聊', 'banned word'), ('打电话13812345678', 'phone'), ('人均88元', 'price'),
                         ('看 https://x.cn', 'link'), ('团购很划算', 'banned word'), ('全网最便宜', 'banned word'),
                         ('vx私聊', 'banned word'), ('￥39一份', 'price')]:
            d = dict(self.base, caption=self.base['caption'] + bad)
            errs = validate.check(d, [], {'growth'})
            self.assertTrue(any(why in e for e in errs), (bad, errs))

    def test_lengths_tags_theme(self):
        self.assertTrue(validate.check(dict(self.base, caption='太短了'), [], {'growth'}))
        self.assertTrue(validate.check(dict(self.base, caption='长' * 301), [], {'growth'}))
        self.assertTrue(validate.check(dict(self.base, tags=['一', '二']), [], {'growth'}))
        self.assertTrue(validate.check(dict(self.base, theme='other'), [], {'growth'}))

    def test_similar_to_history(self):
        old = dict(self.base, id='old', caption='完全不一样的一段正文，' * 12)
        new = dict(self.base, quote='把今天过好，就是对明天最好的准备啊。')
        self.assertTrue(any('similar' in e for e in validate.check(new, [old], {'growth'})))
        self.assertEqual(validate.check(new, [dict(old, quote='风很大，我想去海边看看日落。')], {'growth'}), [])

    def test_history_store(self):
        with tempfile.TemporaryDirectory() as d:
            h = validate.History(WEB, Path(d))
            for i in range(35):
                h.add({'id': i})
            self.assertEqual([e['id'] for e in h.load()], list(range(5, 35)))


class ThemeTest(unittest.TestCase):
    def test_rotation_never_repeats_last_theme_first(self):
        p = PERSONAS[GM]
        hist = []
        for i in range(30):
            ids = themes.candidates(p, hist, datetime(2026, 12, 1).date() + timedelta(days=i * 4), random.Random(i))
            if hist:
                self.assertNotEqual(ids[0], hist[-1]['theme'])
            hist.append({'theme': ids[0]})
        self.assertEqual({h['theme'] for h in hist}, {t['id'] for t in p['themes']})

    def test_holiday_context(self):
        ctx = themes.context(datetime(2026, 9, 24).date())
        self.assertEqual((ctx['holiday'], ctx['season']), ('中秋节', '秋天'))
        self.assertIsNone(themes.context(datetime(2026, 7, 14).date())['holiday'])


GOOD = {'theme': 'healing', 'title': '慢慢来也很好', 'quote': '晚风很轻，今天的我也被好好接住了。',
        'caption': '今天下班的时候天已经黑了，' * 9 + '回家给自己热了一杯牛奶。', 'tags': ['#治愈日常', '下班', '生活感']}


class TextTest(unittest.TestCase):
    p = PERSONAS[GM]
    ids = ['healing', 'relations', 'sweet']
    day = datetime(2026, 12, 4).date()

    def test_model_draft_ok_and_prompt_has_persona(self):
        calls = []

        def chat(messages):
            calls.append(messages)
            return '<think>x</think>```json\n' + json.dumps(GOOD, ensure_ascii=False) + '\n```'
        d, info = text.generate(self.p, self.ids, self.day, [], random.Random(1), chat)
        self.assertEqual((info['source'], info['attempts']), ('deepseek', 1))
        self.assertEqual(d['tags'][0], '治愈日常')
        prompt = calls[0][1]['content']
        self.assertIn('小满', prompt)
        self.assertIn('healing=治愈日常', prompt)
        self.assertIn('JSON', calls[0][0]['content'])

    def test_retry_once_with_problems_then_skip(self):
        bad = dict(GOOD, caption=GOOD['caption'] + '加我微信')
        replies = iter([json.dumps(bad, ensure_ascii=False), json.dumps(GOOD, ensure_ascii=False)])
        seen = []

        def chat(m):
            seen.append(m[1]['content'])
            return next(replies)
        d, info = text.generate(self.p, self.ids, self.day, [], random.Random(1), chat)
        self.assertEqual(info['attempts'], 2)
        self.assertIn('banned word: 微信', seen[1])
        d, info = text.generate(self.p, self.ids, self.day, [], random.Random(1), lambda m: 'not json')
        self.assertIsNone(d)
        self.assertIn('skipped', info)

    def test_llm_down_uses_fallback_then_exhausts(self):
        def down(m):
            raise text.LLMUnavailable('refused')
        hist = []
        for _ in self.p['fallback']:
            d, info = text.generate(self.p, self.ids, self.day, hist, random.Random(2), down)
            self.assertEqual(info['source'], 'fallback')
            hist.append(dict(d, id=len(hist)))
        self.assertEqual(len({h['quote'] for h in hist}), len(self.p['fallback']))
        d, info = text.generate(self.p, self.ids, self.day, hist, random.Random(2), down)
        self.assertIsNone(d)
        self.assertEqual(info['skipped'], 'fallback bank exhausted')

    def test_network_switch(self):
        old = os.environ.get('ENABLE_LLM_NETWORK')
        os.environ['ENABLE_LLM_NETWORK'] = '0'
        try:
            with self.assertRaises(text.LLMUnavailable):
                text.chat([{'role': 'user', 'content': 'x'}])
        finally:
            if old is None:
                os.environ.pop('ENABLE_LLM_NETWORK')
            else:
                os.environ['ENABLE_LLM_NETWORK'] = old

    def test_chat_against_stub_server(self):
        srv = StubServer({('POST', '/v1/chat/completions'): js({'choices': [{'message': {'content': '{"a":1}'}}]})})
        old = os.environ.pop('ENABLE_LLM_NETWORK', None)
        try:
            out = text.chat([{'role': 'user', 'content': 'x'}], {'base_url': srv.url, 'model': 'm'})
            self.assertEqual(text.parse_json(out), {'a': 1})
            self.assertEqual(json.loads(srv.seen[0][3])['model'], 'm')
            # A thinking model (qwen3.8, 12-04) used the whole 1200 tokens reasoning: none by default.
            self.assertEqual(json.loads(srv.seen[0][3])['reasoning_effort'], 'none')
            text.chat([{'role': 'user', 'content': 'x'}], {'base_url': srv.url, 'model': 'm', 'reasoning_effort': 'low'})
            self.assertEqual(json.loads(srv.seen[1][3])['reasoning_effort'], 'low')
        finally:
            srv.close()
            if old is not None:
                os.environ['ENABLE_LLM_NETWORK'] = old


class LicenseTest(unittest.TestCase):
    def test_only_cc0_pd_cc_by(self):
        ok = scenery.license_ok
        self.assertEqual(ok('CC0'), 'cc0')
        self.assertEqual(ok('Public domain'), 'pd')
        self.assertEqual(ok('CC BY 4.0'), 'cc-by')
        self.assertEqual(ok('CC BY 2.0'), 'cc-by')
        for bad in ('CC BY-SA 4.0', 'CC BY-NC 2.0', 'CC BY-ND 3.0', 'GFDL', 'CC BY-SA 3.0 de', '', 'All rights reserved'):
            self.assertIsNone(ok(bad), bad)


def commons_json(items):
    pages = {}
    for i, item in enumerate(items):
        title, lic, w = item[:3]
        taken = item[3] if len(item) > 3 else '2015-05-01'
        pages[str(i)] = {'title': title, 'imageinfo': [{
            'url': f'https://up/{i}.jpg', 'thumburl': f'https://up/{i}_1600.jpg', 'descriptionurl': f'https://c/{i}',
            'mime': 'image/jpeg', 'width': w, 'height': 1000,
            'extmetadata': {'LicenseShortName': {'value': lic}, 'DateTimeOriginal': {'value': taken}, 'Artist': {'value': '<a href="x">Ann &amp; Bo</a>'},
                            'LicenseUrl': {'value': 'https://creativecommons.org/licenses/by/4.0'}}}]}
    return json.dumps({'query': {'pages': pages}}).encode()


class ServiceClientTest(unittest.TestCase):
    def test_propose_post_and_errors(self):
        srv = StubServer({('POST', '/v1/activities/propose'): js({'id': 7, 'kind': 'post', 'state': 'proposed'}, 201),
                          ('GET', '/v1/activities'): js({'activities': [{'id': 1, 'device_id': WEB, 'done_at': 1}]})})
        try:
            c = Client(srv.url, 'tok')
            a = c.propose_post(WEB, {'title': 't'}, 'n')
            self.assertEqual(a['id'], 7)
            method, path, headers, body = srv.seen[0]
            self.assertEqual(headers['Authorization'], 'Bearer tok')
            self.assertEqual(json.loads(body), {'kind': 'post', 'device_id': WEB, 'payload': {'title': 't'}, 'note': 'n'})
            self.assertEqual(c.post_activities()[0]['id'], 1)
            self.assertIn('state=done,rejected,expired,failed&kind=post', srv.seen[1][1])
        finally:
            srv.close()
        srv = StubServer({('POST', '/v1/activities/propose'): js({'error': {'code': 'ACTIVITY_KIND_INVALID'}}, 400)})
        try:
            with self.assertRaises(ServiceError) as e:
                Client(srv.url, 'tok').propose_post(WEB, {})
            self.assertEqual((e.exception.code, e.exception.status), ('ACTIVITY_KIND_INVALID', 400))
        finally:
            srv.close()
        with self.assertRaises(ServiceError) as e:
            Client('http://127.0.0.1:9', 'tok', timeout=2).propose_post(WEB, {})
        self.assertTrue(e.exception.code.startswith('UNREACHABLE'))


@unittest.skipUnless(HAVE_PIL, 'Pillow not installed in this interpreter')
class ImageTest(unittest.TestCase):
    def jpeg(self, size=(1600, 1000), color=(120, 160, 210)):
        from PIL import Image, ImageDraw
        img = Image.new('RGB', size, color)
        ImageDraw.Draw(img).rectangle([200, 500, 900, 1000], fill=(60, 60, 70))
        buf = io.BytesIO()
        img.save(buf, 'JPEG')
        return buf.getvalue()

    def test_wrap_keeps_punctuation_off_line_start(self):
        from tools.posts import cards
        f = cards.load_font(PERSONAS[WEB]['card']['font'], 60)
        for width in range(200, 800, 37):
            lines = cards.wrap('改到第九版才明白，被否掉的从来不是我，只是那一页PPT。「慢一点」也没关系。', f, width)
            for line in lines[1:]:
                self.assertNotIn(line[0], cards.NO_LINE_START, lines)

    def test_scenery_search_filters_licenses(self):
        from tools.posts import scenery
        data = commons_json([('File:A.jpg', 'CC BY-SA 4.0', 2000), ('File:B.jpg', 'CC BY 4.0', 2000),
                             ('File:C.jpg', 'CC0', 800), ('File:D.jpg', 'Public domain', 3000),
                             ('File:E.jpg', 'Public domain', 3000, '1928-12-29')])
        got = scenery.search('Shanghai', lambda url: data)
        self.assertEqual([g['title'] for g in got], ['File:B.jpg', 'File:D.jpg'])
        self.assertEqual(got[0]['author'], 'Ann & Bo')
        self.assertIn('CC BY 4.0', scenery.credit_line(got[0]))
        self.assertIsNone(scenery.credit_line(got[1]))

    def test_comfy_flow_against_stub_and_fallback(self):
        from tools.posts import stylize
        png = io.BytesIO()
        from PIL import Image
        Image.new('RGB', (896, 1152), (200, 100, 50)).save(png, 'PNG')
        srv = StubServer({
            ('GET', '/object_info/CheckpointLoaderSimple'): js({'CheckpointLoaderSimple': {'input': {'required': {'ckpt_name': [[stylize.CHECKPOINT]]}}}}),
            ('POST', '/upload/image'): js({'name': 'up.png'}),
            ('POST', '/prompt'): js({'prompt_id': 'p1'}),
            ('GET', '/history/p1'): js({'p1': {'status': {'status_str': 'success'}, 'outputs': {'10': {'images': [{'filename': 'o.png', 'subfolder': 'uc_posts', 'type': 'output'}]}}}}),
            ('GET', '/view'): lambda h, b: (200, png.getvalue(), 'image/png'),
        })
        try:
            img = stylize.comfy(Image.open(io.BytesIO(self.jpeg())), 5, base=srv.url, sleep=lambda s: None)
            self.assertEqual(img.size, (896, 1152))
            graph = json.loads(next(b for m, p, h, b in srv.seen if p == '/prompt'))['prompt']
            self.assertEqual(graph['6']['inputs']['image'], 'up.png')
            self.assertEqual(graph['2']['inputs']['sampling'], 'v_prediction')
            self.assertLess(graph['8']['inputs']['denoise'], 0.8)  # keep the real place recognisable
        finally:
            srv.close()
        old = stylize.COMFY_URL
        stylize.COMFY_URL = 'http://127.0.0.1:9'
        try:
            img, info = stylize.stylize(Image.open(io.BytesIO(self.jpeg())), 1)
            self.assertEqual(info['method'], 'pillow')
            self.assertIn('fallback_reason', info)
        finally:
            stylize.COMFY_URL = old

    def run_draft(self, kind, persona, client=None, get=None):
        from tools.posts.draft import make_draft
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__('shutil').rmtree(d, ignore_errors=True))
        down = lambda m: (_ for _ in ()).throw(text.LLMUnavailable('down'))
        meta = make_draft(persona, datetime(2026, 12, 4, 20, 30, tzinfo=TZ), root=Path(d), rng=random.Random(4),
                          chat_fn=down, http_get=get or (lambda url: b''), use_comfy=False, image_kind=kind, client=client)
        return Path(d), meta

    def test_card_draft_end_to_end_with_proposal(self):
        class C:
            calls = []

            def propose_post(self, device, payload, note):
                self.calls.append((device, payload, note))
                return {'id': 9, 'state': 'proposed'}
        c = C()
        root, meta = self.run_draft('card', PERSONAS[WEB], client=c)
        img = Path(meta['payload']['images'][0])
        self.assertTrue(img.is_file() and img.is_relative_to(root / 'drafts' / 'web_xhs_default'))
        from PIL import Image
        with Image.open(img) as im:
            self.assertEqual(im.size, (1080, 1440))
        self.assertEqual(meta['text']['source'], 'fallback')
        self.assertEqual(meta['proposal'], {'ok': True, 'activity': {'id': 9, 'state': 'proposed'}})
        device, payload, note = c.calls[0]
        self.assertEqual(device, WEB)
        for k in ('title', 'content', 'tags', 'images', 'persona', 'theme'):
            self.assertIn(k, payload)
        self.assertEqual(json.loads((img.parent / 'meta.json').read_text())['id'], meta['id'])
        self.assertEqual(validate.History(WEB, root).load()[-1]['quote'], payload['quote'])

    def test_scenery_draft_records_license_and_credit(self):
        data, photo = commons_json([('File:Bund.jpg', 'CC BY 4.0', 2000)]), self.jpeg()
        root, meta = self.run_draft('scenery', PERSONAS[GM], get=lambda url: data if 'api.php' in url else photo)
        src = meta['image']['source']
        self.assertEqual((src['title'], src['license_kind'], src['author']), ('File:Bund.jpg', 'cc-by', 'Ann & Bo'))
        self.assertIn('Wikimedia Commons', meta['image']['credit'])
        self.assertEqual(meta['image']['stylize']['method'], 'pillow')
        d = Path(meta['payload']['images'][0]).parent
        self.assertTrue((d / 'source.jpg').is_file() and (d / 'styled.jpg').is_file())

    def test_scenery_unavailable_falls_back_to_card(self):
        def offline(url):
            raise OSError('offline')
        root, meta = self.run_draft('scenery', PERSONAS[REDMI], get=offline)
        self.assertEqual(meta['image']['kind'], 'card')
        self.assertIn('offline', meta['image']['scenery_fallback_reason'])

    def test_monochrome_photos_are_skipped(self):
        from tools.posts import scenery
        data = commons_json([('File:Old.jpg', 'Public domain', 2000), ('File:New.jpg', 'CC0', 2000)])
        gray, color = self.jpeg(color=(150, 140, 130)), self.jpeg()
        get = lambda url: data if 'api.php' in url else (gray if '/0_' in url else color)
        for seed in range(5):
            img, meta = scenery.pick(PERSONAS[WEB], (), get, random.Random(seed), tries=1)
            self.assertEqual(meta['title'], 'File:New.jpg')
        with self.assertRaises(scenery.NoScenery):
            scenery.pick(PERSONAS[WEB], ('File:New.jpg',), get, random.Random(0), tries=1)

    def test_proposal_failure_keeps_local_draft(self):
        class C:
            def propose_post(self, *a):
                raise ServiceError('HTTP_404', 404)
        root, meta = self.run_draft('card', PERSONAS[REDMI], client=C())
        self.assertEqual(meta['proposal'], {'ok': False, 'code': 'HTTP_404', 'status': 404})
        self.assertTrue(Path(meta['payload']['images'][0]).is_file())


if __name__ == '__main__':
    unittest.main()
