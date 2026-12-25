#!/system/bin/sh
# Magisk /data/adb/service.d/99-xhs-proxy.sh (0755)
# Waits for Android boot completion and Wi-Fi IPv4 readiness, then invokes
# /data/adb/xhs-proxy/start.sh (which loads proxy.env for single/multi-UID
# routing and enforces the Fail-Closed Kill-Switch).
set -eu

DIR="${PROXY_DIR:-/data/adb/xhs-proxy}"
BOOT_LOG="${BOOT_LOG:-$DIR/boot.log}"
WIFI_IFACE="${WIFI_IFACE:-wlan0}"
BOOT_MAX_WAIT="${BOOT_MAX_WAIT:-120}"
WIFI_MAX_WAIT="${WIFI_MAX_WAIT:-60}"

log() {
  if [ -f "$BOOT_LOG" ]; then
    sz="$(wc -c < "$BOOT_LOG" 2>/dev/null || echo 0)"
    case "$sz" in
      *[!0-9]*|'') ;;
      *) [ "$sz" -gt 262144 ] && mv -f "$BOOT_LOG" "$BOOT_LOG.1" 2>/dev/null || true ;;
    esac
  fi
  printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z' 2>/dev/null || echo 'boot')" "$*" >> "$BOOT_LOG" 2>/dev/null || true
}

elapsed=0
while [ "$elapsed" -lt "$BOOT_MAX_WAIT" ]; do
  [ "$(getprop sys.boot_completed 2>/dev/null || true)" = "1" ] && break
  sleep 2
  elapsed=$((elapsed + 2))
done
log "boot_completed=$(getprop sys.boot_completed 2>/dev/null || echo unknown) waited=${elapsed}s"

wifi_elapsed=0
wifi_ready=0
while [ "$wifi_elapsed" -lt "$WIFI_MAX_WAIT" ]; do
  if ip -4 addr show "$WIFI_IFACE" 2>/dev/null | grep -q 'inet '; then
    wifi_ready=1
    break
  fi
  sleep 2
  wifi_elapsed=$((wifi_elapsed + 2))
done
log "wifi_iface=$WIFI_IFACE wifi_ready=$wifi_ready waited=${wifi_elapsed}s"

if [ ! -r "$DIR/start.sh" ]; then
  log "ERROR missing $DIR/start.sh"
  exit 1
fi

if PROXY_DIR="$DIR" sh "$DIR/start.sh" >> "$BOOT_LOG" 2>&1; then
  log "start.sh exited 0"
else
  rc=$?
  log "ERROR start.sh exited $rc (Fail-Closed rules retained if target UIDs resolved)"
  exit "$rc"
fi
