"""python3 -m tools.posts <command>

  schedule                      next post / draft time per account (draws missing ones)
  draft --account A [--image card|scenery] [--no-comfy] [--propose]
                                make one draft now (local files only unless --propose)
  tick [--no-propose]           one scheduler pass (see tick.py): sync done/rejected posts,
                                retry failed proposals, draft + propose what is due
  posted --account A [--at ISO] record a post by hand and redraw the next one
"""
import argparse
import json
import sys
from datetime import datetime

from .client import Client
from .common import TZ, load_personas
from .draft import make_draft
from .schedule import Schedule


def resolve(personas, name):
    aliases = {'web': 'web:xhs:default', 'redmi': 'android:7e9c701e', 'gm': 'android:c7dee0b3', 'oneplus': 'android:c7dee0b3'}
    account = aliases.get(name, name)
    if account not in personas:
        sys.exit(f'unknown account {name}; known: {", ".join(personas)}')
    return account


def main(argv=None):
    ap = argparse.ArgumentParser(prog='tools.posts')
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('schedule')
    d = sub.add_parser('draft')
    d.add_argument('--account', required=True)
    d.add_argument('--image', choices=['card', 'scenery'])
    d.add_argument('--no-comfy', action='store_true')
    d.add_argument('--propose', action='store_true')
    t = sub.add_parser('tick')
    t.add_argument('--no-propose', action='store_true')
    p = sub.add_parser('posted')
    p.add_argument('--account', required=True)
    p.add_argument('--at')
    o = ap.parse_args(argv)
    personas = load_personas()
    sched = Schedule(personas)

    if o.cmd == 'schedule':
        for acc in personas:
            sched.next_at(acc)
        print(json.dumps(sched.state, ensure_ascii=False, indent=2))
    elif o.cmd == 'draft':
        acc = resolve(personas, o.account)
        meta = make_draft(personas[acc], sched.next_at(acc), image_kind=o.image, use_comfy=not o.no_comfy,
                          client=Client() if o.propose else None)
        print(json.dumps(meta, ensure_ascii=False, indent=2))
    elif o.cmd == 'tick':
        from . import tick
        client = None if o.no_propose else Client()
        tick.run(sched, client, log=lambda m: print(m, flush=True))
    elif o.cmd == 'posted':
        acc = resolve(personas, o.account)
        at = datetime.fromisoformat(o.at).astimezone(TZ) if o.at else None
        print(json.dumps(sched.record_post(acc, at), ensure_ascii=False))


if __name__ == '__main__':
    main()
