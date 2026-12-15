import sys
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'adapters/douyin-web'))
from douyin_web.transport import Transport,ReadError
class OfflineTransport(Transport):
    def __init__(self,bodies):self.bodies=iter(bodies);self.calls=[]
    def goto(self,url):self.url=url
    def api(self,path,params):self.calls.append((path,params));return next(self.bodies)
class DouyinTests(unittest.TestCase):
    def test_profile_pages_keep_whole_loaded_page_and_cursor(self):
        t=OfflineTransport([{'aweme_list':[{'aweme_id':str(i),'author':{'sec_uid':'u'}} for i in range(3)],'max_cursor':18,'has_more':True}])
        result=t.pages('profile.posts',{'user_id':'u'},max_items=2,max_pages=3)
        self.assertEqual(len(result['pages'][0]['items']),3)
        self.assertEqual(result['coverage']['stop_reason'],'item_limit')
    def test_comment_cursor_advances_and_reports_observed_end(self):
        t=OfflineTransport([{'comments':[{'cid':'1'}],'cursor':20,'has_more':True},{'comments':[{'cid':'2'}],'cursor':40,'has_more':False}])
        pages=[];result=t.pages('post.comments',{'post_id':'p'},max_items=50,max_pages=3,on_page=pages.append)
        self.assertEqual(t.calls[1][1]['cursor'],20);self.assertTrue(result['coverage']['end_observed']);self.assertEqual(len(pages),2)
    def test_page_limit_is_not_claimed_as_complete(self):
        t=OfflineTransport([{'comments':[{'cid':'1'}],'cursor':20,'has_more':True}])
        result=t.pages('post.comments',{'post_id':'p'},max_items=50,max_pages=1)
        self.assertEqual(result['coverage']['stop_reason'],'page_limit');self.assertFalse(result['coverage']['end_observed'])
    def test_wrong_profile_rejected(self):
        t=OfflineTransport([{'user':{'sec_uid':'other'}}])
        observed=[]
        with self.assertRaisesRegex(ReadError,'PROFILE_IDENTITY_MISMATCH'):
            t.pages('profile.posts',{'user_id':'u'},max_items=10,max_pages=1,include_profile=True,on_page=observed.append)
        self.assertEqual(observed,[])
        self.assertEqual(len(t.calls),1)
        self.assertEqual(t.calls[0][1]['sec_user_id'],'u')
    def test_co_created_profile_post_preserves_list_owner_and_original_author(self):
        t=OfflineTransport([{'user':{'sec_uid':'u'}},{'aweme_list':[{'aweme_id':'1','author':{'sec_uid':'other'}}],'max_cursor':18,'has_more':False}])
        observed=[]
        t.pages('profile.posts',{'user_id':'u'},max_items=10,max_pages=1,include_profile=True,on_page=observed.append)
        self.assertEqual(observed[0]['items'][0]['sec_uid'],'u')
        self.assertEqual(observed[1]['request_params'],{'sec_user_id':'u','max_cursor':0})
        self.assertEqual(observed[1]['items'][0]['author']['sec_uid'],'other')
    def test_stalled_cursor_does_not_loop_or_claim_end(self):
        t=OfflineTransport([{'comments':[],'cursor':0,'has_more':True}])
        result=t.pages('post.comments',{'post_id':'p'},max_items=50,max_pages=3)
        self.assertEqual(result['coverage']['stop_reason'],'cursor_stalled');self.assertFalse(result['coverage']['end_observed'])
    def test_local_stop_retains_page_and_never_fetches_next_cursor(self):
        t=OfflineTransport([{'comments':[{'cid':'1'}],'cursor':20,'has_more':True}])
        result=t.pages('post.comments',{'post_id':'p'},max_items=50,max_pages=3,on_page=lambda page:'stop')
        self.assertEqual(len(t.calls),1)
        self.assertEqual(result['pages'][0]['cursor'],20)
        self.assertEqual(result['coverage']['stop_reason'],'client_stopped')
        self.assertFalse(result['coverage']['end_observed'])

class InPageReuseTests(unittest.TestCase):
    def _make(self, initial_url, eval_responses):
        from types import SimpleNamespace
        gotos = []
        evals = []
        resp_iter = iter(eval_responses)
        page = SimpleNamespace(
            url=initial_url,
            goto=lambda url, **kw: (gotos.append(url), setattr(page, 'url', url)),
            wait_for_timeout=lambda ms: None,
            evaluate=lambda script, url: (evals.append(url), next(resp_iter))[1],
        )
        t = Transport(SimpleNamespace(page=page), fetch_gap_seconds=0)
        t.check = lambda: None
        return t, page, gotos, evals

    def test_reuses_open_douyin_page_without_redundant_goto(self):
        t, page, gotos, evals = self._make(
            'https://www.douyin.com/user/prev',
            [
                {'status': 200, 'body': {'status_code': 0, 'user': {'sec_uid': 'u1'}}},
                {'status': 200, 'body': {'status_code': 0, 'aweme_list': [{'aweme_id': 'a1'}], 'max_cursor': 0, 'has_more': False}},
                {'status': 200, 'body': {'status_code': 0, 'aweme_detail': {'aweme_id': 'v1'}}},
                {'status': 200, 'body': {'status_code': 0, 'comments': [{'cid': 'c1', 'aweme_id': 'v1'}], 'cursor': 0, 'has_more': False}},
            ],
        )
        res = t.pages('profile.posts', {'user_id': 'u1'}, max_items=10, max_pages=1, include_profile=True)
        self.assertEqual(len(res['pages'][0]['items']), 1)
        det = t.detail('v1')
        self.assertEqual(det['aweme_detail']['aweme_id'], 'v1')
        cmts = t.pages('post.comments', {'post_id': 'v1'}, max_items=10, max_pages=1)
        self.assertEqual(len(cmts['pages'][0]['items']), 1)
        self.assertEqual(gotos, [], 'must reuse open www.douyin.com page without redundant goto')
        self.assertEqual(len(evals), 4)

    def test_navigates_when_not_on_douyin_and_falls_back_on_fetch_failure(self):
        t, page, gotos, evals = self._make(
            'about:blank',
            [{'status': 200, 'body': {'status_code': 0, 'aweme_detail': {'aweme_id': 'v1'}}}],
        )
        t.detail('v1')
        self.assertEqual(gotos, ['https://www.douyin.com/video/v1'])

        # Now already on douyin.com, first in-page fetch fails -> cleanly falls back to goto() + retry
        t2, page2, gotos2, evals2 = self._make(
            'https://www.douyin.com/search/test',
            [
                {'status': 500, 'body': None},
                {'status': 200, 'body': {'status_code': 0, 'aweme_detail': {'aweme_id': 'v2'}}},
            ],
        )
        det = t2.detail('v2')
        self.assertEqual(det['aweme_detail']['aweme_id'], 'v2')
        self.assertEqual(gotos2, ['https://www.douyin.com/video/v2'])
        self.assertEqual(len(evals2), 2)

    def test_never_swallows_verification_or_login_wall_on_reused_page(self):
        from types import SimpleNamespace
        gotos = []
        page = SimpleNamespace(
            url='https://www.douyin.com/user/prev',
            goto=lambda url, **kw: gotos.append(url),
            wait_for_timeout=lambda ms: None,
        )
        t = Transport(SimpleNamespace(page=page), fetch_gap_seconds=0)
        t.check = lambda: None
        t.api = lambda path, params: (_ for _ in ()).throw(ReadError('VERIFICATION_REQUIRED', 'platform'))
        with self.assertRaisesRegex(ReadError, 'VERIFICATION_REQUIRED'):
            t.detail('v1')
        self.assertEqual(gotos, [])

if __name__=='__main__':unittest.main()
