#!/usr/bin/env bash
# Restart the crawler service only when it is safe to.
#  1. Preflight: every JS file under service/ adapters/ tools/ parses, every
#     config/*.json parses, and the test suite passes (skip with --skip-tests).
#  2. Spacing: never within MIN_GAP_S (600 s) of the service's last start.
#     12-05: two restarts 3 minutes apart outlasted a food run's retry and
#     killed its profile phase at 30/75.
#  3. Idle: no lease and no open attempt; waits until DEADLINE (HH:MM, local).
#     Browsing that fills idle time (lease owners local:phone-warmup and
#     local:web-activity) is not work: the service's drain stops it. 12-06:
#     warm-up leases held a deploy back for most of an OPPO usage block.
#     A connection repair (local:connection-repair) is waited for.
#  4. After: the service is active and answers on its port within 30 s, else
#     its journal is printed and the exit code is 1.
# --watcher also restarts crawler-watcher.service (monitoring only, no wait).
# Every outcome is appended to runtime/restarts.log.
# Usage: DEADLINE=HH:MM tools/restart-when-idle.sh [--watcher] [--skip-tests]
#        tools/restart-when-idle.sh --idle-check   (prints leases/open, exit 0 idle, 2 busy)
set -u
cd "$(dirname "$0")/.." || exit 1
DB=${RESTART_DB:-runtime/queue.db}
UNIT=ultimate-crawler.service
MIN_GAP_S=${MIN_GAP_S:-600}
PORT=${PORT:-18323}
WATCHER=0; TESTS=1; CHECK=0
for arg in "$@"; do
  case "$arg" in
    --watcher) WATCHER=1 ;;
    --skip-tests) TESTS=0 ;;
    --idle-check) CHECK=1 ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done
log(){ echo "$(date '+%F %T') $*" | tee -a runtime/restarts.log; }
busy(){
  leases=$(sqlite3 "$DB" "select count(*) from leases where owner NOT IN ('local:phone-warmup','local:web-activity')")
  open=$(sqlite3 "$DB" "select count(*) from attempts where finished is null")
  [ "$leases" != 0 ] || [ "$open" != 0 ]
}
if [ "$CHECK" = 1 ]; then
  if busy; then echo "busy leases=$leases open=$open"; exit 2; fi
  echo "idle leases=$leases open=$open"; exit 0
fi

# 1. Preflight
bad=0
while IFS= read -r f; do
  node --check "$f" 2>/tmp/restart-check.$$ || { log "preflight: $f does not parse: $(head -3 /tmp/restart-check.$$ | tr '\n' ' ')"; bad=1; }
done < <(find service adapters tools -name '*.js' -not -path '*/node_modules/*' 2>/dev/null)
rm -f /tmp/restart-check.$$
for f in config/*.json; do
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f" 2>/dev/null || { log "preflight: $f is not valid JSON"; bad=1; }
done
if [ "$TESTS" = 1 ] && [ "$bad" = 0 ]; then
  # The Python tests need the project's venv (cv2 for the login QR matcher).
  [ -x .venv/bin/python ] && export PYTHON=${PYTHON:-$PWD/.venv/bin/python}
  if ! npm test >/tmp/restart-tests.log 2>&1; then
    log "preflight: tests failed (/tmp/restart-tests.log): $(grep -m3 -E '^✖|^ERROR:|^FAIL:' /tmp/restart-tests.log | tr '\n' ' ')"; bad=1
  fi
fi
[ "$bad" = 0 ] || { log "not restarted: preflight failed"; exit 3; }

# 2. Spacing
since=$(systemctl --user show "$UNIT" -p ActiveEnterTimestamp --value)
if [ -n "$since" ]; then
  age=$(( $(date +%s) - $(date -d "$since" +%s) ))
  if [ "$age" -lt "$MIN_GAP_S" ]; then
    log "not restarted: last start ${age}s ago (< ${MIN_GAP_S}s)"; exit 4
  fi
fi

# 3. Idle
deadline=$(date -d "today ${DEADLINE:-23:59}" +%s)
while :; do
  busy || break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    log "not restarted: no idle window before ${DEADLINE:-23:59} (leases=$leases open=$open)"; exit 2
  fi
  sleep 20
done

# 4. Restart and check
log "idle; restarting $UNIT at $(git rev-parse --short HEAD)"
systemctl --user restart "$UNIT"
token=$(cat runtime/service-token 2>/dev/null)
ok=0
for _ in $(seq 1 15); do
  sleep 2
  if [ "$(systemctl --user is-active "$UNIT")" = active ] &&
     curl -sf -m 3 -H "authorization: Bearer $token" "127.0.0.1:$PORT/v1/devices" >/dev/null; then ok=1; break; fi
done
if [ "$ok" = 1 ]; then log "$UNIT active and answering"
else
  log "$UNIT NOT healthy after restart"
  journalctl --user -u "$UNIT" --since "-60s" --no-pager | tail -30
  exit 1
fi
if [ "$WATCHER" = 1 ]; then
  systemctl --user restart crawler-watcher.service; sleep 3
  log "crawler-watcher.service: $(systemctl --user is-active crawler-watcher.service)"
fi
exit 0
