#!/system/bin/sh
# Per-UID transparent proxy starter (sing-box v2) with Fail-Closed Kill-Switch.
# Redirects ONLY the target Android app UID via sing-box redirect inbound;
# leaves ADB, Frida, loopback, RFC1918/LAN, and all other UIDs untouched.
# Blocks IPv6 and UDP/QUIC leaks for the target UID. If sing-box fails to
# start or dies later, target UID outbound traffic stays Fail-Closed.
set -eu

DIR="${PROXY_DIR:-/data/adb/xhs-proxy}"
DRY_RUN="${DRY_RUN:-0}"
ARG_PACKAGE=""
ARG_PORT=""

usage() {
  cat <<'USAGE'
Usage: start.sh [--dir <path>] [--package <android.pkg>] [--port <listen_port>] [--dry-run]
Environment overrides: PROXY_DIR, TARGET_PACKAGE, TARGET_UID, LISTEN_PORT,
                       SING_BOX_BIN, CONFIG_FILE, PROC_NET_TCP, WAIT_TICKS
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
    --port)
      [ "$#" -ge 2 ] || { echo "ERROR: --port requires a value" >&2; exit 2; }
      ARG_PORT="$2"; shift 2 ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

# Load optional non-secret runtime settings written by install.sh.
if [ -r "$DIR/proxy.env" ]; then
  # shellcheck disable=SC1091
  . "$DIR/proxy.env"
fi

TARGET_PACKAGE="${ARG_PACKAGE:-${TARGET_PACKAGE:-com.xingin.xhs}}"
SING_BOX_BIN="${SING_BOX_BIN:-$DIR/sing-box}"
CONFIG_FILE="${CONFIG_FILE:-$DIR/config.json}"
PID_FILE="${PID_FILE:-$DIR/sing-box.pid}"
UID_FILE="${UID_FILE:-$DIR/active.uid}"
LOG_FILE="${LOG_FILE:-$DIR/sing-box.log}"
PROC_NET_TCP="${PROC_NET_TCP:-/proc/net/tcp}"
WAIT_TICKS="${WAIT_TICKS:-10}"

CHAIN_TCP="XHS_PROXY_TCP"
CHAIN_KILL="XHS_PROXY_KILL"
CHAIN_V6="XHS_PROXY_V6KILL"
LAN_BYPASS_TCP="127.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 224.0.0.0/4 240.0.0.0/4"
LAN_BYPASS_KILL="127.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16"

is_uint() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

is_valid_pkg() {
  case "$1" in
    ''|*[!A-Za-z0-9._]*) return 1 ;;
    *.*) return 0 ;;
    *) return 1 ;;
  esac
}

run_cmd() {
  if [ "$DRY_RUN" = "1" ]; then
    printf '[dry-run] %s\n' "$*"
    return 0
  fi
  "$@"
}

sleep_tick() {
  sleep 0.5 2>/dev/null || sleep 1
}

detect_config_port() {
  if [ -r "$CONFIG_FILE" ]; then
    sed -n 's/.*"listen_port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$CONFIG_FILE" | head -n 1
  fi
}

if [ -n "$ARG_PORT" ]; then
  LISTEN_PORT="$ARG_PORT"
elif [ -z "${LISTEN_PORT:-}" ]; then
  CFG_PORT="$(detect_config_port || true)"
  LISTEN_PORT="${CFG_PORT:-1536}"
fi

if ! is_valid_pkg "$TARGET_PACKAGE"; then
  echo "ERROR: invalid target package name: $TARGET_PACKAGE" >&2
  exit 2
fi
if ! is_uint "$LISTEN_PORT" || [ "$LISTEN_PORT" -lt 1 ] || [ "$LISTEN_PORT" -gt 65535 ]; then
  echo "ERROR: invalid listen port: $LISTEN_PORT" >&2
  exit 2
fi

resolve_uid() {
  uid=""
  if [ -n "${TARGET_UID:-}" ]; then
    uid="$TARGET_UID"
  fi
  if [ -z "$uid" ] && command -v pm >/dev/null 2>&1; then
    escaped_pkg="$(printf '%s' "$TARGET_PACKAGE" | sed 's/\./\\./g')"
    uid="$(pm list packages -U "$TARGET_PACKAGE" 2>/dev/null \
      | grep -E "^package:${escaped_pkg}[[:space:]]" \
      | sed -n 's/.*uid:\([0-9][0-9]*\).*/\1/p' \
      | head -n 1 || true)"
  fi
  if [ -z "$uid" ] && command -v dumpsys >/dev/null 2>&1; then
    uid="$(dumpsys package "$TARGET_PACKAGE" 2>/dev/null \
      | sed -n 's/.*userId=\([0-9][0-9]*\).*/\1/p' \
      | head -n 1 || true)"
  fi
  if [ -z "$uid" ] && [ -d "/data/data/$TARGET_PACKAGE" ] && command -v stat >/dev/null 2>&1; then
    uid="$(stat -c '%u' "/data/data/$TARGET_PACKAGE" 2>/dev/null || true)"
  fi
  printf '%s' "$uid"
}

APP_UID="$(resolve_uid)"
if ! is_uint "$APP_UID" || [ "$APP_UID" -lt 10000 ]; then
  echo "ERROR: could not resolve valid Android app UID (>=10000) for $TARGET_PACKAGE (got '${APP_UID:-empty}')" >&2
  exit 1
fi

detach_chain_jumps() {
  cmd="$1"
  table="$2"
  chain="$3"
  [ "$DRY_RUN" = "1" ] && return 0
  old_uids="$("$cmd" -t "$table" -S OUTPUT 2>/dev/null \
    | grep " -j $chain\$" \
    | sed -n 's/.*--uid-owner \([0-9][0-9]*\).*/\1/p' || true)"
  for old in $old_uids; do
    n=0
    while [ "$n" -lt 20 ] && "$cmd" -t "$table" -D OUTPUT -m owner --uid-owner "$old" -j "$chain" 2>/dev/null; do
      n=$((n + 1))
    done
  done
}

install_fail_closed_rules() {
  # Mode: "strict" blocks even TCP during startup or failure; "proxy" allows redirected TCP only.
  mode="$1"

  # 1. Filter chain (IPv4 Fail-Closed: block UDP/QUIC and non-TCP; block TCP too when strict)
  run_cmd iptables -t filter -N "$CHAIN_KILL" 2>/dev/null || true
  run_cmd iptables -t filter -F "$CHAIN_KILL"
  run_cmd iptables -t filter -A "$CHAIN_KILL" -o lo -j RETURN
  for cidr in $LAN_BYPASS_KILL; do
    run_cmd iptables -t filter -A "$CHAIN_KILL" -d "$cidr" -j RETURN
  done
  run_cmd iptables -t filter -A "$CHAIN_KILL" -p udp -j REJECT --reject-with icmp-port-unreachable
  if [ "$mode" = "strict" ]; then
    run_cmd iptables -t filter -A "$CHAIN_KILL" -p tcp -j REJECT --reject-with tcp-reset
  fi
  run_cmd iptables -t filter -A "$CHAIN_KILL" ! -p tcp -j REJECT
  detach_chain_jumps iptables filter "$CHAIN_KILL"
  run_cmd iptables -t filter -I OUTPUT 1 -m owner --uid-owner "$APP_UID" -j "$CHAIN_KILL"

  # 2. IPv6 Filter chain (Fail-Closed: block all non-loopback/link-local IPv6 for target UID)
  run_cmd ip6tables -t filter -N "$CHAIN_V6" 2>/dev/null || true
  run_cmd ip6tables -t filter -F "$CHAIN_V6"
  run_cmd ip6tables -t filter -A "$CHAIN_V6" -o lo -j RETURN
  run_cmd ip6tables -t filter -A "$CHAIN_V6" -d ::1/128 -j RETURN
  run_cmd ip6tables -t filter -A "$CHAIN_V6" -d fe80::/10 -j RETURN
  run_cmd ip6tables -t filter -A "$CHAIN_V6" -j REJECT --reject-with icmp6-adm-prohibited
  detach_chain_jumps ip6tables filter "$CHAIN_V6"
  run_cmd ip6tables -t filter -I OUTPUT 1 -m owner --uid-owner "$APP_UID" -j "$CHAIN_V6"

  # 3. NAT chain (IPv4 TCP redirect for target UID only; loopback & LAN bypassed)
  run_cmd iptables -t nat -N "$CHAIN_TCP" 2>/dev/null || true
  run_cmd iptables -t nat -F "$CHAIN_TCP"
  for cidr in $LAN_BYPASS_TCP; do
    run_cmd iptables -t nat -A "$CHAIN_TCP" -d "$cidr" -j RETURN
  done
  run_cmd iptables -t nat -A "$CHAIN_TCP" -p tcp -j REDIRECT --to-ports "$LISTEN_PORT"
  detach_chain_jumps iptables nat "$CHAIN_TCP"
  run_cmd iptables -t nat -I OUTPUT 1 -m owner --uid-owner "$APP_UID" -j "$CHAIN_TCP"
}

stop_existing_singbox() {
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] stop existing sing-box PID from $PID_FILE"
    return 0
  fi
  if [ -f "$PID_FILE" ]; then
    old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if is_uint "$old_pid" && kill -0 "$old_pid" 2>/dev/null; then
      kill "$old_pid" 2>/dev/null || true
      i=0
      while [ "$i" -lt 6 ]; do
        kill -0 "$old_pid" 2>/dev/null || break
        sleep_tick
        i=$((i + 1))
      done
      kill -9 "$old_pid" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
  fi
}

rotate_log() {
  [ "$DRY_RUN" = "1" ] && return 0
  if [ -f "$LOG_FILE" ]; then
    log_bytes="$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)"
    if is_uint "$log_bytes" && [ "$log_bytes" -gt 2097152 ]; then
      mv -f "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || true
    fi
  fi
}

# Step 1: Arm strict Fail-Closed Kill-Switch FIRST so target UID can NEVER leak to Wi-Fi
# even if config check or sing-box startup fails.
install_fail_closed_rules strict
if [ "$DRY_RUN" != "1" ]; then
  umask 077
  printf '%s\n' "$APP_UID" > "$UID_FILE"
fi

# Step 2: Validate binary & config before launching sing-box.
if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] verify binary=$SING_BOX_BIN config=$CONFIG_FILE"
  echo "[dry-run] $SING_BOX_BIN check -c $CONFIG_FILE"
  echo "[dry-run] launch $SING_BOX_BIN run -c $CONFIG_FILE (listen 127.0.0.1:$LISTEN_PORT)"
  install_fail_closed_rules proxy
  echo "DRY_RUN_OK pkg=$TARGET_PACKAGE uid=$APP_UID port=$LISTEN_PORT"
  exit 0
fi

if [ ! -x "$SING_BOX_BIN" ]; then
  echo "FAIL_CLOSED: sing-box binary missing or not executable: $SING_BOX_BIN (uid=$APP_UID remains blocked)" >&2
  exit 1
fi
if [ ! -r "$CONFIG_FILE" ]; then
  echo "FAIL_CLOSED: config file missing or unreadable: $CONFIG_FILE (uid=$APP_UID remains blocked)" >&2
  exit 1
fi
chmod 600 "$CONFIG_FILE" 2>/dev/null || true

stop_existing_singbox
rotate_log

if ! "$SING_BOX_BIN" check -c "$CONFIG_FILE"; then
  echo "FAIL_CLOSED: sing-box config check failed (uid=$APP_UID remains blocked)" >&2
  exit 1
fi

nohup "$SING_BOX_BIN" run -c "$CONFIG_FILE" >/dev/null 2>&1 &
SB_PID="$!"
printf '%s\n' "$SB_PID" > "$PID_FILE"

# Step 3: Wait for sing-box to listen on 127.0.0.1:$LISTEN_PORT.
PORT_HEX="$(printf '%04X' "$LISTEN_PORT")"
READY=0
i=0
while [ "$i" -lt "$WAIT_TICKS" ]; do
  if ! kill -0 "$SB_PID" 2>/dev/null; then
    break
  fi
  if [ -r "$PROC_NET_TCP" ] && grep -Eiq ":${PORT_HEX}[[:space:]]+00000000:0000[[:space:]]+0A([[:space:]]|$)" "$PROC_NET_TCP" 2>/dev/null; then
    READY=1
    break
  fi
  sleep_tick
  i=$((i + 1))
done

if [ "$READY" != "1" ]; then
  kill "$SB_PID" 2>/dev/null || true
  rm -f "$PID_FILE"
  echo "FAIL_CLOSED: sing-box failed to listen on 127.0.0.1:$LISTEN_PORT (uid=$APP_UID remains blocked)" >&2
  tail -n 30 "$LOG_FILE" >&2 2>/dev/null || true
  exit 1
fi

# Step 4: Switch filter chain from startup strict mode to steady proxy mode.
# In steady mode, all non-LAN TCP is still redirected to 127.0.0.1:$LISTEN_PORT
# (which fails closed with ECONNREFUSED if sing-box ever exits), while UDP/QUIC
# and IPv6 remain rejected.
install_fail_closed_rules proxy
echo "STARTED_OK pkg=$TARGET_PACKAGE uid=$APP_UID port=$LISTEN_PORT pid=$SB_PID"
