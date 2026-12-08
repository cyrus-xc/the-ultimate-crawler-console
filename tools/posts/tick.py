"""One scheduler pass (run hourly by deploy/systemd/crawler-posts-tick.timer).

1. reconcile with the service: a done post redraws the next one 3-7 days later,
   and so does one that was sent but not seen afterwards (PUBLISH_UNCONFIRMED);
   a rejected or expired draft frees the account so this pass drafts a fresh one
   (same slot if it is still ahead, a new slot if it has passed); a failed post
   frees it the same way, for a new slot and a new draft, never the same text
2. retry proposals that failed to reach the service (same draft, no new text)
3. draft + propose for every account whose draft time has come
"""
import random
from datetime import datetime

from .client import ServiceError
from .common import TZ, posts_root, read_json, slug, write_json
from .comfy_lease import ComfyLease
from .validate import History

CLOSED = ('rejected', 'expired')
# The service refuses the account itself, not this draft: the OPPO runs no
# activities, and from 12-04 its draft was re-proposed every tick (41 refusals
# by 12-06). Such an account is parked for a day instead.
CANNOT_POST = ('ACTIVITY_DEVICE_REQUIRED', 'ACTIVITY_UNSUPPORTED')


def maybe_posted(a):
    """The publish button was tapped and only our look at the note failed: the note
    may be up (P112, 12-08, was), so the days between posts count from it."""
    r = a.get('result')
    return a.get('state') == 'failed' and isinstance(r, dict) and r.get('code') == 'PUBLISH_UNCONFIRMED'


def reconcile(schedule, activities):
    """Apply service-side outcomes to the schedule. Returns [(account, what)]."""
    changes = []
    acts = sorted((a for a in activities if a.get('device_id') in schedule.personas), key=lambda a: a.get('id') or 0)
    for a in acts:
        # A dry run publishes nothing: done is not a post, and rejecting one
        # does not release the real draft it rehearsed (12-03, #74).
        if (a.get('payload') or {}).get('dry_run') is True:
            continue
        acc, state = a['device_id'], a.get('state')
        s = schedule.state.get(acc, {})
        if (state == 'done' or maybe_posted(a)) and a.get('done_at'):
            at = datetime.fromtimestamp(a['done_at'] / 1000, TZ)
            last = s.get('last_post_at')
            if not last or datetime.fromisoformat(last) < at:
                schedule.record_post(acc, at)
                changes.append((acc, 'posted' if state == 'done' else 'maybe posted'))
        elif state in CLOSED:
            mine = s.get('drafted_id') and (a.get('payload') or {}).get('draft_id') == s.get('drafted_id')
            if mine or (s.get('activity_id') and s.get('activity_id') == a.get('id')):
                schedule.release(acc, reason=state)
                changes.append((acc, state))
        elif state == 'failed' and s.get('activity_id') == a.get('id'):
            # P61 failed 12-02 and held the Redmi's schedule until 12-08. Only the
            # activity the schedule waits for counts: a draft can be proposed
            # again under a new id (P61, P73 and P75 carried the same one).
            schedule.release(acc, reason=state)
            changes.append((acc, state))
    return changes


def retry_proposals(schedule, client, root):
    out = []
    for acc, s in schedule.state.items():
        if not s.get('drafted_id') or s.get('activity_id') or acc not in schedule.personas:
            continue
        if schedule.parked(acc):
            continue
        path = root / 'drafts' / slug(acc) / s['drafted_id'] / 'meta.json'
        meta = read_json(path, None)
        if not meta:
            continue
        try:
            act = client.propose_post(acc, meta['payload'], meta.get('note'))
            meta['proposal'] = {'ok': True, 'activity': act}
            schedule.mark_drafted(acc, s['drafted_id'], act.get('id'))
            schedule.unpark(acc)
            out.append((acc, 'proposed'))
        except ServiceError as e:
            meta['proposal'] = {'ok': False, 'code': e.code, 'status': e.status}
            if e.code in CANNOT_POST:
                until = schedule.park(acc, e.code)
                out.append((acc, f'parked: {e.code} until {until.isoformat(timespec="minutes")}'))
            else:
                out.append((acc, 'retry failed: ' + e.code))
        write_json(path, meta)
    return out


def run(schedule, client=None, root=None, rng=None, lease=None, draft_fn=None, log=print):
    from .draft import choose_image_kind, make_draft  # Pillow; keep reconcile importable without it
    draft_fn = draft_fn or make_draft
    root = root or posts_root()
    rng = rng or random.Random()
    if client:
        try:
            for acc, what in reconcile(schedule, client.post_activities()):
                log(f'{acc}: {what}')
        except ServiceError as e:
            log(f'reconcile skipped: {e.code}')
        for acc, what in retry_proposals(schedule, client, root):
            log(f'{acc}: {what}')
    results = []
    for acc in schedule.due():
        persona = schedule.personas[acc]
        kind = choose_image_kind(persona, History(acc, root).load(30), rng)
        use_comfy = False
        lease_ctx = lease or ComfyLease()
        if kind == 'scenery':
            use_comfy = lease_ctx.__enter__()
        try:
            meta = draft_fn(persona, schedule.next_at(acc), root=root, rng=rng, image_kind=kind,
                            use_comfy=use_comfy, client=client)
        finally:
            if kind == 'scenery':
                lease_ctx.__exit__(None, None, None)
        if meta.get('id'):
            act = (meta.get('proposal') or {}).get('activity') or {}
            schedule.mark_drafted(acc, meta['id'], act.get('id'))
            if (meta.get('proposal') or {}).get('code') in CANNOT_POST:
                schedule.park(acc, meta['proposal']['code'])
        results.append(meta)
        log(f"{acc}: draft {meta.get('id') or 'skipped: ' + str(meta.get('skipped'))}"
            f" proposal={'ok' if (meta.get('proposal') or {}).get('ok') else (meta.get('proposal') or {}).get('code')}")
    return results
