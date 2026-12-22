#!/usr/bin/env sh
# Host-side & device-side idempotent Magisk DenyList audit/management script.
# Defaults to read-only audit mode (--mode audit / --dry-run).
# NEVER reboots, NEVER flashes, and NEVER calls `adb kill-server`.
set -eu

ADB_BIN="${ADB_PATH:-adb}"
SERIAL=""
LOCAL_MODE=0
MODE="audit"
DRY_RUN=0
STRICT=0
PACKAGES="com.xingin.xhs"

usage() {
  cat <<'USAGE'
Usage: magisk-denylist.sh (--serial <adb_serial> | --local) [options]

Options:
  --serial <serial>     Target Android device serial for host-side ADB execution
  --local               Run directly on the Android device (device-side mode)
  --mode audit|apply    Operation mode (default: audit)
  --apply               Shorthand for --mode apply
  --dry-run             Preview changes without mutating Magisk DenyList
  --packages <csv>      Comma-separated Android package names (default: com.xingin.xhs)
  --strict              In audit mode, exit 1 if DenyList is disabled or a package is missing
  -h, --help            Show help
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      [ "$#" -ge 2 ] || { echo "ERROR: --serial requires a value" >&2; exit 2; }
      SERIAL="$2"; shift 2 ;;
    --local)
      LOCAL_MODE=1; shift ;;
    --mode)
      [ "$#" -ge 2 ] || { echo "ERROR: --mode requires audit or apply" >&2; exit 2; }
      MODE="$2"; shift 2 ;;
    --apply)
      MODE="apply"; shift ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    --strict)
      STRICT=1; shift ;;
    --packages)
      [ "$#" -ge 2 ] || { echo "ERROR: --packages requires a value" >&2; exit 2; }
      PACKAGES="$2"; shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$MODE" in
  audit|apply) ;;
  *) echo "ERROR: --mode must be audit or apply (got '$MODE')" >&2; exit 2 ;;
esac

if [ "$LOCAL_MODE" != "1" ]; then
  case "$SERIAL" in
    ''|*[!A-Za-z0-9._:-]*)
      echo "ERROR: valid --serial is required (or pass --local on device)" >&2; exit 2 ;;
  esac
fi

# Validate package CSV strictly before touching device.
OLD_IFS="$IFS"
IFS=','
PKG_COUNT=0
for pkg in $PACKAGES; do
  case "$pkg" in
    ''|*[!A-Za-z0-9._]*)
      IFS="$OLD_IFS"
      echo "ERROR: invalid package name in --packages: '$pkg'" >&2
      exit 2 ;;
    *.*)
      PKG_COUNT=$((PKG_COUNT + 1)) ;;
    *)
      IFS="$OLD_IFS"
      echo "ERROR: invalid package name in --packages: '$pkg'" >&2
      exit 2 ;;
  esac
done
IFS="$OLD_IFS"
if [ "$PKG_COUNT" -eq 0 ]; then
  echo "ERROR: --packages must include at least one package" >&2
  exit 2
fi

run_root() {
  cmd="$1"
  if [ "$LOCAL_MODE" = "1" ]; then
    if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
      sh -c "$cmd"
    else
      su -c "$cmd"
    fi
  else
    "$ADB_BIN" -s "$SERIAL" shell "su -c '$cmd'"
  fi
}

run_shell() {
  cmd="$1"
  if [ "$LOCAL_MODE" = "1" ]; then
    sh -c "$cmd"
  else
    "$ADB_BIN" -s "$SERIAL" shell "$cmd"
  fi
}

pkg_in_list() {
  target="$1"
  list="$2"
  escaped="$(printf '%s' "$target" | sed 's/\./\\./g')"
  printf '%s\n' "$list" | grep -Eq "^${escaped}(\\||\$)"
}

# Verify device state first in host mode.
if [ "$LOCAL_MODE" != "1" ]; then
  DEV_STATE="$("$ADB_BIN" -s "$SERIAL" get-state 2>/dev/null | tr -d '\r' || true)"
  if [ "$DEV_STATE" != "device" ]; then
    echo "ERROR: device $SERIAL is not ready (state='${DEV_STATE:-offline}')" >&2
    exit 1
  fi
fi

# 1. Check su & Magisk availability (read-only).
SU_VER="$(run_shell "su -v" 2>/dev/null | tr -d '\r' | head -n 1 || true)"
MAGISK_VER="$(run_root "magisk -v" 2>/dev/null | tr -d '\r' | head -n 1 || true)"
if [ -z "$SU_VER" ] || [ -z "$MAGISK_VER" ]; then
  echo "ERROR: root/Magisk unavailable (su='${SU_VER:-none}', magisk='${MAGISK_VER:-none}')" >&2
  exit 1
fi

# 2. Check Zygisk setting (read-only; avoid nested single quotes for adb su -c safety).
ZYGISK_RAW="$(run_root "magisk --sqlite \"SELECT key,value FROM settings\"" 2>/dev/null | tr -d '\r' | grep -i 'zygisk' | head -n 1 || true)"
case "$ZYGISK_RAW" in
  *value=1*|*\|1*) ZYGISK_STATE="enabled" ;;
  *value=0*|*\|0*) ZYGISK_STATE="disabled" ;;
  *)               ZYGISK_STATE="unknown" ;;
esac

# 3. Check DenyList status & current list (read-only).
DENY_STATUS_RAW="$(run_root "magisk --denylist status" 2>&1 | tr -d '\r' || true)"
if printf '%s\n' "$DENY_STATUS_RAW" | grep -qi 'enabled'; then
  DENY_STATE="enabled"
elif printf '%s\n' "$DENY_STATUS_RAW" | grep -qi 'disabled'; then
  DENY_STATE="disabled"
else
  DENY_STATE="unknown"
fi

DENY_LIST="$(run_root "magisk --denylist ls" 2>/dev/null | tr -d '\r' || true)"

TARGET_LABEL="${SERIAL:-local}"
echo "MAGISK_AUDIT target=$TARGET_LABEL mode=$MODE dry_run=$DRY_RUN su=$SU_VER magisk=$MAGISK_VER zygisk=$ZYGISK_STATE denylist=$DENY_STATE"

MISSING_COUNT=0
IFS=','
for pkg in $PACKAGES; do
  if pkg_in_list "$pkg" "$DENY_LIST"; then
    echo "PACKAGE $pkg=present"
  else
    echo "PACKAGE $pkg=missing"
    MISSING_COUNT=$((MISSING_COUNT + 1))
  fi
done
IFS="$OLD_IFS"

if [ "$ZYGISK_STATE" = "disabled" ]; then
  echo "WARNING: Zygisk is disabled; Magisk DenyList enforcement requires Zygisk enabled in Magisk app."
fi

if [ "$MODE" = "audit" ]; then
  if [ "$STRICT" = "1" ] && { [ "$DENY_STATE" != "enabled" ] || [ "$MISSING_COUNT" -gt 0 ]; }; then
    echo "AUDIT_FAIL denylist=$DENY_STATE missing=$MISSING_COUNT"
    exit 1
  fi
  echo "AUDIT_OK target=$TARGET_LABEL denylist=$DENY_STATE missing=$MISSING_COUNT"
  exit 0
fi

# Apply mode (with --dry-run preview support; idempotent; never reboots or flashes).
if [ "$DRY_RUN" = "1" ]; then
  if [ "$DENY_STATE" != "enabled" ]; then
    echo "[dry-run] magisk --denylist enable"
  else
    echo "[dry-run] denylist already enabled (skip)"
  fi
  IFS=','
  for pkg in $PACKAGES; do
    if pkg_in_list "$pkg" "$DENY_LIST"; then
      echo "[dry-run] $pkg already in DenyList (skip)"
    else
      echo "[dry-run] magisk --denylist add $pkg"
    fi
  done
  IFS="$OLD_IFS"
  echo "DRY_RUN_OK target=$TARGET_LABEL"
  exit 0
fi

if [ "$DENY_STATE" != "enabled" ]; then
  run_root "magisk --denylist enable"
  echo "APPLIED denylist=enabled"
else
  echo "SKIP denylist=already_enabled"
fi

IFS=','
for pkg in $PACKAGES; do
  if pkg_in_list "$pkg" "$DENY_LIST"; then
    echo "SKIP package=$pkg reason=already_present"
  else
    run_root "magisk --denylist add $pkg"
    echo "APPLIED package=$pkg action=added"
  fi
done
IFS="$OLD_IFS"

# Post-apply verification via magisk --denylist status & ls.
AFTER_STATUS="$(run_root "magisk --denylist status" 2>&1 | tr -d '\r' || true)"
AFTER_LIST="$(run_root "magisk --denylist ls" 2>/dev/null | tr -d '\r' || true)"
VERIFY_FAIL=0
if ! printf '%s\n' "$AFTER_STATUS" | grep -qi 'enabled'; then
  echo "ERROR: post-apply verification failed: DenyList is not enabled" >&2
  VERIFY_FAIL=$((VERIFY_FAIL + 1))
fi

IFS=','
for pkg in $PACKAGES; do
  if pkg_in_list "$pkg" "$AFTER_LIST"; then
    echo "VERIFIED package=$pkg=present"
  else
    echo "ERROR: post-apply verification failed: $pkg not found in magisk --denylist ls" >&2
    VERIFY_FAIL=$((VERIFY_FAIL + 1))
  fi
done
IFS="$OLD_IFS"

if [ "$VERIFY_FAIL" -gt 0 ]; then
  exit 1
fi
echo "DENYLIST_APPLY_OK target=$TARGET_LABEL"
