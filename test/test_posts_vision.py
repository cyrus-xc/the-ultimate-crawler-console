import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools.posts import vision

HAS_PIL = importlib.util.find_spec('PIL') is not None


class TestPostsVision(unittest.TestCase):
    def test_review_image_parses_ok_and_warns(self):
        with tempfile.TemporaryDirectory() as td:
            img = Path(td) / 'sample.jpg'
            img.write_bytes(b'\xff\xd8\xff\xe0' + b'0' * 64)
            seen = []

            def stub_ok(msgs):
                seen.append(msgs)
                return '{"ok": true, "score": 5, "issues": [], "summary": "Clean card, readable text."}'

            res = vision.review_image(img, {'title': '晚风', 'quote': '慢慢走', 'theme': 'evening'}, {'name': '阿杰'}, chat_fn=stub_ok)
            self.assertTrue(res['ok'])
            self.assertFalse(res['skipped'])
            self.assertEqual(res['score'], 5)
            self.assertEqual(vision.format_badge(res), ' · vision:ok(5/5)')
            self.assertEqual(seen[0][1]['content'][1]['type'], 'image_url')
            self.assertTrue(seen[0][1]['content'][1]['image_url']['url'].startswith('data:image/jpeg;base64,'))

            def stub_warn(_msgs):
                return '{"ok": false, "score": 2, "issues": ["clipped text", "watermark"], "summary": "Clipped top line"}'

            warn = vision.review_image(img, {'title': 't', 'quote': 'q'}, {'name': '小满'}, chat_fn=stub_warn)
            self.assertFalse(warn['ok'])
            self.assertIn('vision:warn(clipped text; watermark)', vision.format_badge(warn))

    def test_review_image_fail_soft_when_llm_disabled(self):
        with tempfile.TemporaryDirectory() as td:
            img = Path(td) / 'sample.jpg'
            img.write_bytes(b'\xff\xd8\xff\xe0' + b'0' * 32)
            with patch.dict('os.environ', {'ENABLE_LLM_NETWORK': '0'}):
                res = vision.review_image(img, {'title': 't'}, {'name': '林夏'})
            self.assertTrue(res['ok'])
            self.assertTrue(res['skipped'])
            self.assertEqual(vision.format_badge(res), '')

    @unittest.skipUnless(HAS_PIL, 'Pillow not installed in this venv')
    def test_make_draft_attaches_vision_review_and_badge(self):
        import random
        from tools.posts import draft as post_draft
        from tools.posts.common import load_personas

        personas = load_personas()
        persona = next(iter(personas.values()))
        with tempfile.TemporaryDirectory() as td:
            proposed = []

            class FakeClient:
                def propose_post(self, acc, payload, note):
                    proposed.append((acc, payload, note))
                    return {'id': 999, 'state': 'proposed'}

            meta = post_draft.make_draft(
                persona,
                root=Path(td),
                rng=random.Random(7),
                chat_fn=lambda _m: json.dumps({
                    'theme': persona['themes'][0]['id'],
                    'title': '下班路上的风',
                    'quote': '傍晚慢一点走回家，心里安静多了',
                    'caption': '下班后沿着梧桐树慢慢走了一段路，微风吹过来感觉一整天的紧绷都松开了不少，回去给自己煮碗热面好好休息一下。' * 2,
                    'tags': ['下班日常', '上海生活', '慢节奏'],
                }, ensure_ascii=False),
                image_kind='card',
                use_comfy=False,
                client=FakeClient(),
                vision_fn=lambda p, d, per: {'ok': True, 'score': 5, 'issues': [], 'summary': 'Sharp typography', 'skipped': False},
            )
            self.assertEqual(meta['vision_review']['score'], 5)
            self.assertIn('vision:ok(5/5)', meta['note'])
            self.assertEqual(len(proposed), 1)
            self.assertIn('vision:ok(5/5)', proposed[0][2])


if __name__ == '__main__':
    unittest.main()

