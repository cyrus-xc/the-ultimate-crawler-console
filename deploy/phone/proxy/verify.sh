#!/usr/bin/env sh
# Read-only verification script for sing-box v2 per-UID transparent proxy.
# Checks: sing-box process liveness, dedicated iptables/ip6tables chains,
# Fail-Closed kill-switch rules, config.json 0600 permissions, and UID vs shell
# egress IP separation. Never mutates device state or runs `adb kill-server`.
set -eu

ADB_BIN="${ADB_PATH:-adb}"
SERIAL=""
TARGET_PACKAGE="${TARGET_PACKAGE:-com.xingin.xhs}"
PROXY_DIR="${PROXY_DIR:-/data/adb/xhs-proxy}"
CHECK_URL="${CHECK_URL:-https://myip.ipip.net}"
SKIP_EGRESS=0
DRY_RUN=0

usage() {
  cat <<'USAGE'
Usage: verify.sh --serial <adb_serial> [options]

Options:
  --serial <serial>      Target Android device serial (required)
  --package <pkg>        Target Android package (default: com.xingin.xhs)
  --proxy-dir <path>     Device proxy dir (default: /data/adb/xhs-proxy)
  --check-url <url>      Pluggable egress IP check URL (default: https://myip.ipip.net)
  --skip-egress          Skip live network egress comparison (check process + rules only)
  --dry-run              Preview read-only ADB checks without executing them
  -h, --help             Show help
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      [ "$#" -ge 2 ] || { echo "ERROR: --serial requires a value" >&2; exit 2; }
      SERIAL="$2"; shift 2 ;;
    --package)
      [ "$#" -ge 2 ] || { echo "ERROR: --package requires a value" >&2; exit 2; }
      TARGET_PACKAGE="$2"; shift 2 ;;
    --proxy-dir)
      [ "$#" -ge 2 ] || { echo "ERROR: --proxy-dir requires a value" >&2; exit 2; }
      PROXY_DIR="$2"; shift 2 ;;
    --check-url)
      [ "$#" -ge 2 ] || { echo "ERROR: --check-url requires a value" >&2; exit 2; }
      CHECK_URL="$2"; shift 2 ;;
    --skip-egress)
      SKIP_EGRESS=1; shift ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$SERIAL" in
  ''|*[!A-Za-z0-9._:-]*)
    echo "ERROR: valid --serial is required" >&2; exit 2 ;;
esac
case "$TARGET_PACKAGE" in
  ''|*[!A-Za-z0-9._]*)
    echo "ERROR: invalid --package: $TARGET_PACKAGE" >&2; exit 2 ;;
esac
case "$PROXY_DIR" in
  /*)
    case "$PROXY_DIR" in
      *[!A-Za-z0-9._/-]*|*..*) echo "ERROR: invalid --proxy-dir: $PROXY_DIR" >&2; exit 2 ;;
    esac ;;
  *) echo "ERROR: invalid --proxy-dir: $PROXY_DIR" >&2; exit 2 ;;
esac
case "$CHECK_URL" in
  http://*|https://*)
    case "$CHECK_URL" in
      *[!A-Za-z0-9._:/?=\&%-]*)
        echo "ERROR: unsafe characters in --check-url" >&2; exit 2 ;;
    esac ;;
  *) echo "ERROR: --check-url must start with http:// or https://" >&2; exit 2 ;;
esac

if [ "$DRY_RUN" = "1" ]; then
  echo "DRY_RUN_VERIFY serial=$SERIAL pkg=$TARGET_PACKAGE url=$CHECK_URL"
  echo "[dry-run] $ADB_BIN -s $SERIAL shell pidof sing-box"
  echo "[dry-run] $ADB_BIN -s $SERIAL shell pm list packages -U $TARGET_PACKAGE"
  echo "[dry-run] $ADB_BIN -s $SERIAL shell su -c 'iptables -t nat -S OUTPUT; iptables -t nat -S XHS_PROXY_TCP'"
  echo "[dry-run] $ADB_BIN -s $SERIAL shell su -c 'iptables -t filter -S OUTPUT; iptables -t filter -S XHS_PROXY_KILL'"
  echo "[dry-run] $ADB_BIN -s $SERIAL shell su -c 'ip6tables -t filter -S OUTPUT; ip6tables -t filter -S XHS_PROXY_V6KILL'"
  echo "[dry-run] $ADB_BIN -s $SERIAL shell su -c 'stat -c %a $PROXY_DIR/config.json'"
  if [ "$SKIP_EGRESS" != "1" ]; then
    echo "[dry-run] compare egress IP: su <app_uid> -c curl $CHECK_URL vs shell curl $CHECK_URL"
  fi
  echo "DRY_RUN_OK"
  exit 0
fi

FAILURES=0
report() {
  name="$1"
  status="$2"
  detail="$3"
  printf 'CHECK %s=%s %s\n' "$name" "$status" "$detail"
  if [ "$status" != "PASS" ]; then
    FAILURES=$((FAILURES + 1))
  fi
}

extract_ipv4() {
  printf '%s\n' "$1" | grep -Eo '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -n 1 || true
}

# 1. Process liveness
PIDS="$("$ADB_BIN" -s "$SERIAL" shell pidof sing-box 2>/dev/null | tr -d '\r' | xargs 2>/dev/null || true)"
case "$PIDS" in
  ''|*[!0-9\ ]*)
    report pidof_sing_box FAIL "not_running" ;;
  *)
    report pidof_sing_box PASS "pids=$PIDS" ;;
esac

# 2. Resolve target app UID dynamically
ESCAPED_PKG="$(printf '%s' "$TARGET_PACKAGE" | sed 's/\./\\./g')"
APP_UID="$("$ADB_BIN" -s "$SERIAL" shell pm list packages -U "$TARGET_PACKAGE" 2>/dev/null \
  | tr -d '\r' \
  | grep -E "^package:${ESCAPED_PKG}[[:space:]]" \
  | sed -n 's/.*uid:\([0-9][0-9]*\).*/\1/p' \
  | head -n 1 || true)"
case "$APP_UID" in
  ''|*[!0-9]*)
    report app_uid FAIL "unresolved pkg=$TARGET_PACKAGE"
    APP_UID="" ;;
  *)
    if [ "$APP_UID" -ge 10000 ]; then
      report app_uid PASS "pkg=$TARGET_PACKAGE uid=$APP_UID"
    else
      report app_uid FAIL "invalid_uid=$APP_UID"
      APP_UID=""
    fi ;;
esac

# 3. NAT redirect chain
NAT_RULES="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'iptables -t nat -S OUTPUT; iptables -t nat -S XHS_PROXY_TCP'" 2>/dev/null | tr -d '\r' || true)"
if [ -n "$APP_UID" ] \
  && printf '%s\n' "$NAT_RULES" | grep -q -- "--uid-owner $APP_UID -j XHS_PROXY_TCP" \
  && printf '%s\n' "$NAT_RULES" | grep -q -- "-A XHS_PROXY_TCP .* -j REDIRECT --to-ports "; then
  report iptables_tcp PASS "uid=$APP_UID chain=XHS_PROXY_TCP"
else
  report iptables_tcp FAIL "missing_redirect_chain_or_jump"
fi

# 4. Fail-Closed IPv4 non-TCP/QUIC kill chain
KILL_RULES="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'iptables -t filter -S OUTPUT; iptables -t filter -S XHS_PROXY_KILL'" 2>/dev/null | tr -d '\r' || true)"
if [ -n "$APP_UID" ] \
  && printf '%s\n' "$KILL_RULES" | grep -q -- "--uid-owner $APP_UID -j XHS_PROXY_KILL" \
  && printf '%s\n' "$KILL_RULES" | grep -q -- "-A XHS_PROXY_KILL -p udp -j REJECT"; then
  report fail_closed_kill PASS "uid=$APP_UID chain=XHS_PROXY_KILL"
else
  report fail_closed_kill FAIL "missing_kill_chain_or_udp_reject"
fi

# 5. IPv6 Fail-Closed kill chain
V6_RULES="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'ip6tables -t filter -S OUTPUT; ip6tables -t filter -S XHS_PROXY_V6KILL'" 2>/dev/null | tr -d '\r' || true)"
if [ -n "$APP_UID" ] \
  && printf '%s\n' "$V6_RULES" | grep -q -- "--uid-owner $APP_UID -j XHS_PROXY_V6KILL" \
  && printf '%s\n' "$V6_RULES" | grep -q -- "-A XHS_PROXY_V6KILL -j REJECT"; then
  report ip6_kill PASS "uid=$APP_UID chain=XHS_PROXY_V6KILL"
else
  report ip6_kill FAIL "missing_ip6_kill_chain"
fi

# 6. Config file permissions (must be 600)
CFG_MODE="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'stat -c %a $PROXY_DIR/config.json'" 2>/dev/null | tr -d '\r\n ' || true)"
if [ "$CFG_MODE" = "600" ]; then
  report config_mode PASS "mode=600"
else
  report config_mode FAIL "expected=600 actual=${CFG_MODE:-missing}"
fi

# 7. Egress IP separation (target UID vs shell)
if [ "$SKIP_EGRESS" != "1" ]; then
  if [ -z "$APP_UID" ]; then
    report egress_separation FAIL "skipped_no_uid"
  else
    APP_RAW="$("$ADB_BIN" -s "$SERIAL" shell "su $APP_UID -c 'curl -fsS -m 10 \"$CHECK_URL\"'" 2>/dev/null | tr -d '\r' || true)"
    SHELL_RAW="$("$ADB_BIN" -s "$SERIAL" shell "curl -fsS -m 10 '$CHECK_URL'" 2>/dev/null | tr -d '\r' || true)"
    APP_IP="$(extract_ipv4 "$APP_RAW")"
    SHELL_IP="$(extract_ipv4 "$SHELL_RAW")"
    if [ -z "$APP_IP" ]; then
      report egress_separation FAIL "app_egress_unavailable"
    elif [ -z "$SHELL_IP" ]; then
      report egress_separation FAIL "shell_egress_unavailable app_ip=$APP_IP"
    elif [ "$APP_IP" = "$SHELL_IP" ]; then
      report egress_separation FAIL "ip_leak_detected app_ip=$APP_IP shell_ip=$SHELL_IP"
    else
      report egress_separation PASS "app_ip=$APP_IP shell_ip=$SHELL_IP"
    fi
  fi
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "VERIFY_FAILED failures=$FAILURES serial=$SERIAL"
  exit 1
fi
echo "VERIFY_OK serial=$SERIAL pkg=$TARGET_PACKAGE"
