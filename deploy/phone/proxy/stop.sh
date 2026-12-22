#!/system/bin/sh
# Idempotent teardown for sing-box v2 per-UID transparent proxy.
# Removes ONLY dedicated XHS_PROXY_* iptables/ip6tables chains and stops sing-box by PID.
set -eu

DIR="${PROXY_DIR:-/data/adb/xhs-proxy}"
DRY_RUN="${DRY_RUN:-0}"
ARG_PACKAGE=""

usage() {
  cat <<'USAGE'
Usage: stop.sh [--dir <path>] [--package <android.pkg>] [--dry-run]
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      [ "$#" -ge 2 ] || { echo "ERROR: --dir requires a value" >&2; exit 2; }
      DIR="$2"; shift 2 ;;
    --package)
      [ "$#" -ge 2 ] || { echo "ERROR: --package requires a value" >&2; exit 2; }
      ARG_PACKAGE="$2"; shift 2 ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -r "$DIR/proxy.env" ]; then
  # shellcheck disable=SC1091
  . "$DIR/proxy.env"
fi

TARGET_PACKAGE="${ARG_PACKAGE:-${TARGET_PACKAGE:-com.xingin.xhs}}"
PID_FILE="${PID_FILE:-$DIR/sing-box.pid}"
UID_FILE="${UID_FILE:-$DIR/active.uid}"

CHAIN_TCP="XHS_PROXY_TCP"
CHAIN_KILL="XHS_PROXY_KILL"
CHAIN_V6="XHS_PROXY_V6KILL"

is_uint() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

collect_uids() {
  uids=""
  if [ -r "$UID_FILE" ]; then
    u="$(cat "$UID_FILE" 2>/dev/null || true)"
    is_uint "$u" && uids="$uids $u"
  fi
  if [ -n "${TARGET_UID:-}" ] && is_uint "$TARGET_UID"; then
    uids="$uids $TARGET_UID"
  fi
  if command -v pm >/dev/null 2>&1; then
    escaped_pkg="$(printf '%s' "$TARGET_PACKAGE" | sed 's/\./\\./g')"
    u="$(pm list packages -U "$TARGET_PACKAGE" 2>/dev/null \
      | grep -E "^package:${escaped_pkg}[[:space:]]" \
      | sed -n 's/.*uid:\([0-9][0-9]*\).*/\1/p' \
      | head -n 1 || true)"
    is_uint "$u" && uids="$uids $u"
  fi
  printf '%s' "$uids"
}

remove_chain() {
  cmd="$1"
  table="$2"
  chain="$3"
  known_uids="$4"

  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] detach/flush/delete $cmd -t $table $chain"
    return 0
  fi

  found_uids="$("$cmd" -t "$table" -S OUTPUT 2>/dev/null \
    | grep " -j $chain\$" \
    | sed -n 's/.*--uid-owner \([0-9][0-9]*\).*/\1/p' || true)"

  for uid in $found_uids $known_uids; do
    is_uint "$uid" || continue
    n=0
    while [ "$n" -lt 20 ] && "$cmd" -t "$table" -D OUTPUT -m owner --uid-owner "$uid" -j "$chain" 2>/dev/null; do
      n=$((n + 1))
    done
  done

  "$cmd" -t "$table" -F "$chain" 2>/dev/null || true
  "$cmd" -t "$table" -X "$chain" 2>/dev/null || true
}

KNOWN_UIDS="$(collect_uids)"

remove_chain iptables nat "$CHAIN_TCP" "$KNOWN_UIDS"
remove_chain iptables filter "$CHAIN_KILL" "$KNOWN_UIDS"
remove_chain ip6tables filter "$CHAIN_V6" "$KNOWN_UIDS"

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] stop sing-box PID from $PID_FILE and clean $UID_FILE"
  echo "DRY_RUN_STOP_OK"
  exit 0
fi

if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if is_uint "$PID" && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    i=0
    while [ "$i" -lt 6 ]; do
      kill -0 "$PID" 2>/dev/null || break
      sleep 0.5 2>/dev/null || sleep 1
      i=$((i + 1))
    done
    kill -9 "$PID" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
fi
rm -f "$UID_FILE"

echo "STOPPED_OK"
