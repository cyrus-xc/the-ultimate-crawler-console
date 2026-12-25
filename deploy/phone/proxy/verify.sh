#!/usr/bin/env sh
# Read-only verification script for sing-box v2 per-UID transparent proxy.
# Checks: sing-box process liveness, dedicated iptables/ip6tables chains,
# Fail-Closed kill-switch rules, config.json 0600 permissions, and UID vs shell
# egress IP separation for one or more target packages.
# Never mutates device state or runs `adb kill-server`.
set -eu

ADB_BIN="${ADB_PATH:-adb}"
SERIAL=""
ARG_PACKAGE=""
ARG_PACKAGES=""
PROXY_DIR="${PROXY_DIR:-/data/adb/xhs-proxy}"
CHECK_URL="${CHECK_URL:-https://myip.ipip.net}"
SKIP_EGRESS=0
DRY_RUN=0

usage() {
  cat <<'USAGE'
Usage: verify.sh --serial <adb_serial> [options]

Options:
  --serial <serial>         Target Android device serial (required)
  --package <pkg>           Target Android package (default: com.xingin.xhs)
  --packages "<p1 p2 ...>"  Space/comma-separated target Android packages
  --proxy-dir <path>        Device proxy dir (default: /data/adb/xhs-proxy)
  --check-url <url>         Pluggable egress IP check URL (default: https://myip.ipip.net)
  --skip-egress             Skip live network egress comparison (check process + rules only)
  --dry-run                 Preview read-only ADB checks without executing them
  -h, --help                Show help
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      [ "$#" -ge 2 ] || { echo "ERROR: --serial requires a value" >&2; exit 2; }
      SERIAL="$2"; shift 2 ;;
    --package)
      [ "$#" -ge 2 ] || { echo "ERROR: --package requires a value" >&2; exit 2; }
      ARG_PACKAGE="$2"; shift 2 ;;
    --packages)
      [ "$#" -ge 2 ] || { echo "ERROR: --packages requires a value" >&2; exit 2; }
      ARG_PACKAGES="$2"; shift 2 ;;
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

contains_word() {
  case " $1 " in
    *" $2 "*) return 0 ;;
    *) return 1 ;;
  esac
}

join_csv() {
  out=""
  for item in $1; do
    if [ -z "$out" ]; then out="$item"; else out="$out,$item"; fi
  done
  printf '%s' "$out"
}

case "$SERIAL" in
  ''|*[!A-Za-z0-9._:-]*)
    echo "ERROR: valid --serial is required" >&2; exit 2 ;;
esac

if [ -n "$ARG_PACKAGES" ]; then
  RAW_PACKAGES="$ARG_PACKAGES"
elif [ -n "$ARG_PACKAGE" ]; then
  RAW_PACKAGES="$ARG_PACKAGE"
elif [ -n "${TARGET_PACKAGES:-}" ]; then
  RAW_PACKAGES="$TARGET_PACKAGES"
else
  RAW_PACKAGES="${TARGET_PACKAGE:-com.xingin.xhs}"
fi

TARGET_PACKAGES=""
PKG_COUNT=0
for pkg in $(printf '%s' "$RAW_PACKAGES" | tr ',' ' '); do
  case "$pkg" in
    ''|*[!A-Za-z0-9._]*)
      echo "ERROR: invalid --package: $pkg" >&2; exit 2 ;;
    *.*) ;;
    *)
      echo "ERROR: invalid --package: $pkg" >&2; exit 2 ;;
  esac
  if ! contains_word "$TARGET_PACKAGES" "$pkg"; then
    if [ -z "$TARGET_PACKAGES" ]; then TARGET_PACKAGES="$pkg"; else TARGET_PACKAGES="$TARGET_PACKAGES $pkg"; fi
    PKG_COUNT=$((PKG_COUNT + 1))
  fi
done
if [ "$PKG_COUNT" -eq 0 ]; then
  echo "ERROR: invalid --package: ${RAW_PACKAGES:-empty}" >&2; exit 2
fi
PKG_CSV="$(join_csv "$TARGET_PACKAGES")"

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
  echo "DRY_RUN_VERIFY serial=$SERIAL pkg=$PKG_CSV url=$CHECK_URL"
  echo "[dry-run] $ADB_BIN -s $SERIAL shell pidof sing-box"
  for pkg in $TARGET_PACKAGES; do
    echo "[dry-run] $ADB_BIN -s $SERIAL shell pm list packages -U $pkg"
  done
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

# 2. Resolve target app UID(s) dynamically
APP_UIDS=""
UID_FAILS=""
for pkg in $TARGET_PACKAGES; do
  ESCAPED_PKG="$(printf '%s' "$pkg" | sed 's/\./\\./g')"
  uid="$("$ADB_BIN" -s "$SERIAL" shell pm list packages -U "$pkg" 2>/dev/null \
    | tr -d '\r' \
    | grep -E "^package:${ESCAPED_PKG}[[:space:]]" \
    | sed -n 's/.*uid:\([0-9][0-9]*\).*/\1/p' \
    | head -n 1 || true)"
  case "$uid" in
    ''|*[!0-9]*)
      UID_FAILS="$UID_FAILS ${pkg}:unresolved" ;;
    *)
      if [ "$uid" -ge 10000 ]; then
        if ! contains_word "$APP_UIDS" "$uid"; then
          if [ -z "$APP_UIDS" ]; then APP_UIDS="$uid"; else APP_UIDS="$APP_UIDS $uid"; fi
        fi
      else
        UID_FAILS="$UID_FAILS ${pkg}:invalid_uid=$uid"
      fi ;;
  esac
done

UID_CSV="$(join_csv "$APP_UIDS")"
if [ -n "$UID_FAILS" ] || [ -z "$APP_UIDS" ]; then
  report app_uid FAIL "unresolved${UID_FAILS}"
else
  report app_uid PASS "pkg=$PKG_CSV uid=$UID_CSV"
fi

# 3. NAT redirect chain
NAT_RULES="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'iptables -t nat -S OUTPUT; iptables -t nat -S XHS_PROXY_TCP'" 2>/dev/null | tr -d '\r' || true)"
NAT_MISSING=""
for uid in $APP_UIDS; do
  if ! printf '%s\n' "$NAT_RULES" | grep -q -- "--uid-owner $uid -j XHS_PROXY_TCP"; then
    NAT_MISSING="$NAT_MISSING $uid"
  fi
done
if [ -n "$APP_UIDS" ] && [ -z "$NAT_MISSING" ] \
  && printf '%s\n' "$NAT_RULES" | grep -q -- "-A XHS_PROXY_TCP .* -j REDIRECT --to-ports "; then
  report iptables_tcp PASS "uid=$UID_CSV chain=XHS_PROXY_TCP"
else
  report iptables_tcp FAIL "missing_redirect_chain_or_jump missing_uids=$(join_csv "$NAT_MISSING")"
fi

# 4. Fail-Closed IPv4 non-TCP/QUIC kill chain
KILL_RULES="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'iptables -t filter -S OUTPUT; iptables -t filter -S XHS_PROXY_KILL'" 2>/dev/null | tr -d '\r' || true)"
KILL_MISSING=""
for uid in $APP_UIDS; do
  if ! printf '%s\n' "$KILL_RULES" | grep -q -- "--uid-owner $uid -j XHS_PROXY_KILL"; then
    KILL_MISSING="$KILL_MISSING $uid"
  fi
done
if [ -n "$APP_UIDS" ] && [ -z "$KILL_MISSING" ] \
  && printf '%s\n' "$KILL_RULES" | grep -q -- "-A XHS_PROXY_KILL -p udp -j REJECT"; then
  report fail_closed_kill PASS "uid=$UID_CSV chain=XHS_PROXY_KILL"
else
  report fail_closed_kill FAIL "missing_kill_chain_or_udp_reject missing_uids=$(join_csv "$KILL_MISSING")"
fi

# 5. IPv6 Fail-Closed kill chain
V6_RULES="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'ip6tables -t filter -S OUTPUT; ip6tables -t filter -S XHS_PROXY_V6KILL'" 2>/dev/null | tr -d '\r' || true)"
V6_MISSING=""
for uid in $APP_UIDS; do
  if ! printf '%s\n' "$V6_RULES" | grep -q -- "--uid-owner $uid -j XHS_PROXY_V6KILL"; then
    V6_MISSING="$V6_MISSING $uid"
  fi
done
if [ -n "$APP_UIDS" ] && [ -z "$V6_MISSING" ] \
  && printf '%s\n' "$V6_RULES" | grep -q -- "-A XHS_PROXY_V6KILL -j REJECT"; then
  report ip6_kill PASS "uid=$UID_CSV chain=XHS_PROXY_V6KILL"
else
  report ip6_kill FAIL "missing_ip6_kill_chain missing_uids=$(join_csv "$V6_MISSING")"
fi

# 6. Config file permissions (must be 600)
CFG_MODE="$("$ADB_BIN" -s "$SERIAL" shell "su -c 'stat -c %a $PROXY_DIR/config.json'" 2>/dev/null | tr -d '\r\n ' || true)"
if [ "$CFG_MODE" = "600" ]; then
  report config_mode PASS "mode=600"
else
  report config_mode FAIL "expected=600 actual=${CFG_MODE:-missing}"
fi

probe_uid_ip() {
  probe_uid="$1"
  raw="$("$ADB_BIN" -s "$SERIAL" shell "su $probe_uid -c 'curl -4 -fsS -m 10 \"$CHECK_URL\"'" 2>/dev/null | tr -d '\r' || true)"
  ip="$(extract_ipv4 "$raw")"
  if [ -z "$ip" ]; then
    # MagiskSU `su <uid>` drops Android's `inet` group (3003), blocking /dev/socket/dnsproxyd;
    # retry with `-g 3003` so DNS and AF_INET match real app processes with INTERNET permission.
    raw="$("$ADB_BIN" -s "$SERIAL" shell "su $probe_uid -g 3003 -c 'curl -4 -fsS -m 10 \"$CHECK_URL\"'" 2>/dev/null | tr -d '\r' || true)"
    ip="$(extract_ipv4 "$raw")"
  fi
  printf '%s' "$ip"
}

# 7. Egress IP separation (each target UID vs shell)
if [ "$SKIP_EGRESS" != "1" ]; then
  if [ -z "$APP_UIDS" ]; then
    report egress_separation FAIL "skipped_no_uid"
  else
    SHELL_RAW="$("$ADB_BIN" -s "$SERIAL" shell "curl -4 -fsS -m 10 '$CHECK_URL'" 2>/dev/null | tr -d '\r' || true)"
    SHELL_IP="$(extract_ipv4 "$SHELL_RAW")"
    if [ "$PKG_COUNT" -eq 1 ]; then
      APP_IP="$(probe_uid_ip "$APP_UIDS")"
      if [ -z "$APP_IP" ]; then
        report egress_separation FAIL "app_egress_unavailable"
      elif [ -z "$SHELL_IP" ]; then
        report egress_separation FAIL "shell_egress_unavailable app_ip=$APP_IP"
      elif [ "$APP_IP" = "$SHELL_IP" ]; then
        report egress_separation FAIL "ip_leak_detected app_ip=$APP_IP shell_ip=$SHELL_IP"
      else
        report egress_separation PASS "app_ip=$APP_IP shell_ip=$SHELL_IP"
      fi
    else
      EGRESS_FAILS=""
      EGRESS_SUMMARY=""
      for uid in $APP_UIDS; do
        APP_IP="$(probe_uid_ip "$uid")"
        if [ -z "$APP_IP" ]; then
          report "egress_uid_$uid" FAIL "app_egress_unavailable"
          EGRESS_FAILS="$EGRESS_FAILS ${uid}:unavailable"
        elif [ -z "$SHELL_IP" ]; then
          report "egress_uid_$uid" FAIL "shell_egress_unavailable app_ip=$APP_IP"
          EGRESS_FAILS="$EGRESS_FAILS ${uid}:no_shell_ip"
        elif [ "$APP_IP" = "$SHELL_IP" ]; then
          report "egress_uid_$uid" FAIL "ip_leak_detected app_ip=$APP_IP shell_ip=$SHELL_IP"
          EGRESS_FAILS="$EGRESS_FAILS ${uid}:ip_leak"
        else
          report "egress_uid_$uid" PASS "app_ip=$APP_IP shell_ip=$SHELL_IP"
          EGRESS_SUMMARY="$EGRESS_SUMMARY ${uid}=${APP_IP}"
        fi
      done
      if [ -z "$EGRESS_FAILS" ]; then
        report egress_separation PASS "shell_ip=$SHELL_IP uids=$(join_csv "$EGRESS_SUMMARY")"
      else
        report egress_separation FAIL "failed=$(join_csv "$EGRESS_FAILS") shell_ip=${SHELL_IP:-missing}"
      fi
    fi
  fi
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "VERIFY_FAILED failures=$FAILURES serial=$SERIAL"
  exit 1
fi
echo "VERIFY_OK serial=$SERIAL pkg=$PKG_CSV"
