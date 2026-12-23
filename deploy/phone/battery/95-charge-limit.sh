#!/system/bin/sh
# Battery guard for phones that stay plugged in. Install as /data/adb/service.d/95-charge-limit.sh (0755).
#   charge 50-70%; pause at 38C; stop at 42C; resume from heat at 36C.
# Between 38C and 42C a nearly empty phone may keep charging, so heat does not switch it off.
# While charging is paused Android sees no cable: the screen goes off after its timeout, and a phone with a
# PIN locks. So a phone whose screen timeout is under a day ("dark") is paused at 42C only.
# The kernel node is the only state, so a restart of this script carries on where it was.
# Usage: 95-charge-limit.sh [--once | --decide <level> <temp_tenths> <charging|paused> [dark]]

PSY="${CHARGE_PSY_DIR:-/sys/class/power_supply/battery}"
LOG="${CHARGE_LOG:-/data/local/tmp/charge-limit.log}"
INTERVAL="${CHARGE_INTERVAL_S:-60}"
LOW=50; HIGH=70; RESERVE=20
RESUME_T=360; PAUSE_T=380; HARD_T=420

is_int() { case "$1" in ''|-|*[!0-9-]*|?*-*) return 1;; esac; }

# Prints "<charging|paused> <reason>".
decide() {
  level=$1; temp=$2; now=$3; dark=${4:-}
  if ! is_int "$level" || ! is_int "$temp"; then echo "paused unreadable"; return; fi
  if [ "$temp" -ge "$HARD_T" ]; then echo "paused hard_heat"; return; fi
  if [ "$temp" -ge "$PAUSE_T" ]; then
    if [ "$level" -lt "$RESERVE" ] && [ "$now" = charging ]; then echo "charging low_reserve"; return; fi
    if [ -n "$dark" ] && [ "$now" = charging ]; then echo "charging dark"; return; fi
    echo "paused heat"; return
  fi
  if [ "$now" = paused ] && [ "$temp" -gt "$RESUME_T" ]; then echo "paused cooling"; return; fi
  if [ -n "$dark" ]; then echo "charging dark"; return; fi
  if [ "$level" -ge "$HIGH" ]; then echo "paused full"; return; fi
  if [ "$level" -le "$LOW" ]; then echo "charging low"; return; fi
  echo "$now hold"
}

# Finds the charge switch; ON/OFF are the values that allow and stop charging.
find_node() {
  for spec in input_suspend:0:1 mmi_charging_enable:1:0 charging_enabled:1:0; do
    NODE="$PSY/${spec%%:*}"; rest="${spec#*:}"; ON="${rest%%:*}"; OFF="${rest#*:}"
    [ -w "$NODE" ] && return 0
  done
  return 1
}

log() {
  # One rotation at 256 KiB.
  if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 262144 ]; then mv -f "$LOG" "$LOG.1"; fi
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') $*" >> "$LOG"
}

read_file() { cat "$1" 2>/dev/null; }

# Prints "dark" when the screen would go off without power, or when that cannot be read.
goes_dark() {
  timeout_ms=$(settings get system screen_off_timeout 2>/dev/null)
  is_int "$timeout_ms" && [ "$timeout_ms" -ge 86400000 ] || echo dark
}

step() {
  level=$(read_file "$PSY/capacity"); temp=$(read_file "$PSY/temp")
  now=charging; [ "$(read_file "$NODE")" = "$OFF" ] && now=paused
  result=$(decide "$level" "$temp" "$now" "$(goes_dark)"); want=${result%% *}; reason=${result#* }
  [ "$want" = "$now" ] && return 0
  value=$ON; [ "$want" = paused ] && value=$OFF
  echo "$value" > "$NODE" 2>/dev/null
  if [ "$(read_file "$NODE")" = "$value" ]; then
    log "$now -> $want reason=$reason level=$level temp=$temp"
  else
    log "ERROR write refused node=$NODE want=$want reason=$reason level=$level temp=$temp"; return 1
  fi
}

if [ "${1:-}" = --decide ]; then decide "$2" "$3" "$4" "${5:-}"; exit 0; fi
find_node || { log "ERROR no writable charge switch in $PSY; charging is NOT limited"; exit 1; }
if ! is_int "$(read_file "$PSY/capacity")" || ! is_int "$(read_file "$PSY/temp")"; then
  # A phone with no such sensor would stay paused until it is flat.
  log "ERROR level or temperature is not readable in $PSY; charging is NOT limited"; exit 1
fi
if [ "${1:-}" = --once ]; then step; exit $?; fi

# Stopping the guard gives charging back, so the phone cannot run flat unattended.
trap 'echo "$ON" > "$NODE"; log "guard stopped, charging released"; exit 0' INT TERM
log "guard started node=$NODE range=$LOW-$HIGH"
while :; do step; sleep "$INTERVAL"; done
