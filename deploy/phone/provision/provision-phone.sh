#!/usr/bin/env sh
# Unified 5-phone fleet onboarding & provisioning script for rooted Android devices.
# Safe by default (--dry-run); pass --apply explicitly to mutate device configuration.
# NEVER flashes, NEVER reboots, and NEVER runs `adb kill-server`.
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
BATTERY_SCRIPT="$SCRIPT_DIR/../battery/95-charge-limit.sh"
PROXY_INSTALLER="$SCRIPT_DIR/../proxy/install.sh"
DENYLIST_SCRIPT="$SCRIPT_DIR/magisk-denylist.sh"

ADB_BIN="${ADB_PATH:-adb}"
SERIAL=""
APPLY=0
CHECK_ONLY=0
WITH_BATTERY=0
WITH_DENYLIST=0
SKIP_STABILITY=0
PROXY_CONFIG=""
SING_BOX_BIN=""
SING_BOX_SHA256=""
PACKAGES="com.xingin.xhs"
SCREEN_TIMEOUT_MS="60000"
BRIGHTNESS="25"

usage() {
  cat <<'USAGE'
Usage: provision-phone.sh --serial <adb_serial> [options]

Options:
  --serial <serial>             Target Android device serial (required)
  --dry-run                     Audit + preview changes without mutating device (default)
  --apply                       Execute requested provisioning steps on device
  --check-only                  Read-only audit only (overrides --apply)
  --with-battery                Install 95-charge-limit.sh to /data/adb/service.d/ (0755)
  --with-proxy-config <file>    Install sing-box v2 proxy kit using <file>
  --sing-box-bin <path>         Optional sing-box arm64 binary (with --with-proxy-config)
  --sing-box-sha256 <hex64>     Optional SHA-256 for --sing-box-bin
  --with-denylist               Configure Magisk DenyList via magisk-denylist.sh
  --packages <csv>              Packages for DenyList & version audit (default: com.xingin.xhs)
  --skip-stability              Skip plugged-in stay-awake & screen dim hygiene toggles
  --screen-timeout-ms <ms>      Screen timeout for hygiene toggle (default: 60000)
  --brightness <0-255>          Manual screen brightness for 24/7 dim hygiene (default: 25)
  -h, --help                    Show help
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      [ "$#" -ge 2 ] || { echo "ERROR: --serial requires a value" >&2; exit 2; }
      SERIAL="$2"; shift 2 ;;
    --dry-run)
      APPLY=0; shift ;;
    --apply)
      APPLY=1; shift ;;
    --check-only)
      CHECK_ONLY=1; shift ;;
    --with-battery)
      WITH_BATTERY=1; shift ;;
    --with-proxy-config)
      [ "$#" -ge 2 ] || { echo "ERROR: --with-proxy-config requires a value" >&2; exit 2; }
      PROXY_CONFIG="$2"; shift 2 ;;
    --sing-box-bin)
      [ "$#" -ge 2 ] || { echo "ERROR: --sing-box-bin requires a value" >&2; exit 2; }
      SING_BOX_BIN="$2"; shift 2 ;;
    --sing-box-sha256)
      [ "$#" -ge 2 ] || { echo "ERROR: --sing-box-sha256 requires a value" >&2; exit 2; }
      SING_BOX_SHA256="$2"; shift 2 ;;
    --with-denylist)
      WITH_DENYLIST=1; shift ;;
    --packages)
      [ "$#" -ge 2 ] || { echo "ERROR: --packages requires a value" >&2; exit 2; }
      PACKAGES="$2"; shift 2 ;;
    --skip-stability)
      SKIP_STABILITY=1; shift ;;
    --screen-timeout-ms)
      [ "$#" -ge 2 ] || { echo "ERROR: --screen-timeout-ms requires a value" >&2; exit 2; }
      SCREEN_TIMEOUT_MS="$2"; shift 2 ;;
    --brightness)
      [ "$#" -ge 2 ] || { echo "ERROR: --brightness requires a value" >&2; exit 2; }
      BRIGHTNESS="$2"; shift 2 ;;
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
case "$SCREEN_TIMEOUT_MS" in
  ''|*[!0-9]*) echo "ERROR: invalid --screen-timeout-ms" >&2; exit 2 ;;
esac
case "$BRIGHTNESS" in
  ''|*[!0-9]*) echo "ERROR: invalid --brightness" >&2; exit 2 ;;
esac
if [ "$BRIGHTNESS" -gt 255 ]; then
  echo "ERROR: --brightness must be 0..255" >&2; exit 2
fi
OLD_IFS_CHK="$IFS"
IFS=','
PKG_CHK_COUNT=0
for pkg in $PACKAGES; do
  case "$pkg" in
    ''|*[!A-Za-z0-9._]*)
      IFS="$OLD_IFS_CHK"; echo "ERROR: invalid package in --packages: '$pkg'" >&2; exit 2 ;;
    *.*)
      PKG_CHK_COUNT=$((PKG_CHK_COUNT + 1)) ;;
    *)
      IFS="$OLD_IFS_CHK"; echo "ERROR: invalid package in --packages: '$pkg'" >&2; exit 2 ;;
  esac
done
IFS="$OLD_IFS_CHK"
if [ "$PKG_CHK_COUNT" -eq 0 ]; then
  echo "ERROR: --packages must include at least one package" >&2; exit 2
fi
if [ -n "$PROXY_CONFIG" ] && [ ! -r "$PROXY_CONFIG" ]; then
  echo "ERROR: --with-proxy-config file not readable: $PROXY_CONFIG" >&2
  exit 1
fi

adb_sh() {
  "$ADB_BIN" -s "$SERIAL" shell "$1" 2>/dev/null | tr -d '\r'
}

# ---- Phase 1: Read-only Hardware, OS, Root, Frida & App Audit ----
STATE="$("$ADB_BIN" -s "$SERIAL" get-state 2>/dev/null | tr -d '\r' || true)"
if [ "$STATE" != "device" ]; then
  echo "ERROR: device $SERIAL is not online (state='${STATE:-offline}')" >&2
  exit 1
fi

MODEL="$(adb_sh "getprop ro.product.model" || true)"
RELEASE="$(adb_sh "getprop ro.build.version.release" || true)"
SDK="$(adb_sh "getprop ro.build.version.sdk" || true)"
ABI="$(adb_sh "getprop ro.product.cpu.abi" || true)"
SU_VER="$(adb_sh "su -v" | head -n 1 || true)"
MAGISK_VER="$(adb_sh "su -c 'magisk -v'" | head -n 1 || true)"

BATT_DUMP="$(adb_sh "dumpsys battery" || true)"
BATT_LEVEL="$(printf '%s\n' "$BATT_DUMP" | sed -n 's/^[[:space:]]*level:[[:space:]]*\([0-9]*\).*/\1/p' | head -n 1 || true)"
BATT_TEMP="$(printf '%s\n' "$BATT_DUMP" | sed -n 's/^[[:space:]]*temperature:[[:space:]]*\([0-9-]*\).*/\1/p' | head -n 1 || true)"
BATT_USB="$(printf '%s\n' "$BATT_DUMP" | sed -n 's/^[[:space:]]*USB powered:[[:space:]]*\([a-zA-Z]*\).*/\1/p' | head -n 1 || true)"
BATT_AC="$(printf '%s\n' "$BATT_DUMP" | sed -n 's/^[[:space:]]*AC powered:[[:space:]]*\([a-zA-Z]*\).*/\1/p' | head -n 1 || true)"

FRIDA_FILES="$(adb_sh "ls /data/local/tmp/*frida* 2>/dev/null" | tr '\n' ' ' | xargs 2>/dev/null || true)"
FRIDA_PIDS="$(adb_sh "pgrep -f frida 2>/dev/null" | tr '\n' ' ' | xargs 2>/dev/null || true)"

echo "AUDIT_DEVICE serial=$SERIAL model=${MODEL:-unknown} android=${RELEASE:-unknown} sdk=${SDK:-unknown} abi=${ABI:-unknown}"
echo "AUDIT_ROOT su=${SU_VER:-unavailable} magisk=${MAGISK_VER:-unavailable}"
echo "AUDIT_BATTERY level=${BATT_LEVEL:-unknown}% temp_tenths=${BATT_TEMP:-unknown} usb=${BATT_USB:-unknown} ac=${BATT_AC:-unknown}"
echo "AUDIT_FRIDA binaries=${FRIDA_FILES:-none} pids=${FRIDA_PIDS:-none}"

OLD_IFS="$IFS"
IFS=','
for pkg in $PACKAGES; do
  ver="$(adb_sh "dumpsys package $pkg | grep -m1 versionName" | sed 's/^[[:space:]]*//' || true)"
  echo "AUDIT_APP pkg=$pkg ${ver:-not_installed}"
done
IFS="$OLD_IFS"

if [ "$CHECK_ONLY" = "1" ]; then
  echo "CHECK_ONLY_OK serial=$SERIAL (zero mutations performed)"
  exit 0
fi

# Require root before attempting apply actions.
if [ "$APPLY" = "1" ] && [ -z "$SU_VER" ]; then
  echo "ERROR: root (su) is required for --apply on $SERIAL" >&2
  exit 1
fi

# ---- Phase 2: Optional Battery Guard ----
if [ "$WITH_BATTERY" = "1" ]; then
  if [ ! -r "$BATTERY_SCRIPT" ]; then
    echo "ERROR: battery guard script missing: $BATTERY_SCRIPT" >&2
    exit 1
  fi
  if [ "$APPLY" = "1" ]; then
    STAGE="/data/local/tmp/.battery-guard-$$.sh"
    "$ADB_BIN" -s "$SERIAL" push "$BATTERY_SCRIPT" "$STAGE" >/dev/null
    "$ADB_BIN" -s "$SERIAL" shell "su -c \"mkdir -p /data/adb/service.d && mv -f '$STAGE' /data/adb/service.d/95-charge-limit.sh && chmod 755 /data/adb/service.d/95-charge-limit.sh && chown 0:0 /data/adb/service.d/95-charge-limit.sh\""
    echo "PROVISION_BATTERY=applied path=/data/adb/service.d/95-charge-limit.sh"
  else
    echo "[dry-run] push $BATTERY_SCRIPT -> /data/adb/service.d/95-charge-limit.sh (0755)"
  fi
  if [ "$SCREEN_TIMEOUT_MS" -lt 86400000 ]; then
    echo "NOTE battery: with a screen timeout of $SCREEN_TIMEOUT_MS ms the guard only acts on heat (42C). Pass --screen-timeout-ms 2147483647 (never) to keep the charge at 50-70%."
  fi
fi

# ---- Phase 3: Optional sing-box v2 Proxy Kit ----
if [ -n "$PROXY_CONFIG" ]; then
  set -- sh "$PROXY_INSTALLER" --serial "$SERIAL" --config-file "$PROXY_CONFIG"
  if [ -n "$SING_BOX_BIN" ]; then
    set -- "$@" --sing-box-bin "$SING_BOX_BIN"
  fi
  if [ -n "$SING_BOX_SHA256" ]; then
    set -- "$@" --sing-box-sha256 "$SING_BOX_SHA256"
  fi
  if [ "$APPLY" = "1" ]; then
    set -- "$@" --apply
  else
    set -- "$@" --dry-run
  fi
  "$@"
fi

# ---- Phase 4: Optional Magisk DenyList ----
if [ "$WITH_DENYLIST" = "1" ]; then
  if [ "$APPLY" = "1" ]; then
    sh "$DENYLIST_SCRIPT" --serial "$SERIAL" --mode apply --packages "$PACKAGES"
  else
    sh "$DENYLIST_SCRIPT" --serial "$SERIAL" --mode audit --packages "$PACKAGES"
  fi
fi

# ---- Phase 5: Fleet Stability Toggles (stay awake on AC/USB, dim/timeout hygiene) ----
if [ "$SKIP_STABILITY" != "1" ]; then
  if [ "$APPLY" = "1" ]; then
    "$ADB_BIN" -s "$SERIAL" shell "settings put global stay_on_while_plugged_in 3"
    "$ADB_BIN" -s "$SERIAL" shell "settings put system screen_off_timeout $SCREEN_TIMEOUT_MS"
    "$ADB_BIN" -s "$SERIAL" shell "settings put system screen_brightness_mode 0"
    "$ADB_BIN" -s "$SERIAL" shell "settings put system screen_brightness $BRIGHTNESS"
    "$ADB_BIN" -s "$SERIAL" shell "settings put global adb_allowed_connection_time 0"
    echo "PROVISION_STABILITY=applied stay_on_while_plugged_in=3 timeout_ms=$SCREEN_TIMEOUT_MS brightness=$BRIGHTNESS"
  else
    echo "[dry-run] settings put global stay_on_while_plugged_in 3"
    echo "[dry-run] settings put system screen_off_timeout $SCREEN_TIMEOUT_MS"
    echo "[dry-run] settings put system screen_brightness_mode 0"
    echo "[dry-run] settings put system screen_brightness $BRIGHTNESS"
    echo "[dry-run] settings put global adb_allowed_connection_time 0"
  fi
fi

# ---- Phase 6: Operator Checklist Warnings ----
cat <<'CHECKLIST'
CHECKLIST_WARNINGS:
  1. Disable Play Store / vendor App Store auto-updates for com.xingin.xhs so app upgrades do not break Frida hook contracts.
  2. Verify isolated exit IP & distinct carrier ASN via deploy/phone/proxy/verify.sh and register metadata in config/phone-proxies.json.
  3. Onboard the phone in config/pacing.json with "role": "warm_in" (2h ramp) or "hot_standby" before promoting to "active".
  4. Never kill or restart the shared ADB daemon while ultimate-crawler.service holds live Frida forwards.
CHECKLIST

if [ "$APPLY" = "1" ]; then
  echo "PROVISION_OK serial=$SERIAL mode=apply"
else
  echo "PROVISION_DRY_RUN_OK serial=$SERIAL (pass --apply to execute)"
fi
