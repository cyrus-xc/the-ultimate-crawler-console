"""Theme rotation plus season / weekday / holiday context for a post date."""
import random
from datetime import date, timedelta

# Fixed-date and lunar holidays (lunar dates listed per year; extend yearly).
FIXED = {(1, 1): '元旦', (2, 14): '情人节', (3, 8): '妇女节', (5, 1): '劳动节', (5, 20): '520',
         (6, 1): '儿童节', (10, 1): '国庆节', (11, 11): '双十一', (12, 24): '平安夜', (12, 25): '圣诞节'}
LUNAR = {
    2026: {'春节': (2, 17), '元宵节': (3, 3), '清明节': (4, 5), '端午节': (6, 19), '七夕': (8, 19),
           '中秋节': (9, 25), '冬至': (12, 22)},
    2027: {'春节': (2, 6), '元宵节': (2, 20), '清明节': (4, 5), '端午节': (6, 9), '七夕': (8, 8),
           '中秋节': (9, 15), '冬至': (12, 22)},
}
SEASON = {12: '冬天', 1: '冬天', 2: '冬天', 3: '春天', 4: '春天', 5: '春天', 6: '夏天', 7: '夏天', 8: '夏天',
          9: '秋天', 10: '秋天', 11: '秋天'}
WEEKDAY = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
# A holiday nudges these theme ids up (if the persona has them).
HOLIDAY_BOOST = {'春节': ['friends', 'relations', 'self'], '中秋节': ['friends', 'relations'], '冬至': ['late_food', 'healing'],
                 '国庆节': ['pace', 'small_joy', 'friends'], '情人节': ['relations', 'self', 'gentle'],
                 '520': ['relations', 'gentle'], '七夕': ['relations', 'gentle']}
WEEKDAY_BOOST = {0: ['worker_joke', 'meetings', 'growth', 'boundaries'], 4: ['late_food', 'overtime', 'healing', 'small_joy'],
                 5: ['small_joy', 'sweet', 'friends', 'pace'], 6: ['self', 'gentle', 'pace', 'thirty']}


def holidays_near(day, window=3):
    out = []
    for k in range(-1, window + 1):
        d = day + timedelta(days=k)
        names = [FIXED.get((d.month, d.day))]
        names += [n for n, md in LUNAR.get(d.year, {}).items() if md == (d.month, d.day)]
        out += [(n, k) for n in names if n]
    return out


def context(day):
    hol = holidays_near(day)
    return {'date': day.isoformat(), 'season': SEASON[day.month], 'weekday': WEEKDAY[day.weekday()],
            'holiday': hol[0][0] if hol else None, 'holiday_in_days': hol[0][1] if hol else None}


def candidates(persona, history, day, rng=None, n=3):
    """Up to `n` theme ids, best first: unused-for-longest x weight x date boosts."""
    rng = rng or random.Random()
    themes = persona['themes']
    recent = [h.get('theme') for h in history][::-1]  # newest first
    ctx = context(day)
    boosted = set(WEEKDAY_BOOST.get(day.weekday(), []))
    if ctx['holiday']:
        boosted |= set(HOLIDAY_BOOST.get(ctx['holiday'], []))
    scored = []
    for t in themes:
        age = recent.index(t['id']) if t['id'] in recent else len(themes) + 2
        score = t.get('weight', 1) * (1 + min(age, len(themes) + 2)) * (1.6 if t['id'] in boosted else 1.0)
        if recent[:1] == [t['id']]:
            score *= 0.1  # never the same theme twice in a row if avoidable
        scored.append((score * rng.uniform(0.8, 1.2), t['id']))
    scored.sort(reverse=True)
    return [tid for _, tid in scored[:n]]
