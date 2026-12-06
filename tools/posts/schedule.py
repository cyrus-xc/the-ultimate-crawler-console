"""When each account posts next.

Every account draws its next post 3-7 days after its last one (the persona's
`lean` tilts the odds), at a random minute inside its active hours, and the
draw is redone after every post. A day another account already holds is
avoided while a free day exists in the range. State: <root>/schedule.json.
"""
import random
from datetime import datetime, timedelta

from .common import TZ, posts_root, read_json, write_json

DAY_SHIFT_H = 4  # a 00:30 post belongs to the evening before


def logical_day(dt):
    return (dt.astimezone(TZ) - timedelta(hours=DAY_SHIFT_H)).date()


def day_weights(posting):
    lo, hi = posting.get('min_days', 3), posting.get('max_days', 7)
    days = list(range(lo, hi + 1))
    n = len(days)
    lean = posting.get('lean', 'even')
    if lean == 'early':
        w = [n - i + 1 for i in range(n)]
    elif lean == 'late':
        w = [i + 2 for i in range(n)]
    else:
        w = [1] * n
    return days, w


def pick_time(day, active_hours, rng):
    """A random minute inside one of the persona's windows on `day` (date)."""
    spans = [(a, b) for a, b in active_hours if b > a]
    total = sum(b - a for a, b in spans)
    x = rng.uniform(0, total)
    for a, b in spans:
        if x <= b - a:
            break
        x -= b - a
    minutes = int(a * 60 + x * 60)
    minutes = min(minutes, b * 60 - 1)
    base = datetime(day.year, day.month, day.day, tzinfo=TZ)
    return base + timedelta(minutes=minutes, seconds=rng.randint(0, 59))


def draw_next(persona, last_at, taken_days=(), rng=None, now=None):
    """Next post datetime after `last_at` (aware datetime or None)."""
    rng = rng or random.Random()
    now = (now or datetime.now(TZ)).astimezone(TZ)
    posting = persona.get('posting', {})
    if last_at is None:  # first post ever: soon, but not instantly
        days, weights = [1, 2, 3, 4], [2, 3, 3, 2]
        anchor = now
    else:
        days, weights = day_weights(posting)
        anchor = last_at.astimezone(TZ)
    anchor_day = logical_day(anchor)
    taken = set(taken_days)
    candidates = [(d, w) for d, w in zip(days, weights) if anchor_day + timedelta(days=d) not in taken]
    if not candidates:
        candidates = list(zip(days, weights))
    d = rng.choices([c[0] for c in candidates], weights=[c[1] for c in candidates])[0]
    at = pick_time(anchor_day + timedelta(days=d), persona['active_hours'], rng)
    if at <= now:  # an overdue anchor: keep the rhythm but land in the future
        return draw_next(persona, None, taken, rng, now)
    return at


class Schedule:
    def __init__(self, personas, path=None, rng=None, now=None):
        self.personas = personas
        self.path = path or posts_root() / 'schedule.json'
        self.rng = rng or random.Random()
        self.now = now or (lambda: datetime.now(TZ))
        self.state = read_json(self.path, {})

    def _save(self):
        write_json(self.path, self.state)

    def _taken(self, account):
        return {logical_day(datetime.fromisoformat(s['next_at']))
                for a, s in self.state.items() if a != account and s.get('next_at')}

    def next_at(self, account):
        s = self.state.get(account)
        if not s or not s.get('next_at'):
            s = self.redraw(account)
        return datetime.fromisoformat(s['next_at'])

    def redraw(self, account, last_at=None):
        s = self.state.setdefault(account, {})
        if last_at is None and s.get('last_post_at'):
            last_at = datetime.fromisoformat(s['last_post_at'])
        p = self.personas[account]
        nxt = draw_next(p, last_at, self._taken(account), self.rng, self.now())
        lo, hi = p.get('posting', {}).get('draft_lead_hours', [6, 18])
        lead = timedelta(minutes=self.rng.randint(lo * 60, hi * 60))
        s.update(next_at=nxt.isoformat(), draft_at=(nxt - lead).isoformat(), drafted_id=None, activity_id=None)
        self._save()
        return s

    def release(self, account, reason='rejected'):
        """The current draft will not be posted: draft a fresh one now, in the same slot if it is still ahead."""
        s = self.state.setdefault(account, {})
        s.setdefault('released', []).append({'draft_id': s.get('drafted_id'), 'reason': reason,
                                             'at': self.now().isoformat()})
        s['released'] = s['released'][-20:]
        if not s.get('next_at') or datetime.fromisoformat(s['next_at']) <= self.now():
            return self.redraw(account)
        s.update(drafted_id=None, activity_id=None, draft_at=self.now().isoformat())
        self._save()
        return s

    def record_post(self, account, at=None):
        at = (at or self.now()).astimezone(TZ)
        self.state.setdefault(account, {})['last_post_at'] = at.isoformat()
        return self.redraw(account, at)

    def park(self, account, code, days=1):
        """The service says this account cannot take a post at all (its device runs no
        activities): stop proposing and drafting for it for a day, then ask once again."""
        until = self.now() + timedelta(days=days)
        self.state.setdefault(account, {})['parked'] = {'code': code, 'until': until.isoformat()}
        self._save()
        return until

    def parked(self, account):
        p = self.state.get(account, {}).get('parked')
        return bool(p) and datetime.fromisoformat(p['until']) > self.now()

    def unpark(self, account):
        if self.state.get(account, {}).pop('parked', None) is not None:
            self._save()

    def mark_drafted(self, account, draft_id, activity_id=None):
        self.state.setdefault(account, {}).update(drafted_id=draft_id, activity_id=activity_id)
        self._save()

    def due(self):
        """Accounts whose draft time has come and that have no draft yet."""
        now = self.now()
        out = []
        for account in self.personas:
            self.next_at(account)
            s = self.state[account]
            if self.parked(account):
                continue
            if not s.get('drafted_id') and datetime.fromisoformat(s['draft_at']) <= now:
                out.append(account)
        return out
