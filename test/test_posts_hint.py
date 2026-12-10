import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from tools.posts import text as posts_text


class PostsPerformanceHintTests(unittest.TestCase):
    def test_load_post_performance_hint_allows_safe_and_blocks_ad_or_contact(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'hints.json'
            p.write_text(json.dumps({'post_hint': '近期生活小情绪和城市散步观察类标题更受共鸣'}), encoding='utf-8')
            self.assertIn('城市散步', posts_text.load_post_performance_hint(str(p)))

            p.write_text(json.dumps({'post_hint': '加微信看团购优惠价格'}), encoding='utf-8')
            self.assertIsNone(posts_text.load_post_performance_hint(str(p)))

    def test_build_messages_injects_safe_hint_without_altering_system_rules(self):
        persona = {
            'name': '阿杰', 'age': 29, 'area': '上海静安', 'job': '产品设计',
            'interests': ['逛小店', '咖啡'],
            'voice': {'tone': '松弛自然', 'rules': ['短句为主'], 'avoid': ['说教']},
            'themes': [{'id': 'life', 'label': '日常观察'}],
        }
        msgs = posts_text.build_messages(
            persona, ['life'], datetime(2026, 12, 11), False, [],
            performance_hint='偏日常细节与真实感受的开头互动更高',
        )
        self.assertEqual(msgs[0]['content'], posts_text.SYSTEM)
        self.assertIn('近期互动反馈', msgs[1]['content'])
        self.assertIn('偏日常细节', msgs[1]['content'])


if __name__ == '__main__':
    unittest.main()

