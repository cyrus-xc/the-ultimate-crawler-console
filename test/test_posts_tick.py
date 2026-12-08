"""Post scheduler pass: rejected/expired drafts get redrafted, failed proposals retried,
ComfyUI only started when the GPU has room, hourly jittered systemd timer."""
import random
import sys
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools.posts import text  # noqa: E402
from tools.posts.client import ServiceError  # noqa: E402
from tools.posts.comfy_lease import ComfyLease  # noqa: E402
from tools.posts.common import TZ, load_personas  # noqa: E402
from tools.posts.schedule import Schedule  # noqa: E402
from tools.posts.tick import reconcile  # noqa: E402

try:
    import PIL  # noqa: F401
    HAVE_PIL = True
except ImportError:
    HAVE_PIL = False

PERSONAS = load_personas()
WEB = 'web:xhs:default'


class Clock:
    def __init__(self, at):
        self.at = at

    def __call__(self):
        return self.at


def schedule_for(d, accounts=(WEB,), at=datetime(2026, 12, 1, 10, tzinfo=TZ), personas=None):
    clock = Clock(at)
    ps = personas or {a: PERSONAS[a] for a in accounts}
    return Schedule(ps, Path(d) / 'schedule.json', random.Random(5), clock), clock


def ms(dt):
    return int(dt.timestamp() * 1000)


class ReconcileTest(unittest.TestCase):
    def test_failed_post_frees_the_account_for_a_new_slot_only_once(self):
        # P61 failed 12-02; the Redmi drafted nothing until 12-08.
        with tempfile.TemporaryDirectory() as d:
            s, clock = schedule_for(d)
            slot = s.next_at(WEB)
            s.mark_drafted(WEB, 'd1', 61)
            clock.at = slot + timedelta(minutes=5)
            failed = {'id': 61, 'device_id': WEB, 'state': 'failed', 'payload': {'draft_id': 'd1'}}
            self.assertEqual(reconcile(s, [failed]), [(WEB, 'failed')])
            self.assertGreater(s.next_at(WEB), clock.at)
            self.assertIsNone(s.state[WEB]['drafted_id'])
            self.assertEqual(reconcile(s, [failed]), [])
            # The same draft proposed again under a new id: the old failure does not free it.
            s.mark_drafted(WEB, 'd1', 111)
            self.assertEqual(reconcile(s, [failed]), [])
            self.assertEqual(s.state[WEB]['activity_id'], 111)

    def test_a_post_sent_but_not_seen_counts_as_the_last_post(self):
        # P112 was up (12-08 22:04) although our look at it failed.
        with tempfile.TemporaryDirectory() as d:
            s, clock = schedule_for(d)
            slot = s.next_at(WEB)
            s.mark_drafted(WEB, 'd1', 112)
            clock.at = slot + timedelta(minutes=5)
            a = {'id': 112, 'device_id': WEB, 'state': 'failed', 'done_at': ms(slot), 'payload': {'draft_id': 'd1'},
                 'result': {'code': 'PUBLISH_UNCONFIRMED', 'detail': 'x'}}
            self.assertEqual(reconcile(s, [a]), [(WEB, 'maybe posted')])
            self.assertGreaterEqual((s.next_at(WEB).date() - slot.date()).days, 2)
            self.assertIsNotNone(s.state[WEB]['last_post_at'])
            self.assertIsNone(s.state[WEB]['drafted_id'])
            self.assertEqual(reconcile(s, [a]), [])

    def test_a_released_slot_moves_once_the_unseen_post_is_counted(self):
        # The scheduler already freed P112 as a plain failure before it knew better.
        with tempfile.TemporaryDirectory() as d:
            s, clock = schedule_for(d)
            slot = s.next_at(WEB)
            clock.at = slot + timedelta(minutes=5)
            s.release(WEB, reason='failed')
            a = {'id': 112, 'device_id': WEB, 'state': 'failed', 'done_at': ms(slot), 'payload': {'draft_id': 'd1'},
                 'result': {'code': 'PUBLISH_UNCONFIRMED'}}
            self.assertEqual(reconcile(s, [a]), [(WEB, 'maybe posted')])
            self.assertGreaterEqual((s.next_at(WEB).date() - slot.date()).days, 2)

    def test_rejected_own_draft_redrafts_now_in_the_same_slot(self):
        with tempfile.TemporaryDirectory() as d:
            s, clock = schedule_for(d)
            slot = s.next_at(WEB)
            s.mark_drafted(WEB, 'd1', 11)
            self.assertEqual(s.due(), [])
            changes = reconcile(s, [{'id': 11, 'device_id': WEB, 'state': 'rejected', 'payload': {'draft_id': 'd1'}}])
            self.assertEqual(changes, [(WEB, 'rejected')])
            self.assertEqual(s.next_at(WEB), slot)  # slot kept
            self.assertEqual(s.due(), [WEB])  # drafted again on this pass
            self.assertEqual(s.state[WEB]['released'][-1]['draft_id'], 'd1')
            self.assertEqual(reconcile(s, [{'id': 11, 'device_id': WEB, 'state': 'rejected', 'payload': {'draft_id': 'd1'}}]), [])

    def test_rejected_after_the_slot_passed_draws_a_new_slot(self):
        with tempfile.TemporaryDirectory() as d:
            s, clock = schedule_for(d)
            slot = s.next_at(WEB)
            s.mark_drafted(WEB, 'd1', 11)
            clock.at = slot + timedelta(hours=2)
            reconcile(s, [{'id': 11, 'device_id': WEB, 'state': 'expired', 'payload': {'draft_id': 'd1'}}])
            self.assertGreater(s.next_at(WEB), clock.at)
            self.assertIsNone(s.state[WEB]['drafted_id'])

    def test_old_or_foreign_rejections_are_ignored_and_done_redraws(self):
        with tempfile.TemporaryDirectory() as d:
            s, clock = schedule_for(d)
            s.next_at(WEB)
            s.mark_drafted(WEB, 'd2', 12)
            acts = [{'id': 5, 'device_id': WEB, 'state': 'rejected', 'payload': {'draft_id': 'd0'}},
                    {'id': 6, 'device_id': 'android:unknown', 'state': 'rejected', 'payload': {'draft_id': 'd2'}}]
            self.assertEqual(reconcile(s, acts), [])
            self.assertEqual(s.state[WEB]['drafted_id'], 'd2')
            posted = clock.at + timedelta(hours=1)
            clock.at = posted + timedelta(minutes=5)
            self.assertEqual(reconcile(s, [{'id': 12, 'device_id': WEB, 'state': 'done', 'done_at': ms(posted),
                                            'payload': {'draft_id': 'd2'}}]), [(WEB, 'posted')])
            gap = (s.next_at(WEB) - posted).days
            self.assertTrue(2 <= gap <= 7, gap)
            self.assertIsNone(s.state[WEB]['drafted_id'])

    def test_a_dry_run_is_neither_a_post_nor_a_release(self):
        with tempfile.TemporaryDirectory() as d:
            s, clock = schedule_for(d)
            s.next_at(WEB)
            s.mark_drafted(WEB, 'd3', 13)
            acts = [{'id': 14, 'device_id': WEB, 'state': 'rejected', 'payload': {'draft_id': 'd3', 'dry_run': True}},
                    {'id': 15, 'device_id': WEB, 'state': 'done', 'done_at': ms(clock.at),
                     'payload': {'draft_id': 'd3', 'dry_run': True}}]
            self.assertEqual(reconcile(s, acts), [])
            self.assertEqual(s.state[WEB]['drafted_id'], 'd3')


class LeaseTest(unittest.TestCase):
    def lease(self, up, free, start_ok=True, **kw):
        calls = []
        state = {'up': up}

        def ctl(action):
            calls.append(action)
            if action == 'start' and start_ok:
                state['up'] = kw.pop('comes_up', True)
            return start_ok
        return ComfyLease(autostart=True, need_mib=14000, is_up=lambda: state['up'], free=lambda: free, ctl=ctl,
                          wait_s=0.05, sleep=lambda s: None, log=lambda m: None), calls

    def test_running_comfy_is_used_and_left_alone(self):
        lease, calls = self.lease(up=True, free=100)
        with lease as ok:
            self.assertTrue(ok)
        self.assertEqual(calls, [])

    def test_never_starts_when_deepseek_holds_the_gpu(self):
        for free in (2700, None):
            lease, calls = self.lease(up=False, free=free)
            with lease as ok:
                self.assertFalse(ok)
            self.assertEqual(calls, [])
            self.assertIn('DeepSeek kept safe', lease.reason)

    def test_starts_when_gpu_is_free_and_stops_after(self):
        lease, calls = self.lease(up=False, free=80000)
        with lease as ok:
            self.assertTrue(ok)
            self.assertEqual(calls, ['start'])
        self.assertEqual(calls, ['start', 'stop'])

    def test_started_but_silent_is_stopped_and_falls_back(self):
        lease, calls = self.lease(up=False, free=80000, comes_up=False)
        with lease as ok:
            self.assertFalse(ok)
        self.assertEqual(calls, ['start', 'stop'])

    def test_autostart_off(self):
        lease = ComfyLease(autostart=False, is_up=lambda: False, free=lambda: 80000, ctl=lambda a: self.fail(a))
        with lease as ok:
            self.assertFalse(ok)


class NoComfy:
    """Tests never touch the real GPU or systemd."""
    def __enter__(self):
        return False

    def __exit__(self, *a):
        return False


class FakeService:
    """Stateful stand-in for the crawler service's post activities."""
    def __init__(self, fail_first=0, refuse=None):
        self.acts, self.fail_first, self.refuse, self.calls = [], fail_first, refuse, 0

    def propose_post(self, device, payload, note=None):
        self.calls += 1
        if self.refuse:
            raise ServiceError(self.refuse, 404)
        if self.fail_first:
            self.fail_first -= 1
            raise ServiceError('UNREACHABLE: refused')
        a = {'id': len(self.acts) + 1, 'device_id': device, 'state': 'proposed', 'payload': payload, 'note': note}
        self.acts.append(a)
        return {'id': a['id'], 'state': 'proposed'}

    def post_activities(self):
        return [a for a in self.acts if a['state'] in ('done', 'rejected', 'expired')]


def down(messages):
    raise text.LLMUnavailable('down')


@unittest.skipUnless(HAVE_PIL, 'Pillow not installed in this interpreter')
class TickRunTest(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        self.addCleanup(self.d.cleanup)
        self.root = Path(self.d.name)

    def draft_fn(self, seen=None):
        from tools.posts.draft import make_draft

        def fn(persona, when, **kw):
            if seen is not None:
                seen.append(kw['use_comfy'])
            kw.update(chat_fn=down, http_get=lambda url: (_ for _ in ()).throw(OSError('offline')), use_comfy=False)
            return make_draft(persona, when, **kw)
        return fn

    def due_schedule(self, personas=None):
        s, clock = schedule_for(self.root, personas=personas)
        s.next_at(WEB)
        clock.at = datetime.fromisoformat(s.state[WEB]['draft_at']) + timedelta(minutes=1)
        return s, clock

    def run_tick(self, s, svc, **kw):
        from tools.posts import tick
        kw.setdefault('lease', NoComfy())
        kw.setdefault('draft_fn', self.draft_fn())
        return tick.run(s, svc, root=self.root, rng=random.Random(len(svc.acts)), log=lambda m: None, **kw)

    def test_rejected_draft_gets_a_fresh_one_with_a_new_theme(self):
        s, clock = self.due_schedule()
        svc = FakeService()
        first = self.run_tick(s, svc)[0]
        self.assertEqual((s.state[WEB]['drafted_id'], s.state[WEB]['activity_id']), (first['id'], 1))
        self.assertEqual(self.run_tick(s, svc), [])  # nothing due while the draft waits for a decision
        svc.acts[0]['state'] = 'rejected'
        second = self.run_tick(s, svc)[0]
        self.assertNotEqual(second['id'], first['id'])
        self.assertNotEqual(second['payload']['theme'], first['payload']['theme'])
        self.assertNotEqual(second['payload']['quote'], first['payload']['quote'])
        self.assertEqual(second['post_at'], first['post_at'])  # same slot, it is still ahead
        self.assertEqual(s.state[WEB]['activity_id'], 2)
        self.assertEqual(svc.acts[1]['payload']['draft_id'], second['id'])

    def test_failed_proposal_is_retried_with_the_same_draft(self):
        s, clock = self.due_schedule()
        svc = FakeService(fail_first=1)
        first = self.run_tick(s, svc)[0]
        self.assertFalse(first['proposal']['ok'])
        self.assertIsNone(s.state[WEB]['activity_id'])
        self.assertEqual(self.run_tick(s, svc), [])
        self.assertEqual(s.state[WEB], {**s.state[WEB], 'drafted_id': first['id'], 'activity_id': 1})
        self.assertEqual(svc.acts[0]['payload']['draft_id'], first['id'])
        self.assertTrue(svc.acts[0]['note'])
        drafts = list((self.root / 'drafts' / 'web_xhs_default').iterdir())
        self.assertEqual(len(drafts), 1)

    def test_an_account_the_service_cannot_post_for_is_parked_for_a_day(self):
        # 12-04..12-06: the OPPO runs no activities; its draft was re-proposed every tick.
        s, clock = self.due_schedule()
        svc = FakeService(refuse='ACTIVITY_DEVICE_REQUIRED')
        first = self.run_tick(s, svc)[0]
        self.assertEqual(first['proposal']['code'], 'ACTIVITY_DEVICE_REQUIRED')
        self.assertTrue(s.parked(WEB))
        self.assertEqual(svc.calls, 1)
        start = clock.at
        for hours in (1, 6, 23):  # ticks within the day: no proposal, no new draft
            clock.at = start + timedelta(hours=hours)
            self.assertEqual(self.run_tick(s, svc), [])
        self.assertEqual(svc.calls, 1)
        clock.at = start + timedelta(hours=25)  # the day is over: asked once again, still refused
        self.run_tick(s, svc)
        self.assertEqual(svc.calls, 2)
        self.assertTrue(s.parked(WEB))
        clock.at += timedelta(days=1, minutes=1)  # activities turned on: the same draft goes out
        svc.refuse = None
        self.run_tick(s, svc)
        self.assertFalse(s.parked(WEB))
        self.assertNotIn('parked', s.state[WEB])
        self.assertEqual((s.state[WEB]['drafted_id'], s.state[WEB]['activity_id']), (first['id'], 1))
        self.assertEqual(len(list((self.root / 'drafts' / 'web_xhs_default').iterdir())), 1)

    def test_a_passing_outage_is_still_retried_every_tick(self):
        s, clock = self.due_schedule()
        svc = FakeService(fail_first=2)
        self.run_tick(s, svc)
        self.assertFalse(s.parked(WEB))
        self.run_tick(s, svc)
        self.assertEqual(svc.calls, 2)
        self.run_tick(s, svc)
        self.assertEqual(s.state[WEB]['activity_id'], 1)

    def test_comfy_lease_only_for_scenery(self):
        class Lease:
            def __init__(self, ok):
                self.ok, self.entered, self.exited = ok, 0, 0

            def __enter__(self):
                self.entered += 1
                return self.ok

            def __exit__(self, *a):
                self.exited += 1
        for mix, ok, want in (({'scenery': 1.0}, True, [True]), ({'scenery': 1.0}, False, [False]), ({'card': 1.0}, True, [False])):
            self.d.cleanup()
            self.root.mkdir(parents=True, exist_ok=True)
            s, clock = self.due_schedule({WEB: dict(PERSONAS[WEB], image_mix=mix)})
            seen, lease = [], Lease(ok)
            self.run_tick(s, FakeService(), lease=lease, draft_fn=self.draft_fn(seen))
            self.assertEqual(seen, want)
            expected = 1 if 'scenery' in mix else 0
            self.assertEqual((lease.entered, lease.exited), (expected, expected))


class UnitFileTest(unittest.TestCase):
    def test_hourly_jittered_timer_runs_tick_with_system_python(self):
        svc = (ROOT / 'deploy/systemd/crawler-posts-tick.service').read_text()
        timer = (ROOT / 'deploy/systemd/crawler-posts-tick.timer').read_text()
        self.assertIn('Type=oneshot', svc)
        self.assertIn('ExecStart=/usr/bin/python3 -B -m tools.posts tick', svc)
        self.assertIn('WorkingDirectory=%h/Development/the-ultimate-crawler-console', svc)
        self.assertIn('OnCalendar=hourly', timer)
        self.assertRegex(timer, r'RandomizedDelaySec=\d+min')
        self.assertIn('WantedBy=timers.target', timer)


if __name__ == '__main__':
    unittest.main()
