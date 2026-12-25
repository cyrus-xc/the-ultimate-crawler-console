#!/usr/bin/env sh
# Host-side operator installer for sing-box v2 per-UID transparent proxy kit.
# Safe by default (--dry-run); pass --apply to push scripts/config to a single
# Android device via ADB. Never prints or passes credentials in CLI argv/logs,
# never runs `adb kill-server`, and never reboots or flashes devices.
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
ADB_BIN="${ADB_PATH:-adb}"
SERIAL=""
CONFIG_FILE=""
SING_BOX_BIN=""
SING_BOX_SHA256=""
PROXY_DIR="/data/adb/xhs-proxy"
SERVICE_D="/data/adb/service.d"
ARG_PACKAGE=""
ARG_PACKAGES=""
ARG_LISTEN_PORT=""
APPLY=0
START_AFTER=0

usage() {
  cat <<'USAGE'
Usage: install.sh --serial <adb_serial> [options]

Options:
  --serial <serial>         Target Android device serial (required)
  --config-file <path>      Path to .env key=value file or pre-rendered config.json
                            (otherwise reads PROXY_HOST/PROXY_PORT/PROXY_USER/PROXY_PASS from env)
  --sing-box-bin <path>     Optional Android arm64 sing-box binary to push
  --sing-box-sha256 <hex>   Optional 64-hex SHA-256 checksum to verify --sing-box-bin
  --package <pkg>           Target Android package (default: com.xingin.xhs)
  --packages "<p1 p2 ...>"  Space/comma-separated target Android packages (overrides --package)
  --listen-port <port>      Local redirect port on device (default: 1536)
  --proxy-dir <path>        Device install dir (default: /data/adb/xhs-proxy)
  --dry-run                 Preview planned actions without mutating device (default)
  --apply                   Push files and set permissions on device
  --start                   With --apply, start /data/adb/xhs-proxy/start.sh after install
  -h, --help                Show help

Security:
  Never pass passwords on the CLI. Provide PROXY_USER/PROXY_PASS via --config-file
  (chmod 600) or environment variables. Rendered device config.json is set to 0600.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --serial)
      [ "$#" -ge 2 ] || { echo "ERROR: --serial requires a value" >&2; exit 2; }
      SERIAL="$2"; shift 2 ;;
    --config-file)
      [ "$#" -ge 2 ] || { echo "ERROR: --config-file requires a value" >&2; exit 2; }
      CONFIG_FILE="$2"; shift 2 ;;
    --sing-box-bin)
      [ "$#" -ge 2 ] || { echo "ERROR: --sing-box-bin requires a value" >&2; exit 2; }
      SING_BOX_BIN="$2"; shift 2 ;;
    --sing-box-sha256)
      [ "$#" -ge 2 ] || { echo "ERROR: --sing-box-sha256 requires a value" >&2; exit 2; }
      SING_BOX_SHA256="$2"; shift 2 ;;
    --package)
      [ "$#" -ge 2 ] || { echo "ERROR: --package requires a value" >&2; exit 2; }
      ARG_PACKAGE="$2"; shift 2 ;;
    --packages)
      [ "$#" -ge 2 ] || { echo "ERROR: --packages requires a value" >&2; exit 2; }
      ARG_PACKAGES="$2"; shift 2 ;;
    --listen-port)
      [ "$#" -ge 2 ] || { echo "ERROR: --listen-port requires a value" >&2; exit 2; }
      ARG_LISTEN_PORT="$2"; shift 2 ;;
    --proxy-dir)
      [ "$#" -ge 2 ] || { echo "ERROR: --proxy-dir requires a value" >&2; exit 2; }
      PROXY_DIR="$2"; shift 2 ;;
    --dry-run)
      APPLY=0; shift ;;
    --apply)
      APPLY=1; shift ;;
    --start)
      START_AFTER=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

validate_serial() {
  case "$1" in
    ''|*[!A-Za-z0-9._:-]*) return 1 ;;
    *) return 0 ;;
  esac
}

validate_pkg() {
  case "$1" in
    ''|*[!A-Za-z0-9._]*) return 1 ;;
    *.*) return 0 ;;
    *) return 1 ;;
  esac
}

validate_abs_path() {
  case "$1" in
    /*)
      case "$1" in
        *[!A-Za-z0-9._/-]*|*..*) return 1 ;;
        *) return 0 ;;
      esac ;;
    *) return 1 ;;
  esac
}

is_uint() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

if ! validate_serial "$SERIAL"; then
  echo "ERROR: valid --serial is required" >&2
  exit 2
fi
if ! validate_abs_path "$PROXY_DIR"; then
  echo "ERROR: invalid --proxy-dir: $PROXY_DIR" >&2
  exit 2
fi
if [ -n "$ARG_PACKAGE" ] && ! validate_pkg "$ARG_PACKAGE"; then
  echo "ERROR: invalid --package: $ARG_PACKAGE" >&2
  exit 2
fi
if [ -n "$ARG_PACKAGES" ]; then
  pkg_seen=0
  for p in $(printf '%s' "$ARG_PACKAGES" | tr ',' ' '); do
    if ! validate_pkg "$p"; then
      echo "ERROR: invalid package in --packages: $p" >&2
      exit 2
    fi
    pkg_seen=1
  done
  if [ "$pkg_seen" = "0" ]; then
    echo "ERROR: --packages cannot be empty" >&2
    exit 2
  fi
fi
if [ -n "$ARG_LISTEN_PORT" ]; then
  if ! is_uint "$ARG_LISTEN_PORT" || [ "$ARG_LISTEN_PORT" -lt 1 ] || [ "$ARG_LISTEN_PORT" -gt 65535 ]; then
    echo "ERROR: invalid --listen-port: $ARG_LISTEN_PORT" >&2
    exit 2
  fi
fi

# Verify sing-box binary and optional SHA-256 BEFORE touching ADB.
if [ -n "$SING_BOX_BIN" ]; then
  if [ ! -f "$SING_BOX_BIN" ]; then
    echo "ERROR: sing-box binary not found: $SING_BOX_BIN" >&2
    exit 1
  fi
  if [ -n "$SING_BOX_SHA256" ]; then
    case "$SING_BOX_SHA256" in
      *[!A-Fa-f0-9]*)
        echo "ERROR: invalid --sing-box-sha256 format" >&2; exit 2 ;;
    esac
    if [ "${#SING_BOX_SHA256}" -ne 64 ]; then
      echo "ERROR: --sing-box-sha256 must be 64 hex chars" >&2; exit 2
    fi
    actual_sha="$(sha256sum "$SING_BOX_BIN" | cut -d' ' -f1)"
    want_lc="$(printf '%s' "$SING_BOX_SHA256" | tr 'A-F' 'a-f')"
    actual_lc="$(printf '%s' "$actual_sha" | tr 'A-F' 'a-f')"
    if [ "$actual_lc" != "$want_lc" ]; then
      echo "ERROR: sing-box SHA-256 mismatch (expected $want_lc, got $actual_lc)" >&2
      exit 1
    fi
    echo "SHA256_OK file=$SING_BOX_BIN sha256=$actual_lc"
  fi
elif [ -n "$SING_BOX_SHA256" ]; then
  echo "ERROR: --sing-box-sha256 requires --sing-box-bin" >&2
  exit 2
fi

# Create private temp workspace (0700) cleaned up on exit so credentials never persist.
umask 077
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/xhs-proxy-install.XXXXXX")"
STAGE=""
STAGE_ACTIVE=0
cleanup() {
  rm -rf "$TMP_DIR"
  if [ "$STAGE_ACTIVE" = "1" ] && [ -n "$STAGE" ]; then
    "$ADB_BIN" -s "$SERIAL" shell "rm -rf '$STAGE'" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

RENDERED_CFG="$TMP_DIR/config.json"
PROXY_ENV_OUT="$TMP_DIR/proxy.env"
TEMPLATE_PATH="$SCRIPT_DIR/config.template.json"

if [ ! -r "$TEMPLATE_PATH" ]; then
  echo "ERROR: template missing: $TEMPLATE_PATH" >&2
  exit 1
fi

# Render and validate config.json safely via Node (zero secret echo, handles special chars).
export RENDER_TEMPLATE="$TEMPLATE_PATH"
export RENDER_OUT="$RENDERED_CFG"
export RENDER_CONFIG_FILE="$CONFIG_FILE"
export RENDER_PROXY_DIR="$PROXY_DIR"
export RENDER_ARG_LISTEN_PORT="$ARG_LISTEN_PORT"
export RENDER_ARG_PACKAGE="$ARG_PACKAGE"
export RENDER_ARG_PACKAGES="$ARG_PACKAGES"

META_LINE="$(node -e '
const fs = require("node:fs");
const tplPath = process.env.RENDER_TEMPLATE;
const outPath = process.env.RENDER_OUT;
const cfgFile = process.env.RENDER_CONFIG_FILE || "";
const env = { ...process.env };

function parseEnvFile(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function parsePackages(raw) {
  const items = String(raw || "").split(/[\s,]+/).filter(Boolean);
  const deduped = [];
  for (const pkg of items) {
    if (!/^[A-Za-z0-9._]+$/.test(pkg) || !pkg.includes(".")) {
      console.error("ERROR: invalid TARGET_PACKAGE: " + pkg);
      process.exit(1);
    }
    if (!deduped.includes(pkg)) deduped.push(pkg);
  }
  if (!deduped.length) {
    console.error("ERROR: invalid TARGET_PACKAGE");
    process.exit(1);
  }
  return deduped;
}

let rendered;
let summary = {};
if (cfgFile) {
  if (!fs.existsSync(cfgFile)) {
    console.error("ERROR: --config-file not found: " + cfgFile);
    process.exit(1);
  }
  const raw = fs.readFileSync(cfgFile, "utf8");
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      rendered = JSON.parse(raw);
    } catch (err) {
      console.error("ERROR: invalid JSON in --config-file: " + err.message);
      process.exit(1);
    }
    if (!Array.isArray(rendered.inbounds) || !rendered.inbounds.length) {
      console.error("ERROR: pre-rendered JSON missing inbounds[0]");
      process.exit(1);
    }
    const argPortRaw = process.env.RENDER_ARG_LISTEN_PORT || "";
    if (argPortRaw) {
      const argPort = Number(argPortRaw);
      if (!Number.isInteger(argPort) || argPort < 1 || argPort > 65535) {
        console.error("ERROR: invalid LISTEN_PORT");
        process.exit(1);
      }
      rendered.inbounds[0].listen_port = argPort;
    }
    const up = (rendered.outbounds || []).find(o => o && o.tag === "upstream-proxy") || (rendered.outbounds || [])[0] || {};
    const pkgs = parsePackages(process.env.RENDER_ARG_PACKAGES || process.env.RENDER_ARG_PACKAGE || env.TARGET_PACKAGES || env.TARGET_PACKAGE || "com.xingin.xhs");
    summary = {
      type: up.type || "unknown",
      host: up.server || "",
      port: up.server_port || "",
      listen_port: rendered.inbounds[0].listen_port || 1536,
      pkg: pkgs[0],
      pkgs,
    };
  } else {
    Object.assign(env, parseEnvFile(raw));
  }
}

if (!rendered) {
  const host = (env.PROXY_HOST || "").trim();
  const port = Number(env.PROXY_PORT || "");
  const user = env.PROXY_USER ?? "";
  const pass = env.PROXY_PASS ?? "";
  const proxyType = (env.PROXY_TYPE || "socks").trim();
  const dnsServer = (env.DNS_SERVER || "223.5.5.5").trim();
  const logLevel = (env.LOG_LEVEL || "warn").trim();
  const listenPort = Number(process.env.RENDER_ARG_LISTEN_PORT || env.LISTEN_PORT || "1536");
  const proxyDir = process.env.RENDER_PROXY_DIR || env.PROXY_DIR || "/data/adb/xhs-proxy";
  const pkgs = parsePackages(process.env.RENDER_ARG_PACKAGES || process.env.RENDER_ARG_PACKAGE || env.TARGET_PACKAGES || env.TARGET_PACKAGE || "com.xingin.xhs");

  if (!host) {
    console.error("ERROR: PROXY_HOST is required (via --config-file or env)");
    process.exit(1);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("ERROR: valid integer PROXY_PORT (1-65535) is required");
    process.exit(1);
  }
  if (!["socks", "http"].includes(proxyType)) {
    console.error("ERROR: PROXY_TYPE must be socks or http");
    process.exit(1);
  }
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    console.error("ERROR: invalid LISTEN_PORT");
    process.exit(1);
  }

  let tpl = fs.readFileSync(tplPath, "utf8");
  const strSubs = {
    "${PROXY_TYPE}": proxyType,
    "${PROXY_HOST}": host,
    "${PROXY_USER}": user,
    "${PROXY_PASS}": pass,
    "${DNS_SERVER}": dnsServer,
    "${LOG_LEVEL}": logLevel,
    "${PROXY_DIR}": proxyDir,
  };
  for (const [k, v] of Object.entries(strSubs)) {
    tpl = tpl.split(k).join(JSON.stringify(String(v)).slice(1, -1));
  }
  tpl = tpl.split("${PROXY_PORT}").join(String(port));
  tpl = tpl.split("${LISTEN_PORT}").join(String(listenPort));

  if (/\$\{[A-Z0-9_]+\}/.test(tpl)) {
    console.error("ERROR: unresolved placeholder in rendered config.template.json");
    process.exit(1);
  }
  rendered = JSON.parse(tpl);
  summary = { type: proxyType, host, port, listen_port: listenPort, pkg: pkgs[0], pkgs };
}

if (!rendered.inbounds || !rendered.outbounds || !rendered.route) {
  console.error("ERROR: rendered sing-box config missing required sections (inbounds/outbounds/route)");
  process.exit(1);
}
fs.writeFileSync(outPath, JSON.stringify(rendered, null, 2) + "\n", { mode: 0o600 });
console.log(`type=${summary.type} host=${summary.host} port=${summary.port} listen_port=${summary.listen_port} pkg=${summary.pkg} pkgs=${summary.pkgs.join(",")}`);
')"

TARGET_PACKAGE="$(printf '%s' "$META_LINE" | sed -n 's/.*pkg=\([^ ]*\).*/\1/p')"
TARGET_PACKAGES_CSV="$(printf '%s' "$META_LINE" | sed -n 's/.*pkgs=\([^ ]*\).*/\1/p')"
LISTEN_PORT="$(printf '%s' "$META_LINE" | sed -n 's/.*listen_port=\([0-9]*\).*/\1/p')"
TARGET_PACKAGE="${TARGET_PACKAGE:-com.xingin.xhs}"
TARGET_PACKAGES="$(printf '%s' "${TARGET_PACKAGES_CSV:-$TARGET_PACKAGE}" | tr ',' ' ')"
LISTEN_PORT="${LISTEN_PORT:-1536}"

cat > "$PROXY_ENV_OUT" <<EOF
TARGET_PACKAGE=$TARGET_PACKAGE
TARGET_PACKAGES="$TARGET_PACKAGES"
LISTEN_PORT=$LISTEN_PORT
EOF
chmod 644 "$PROXY_ENV_OUT"

if [ "$APPLY" != "1" ]; then
  echo "DRY_RUN_PLAN serial=$SERIAL proxy_dir=$PROXY_DIR $META_LINE"
  echo "[dry-run] mkdir -p $PROXY_DIR (0700) and $SERVICE_D"
  echo "[dry-run] push start.sh stop.sh -> $PROXY_DIR/ (0755)"
  echo "[dry-run] push rendered config.json (redacted) -> $PROXY_DIR/config.json (0600)"
  echo "[dry-run] push proxy.env (TARGET_PACKAGE=$TARGET_PACKAGE TARGET_PACKAGES=\"$TARGET_PACKAGES\" LISTEN_PORT=$LISTEN_PORT) -> $PROXY_DIR/proxy.env (0644)"
  if [ -n "$SING_BOX_BIN" ]; then
    echo "[dry-run] push sing-box binary $SING_BOX_BIN -> $PROXY_DIR/sing-box (0755)"
  fi
  echo "[dry-run] push 99-xhs-proxy.sh -> $SERVICE_D/99-xhs-proxy.sh (0755)"
  if [ "$START_AFTER" = "1" ]; then
    echo "[dry-run] su -c $PROXY_DIR/start.sh"
  fi
  echo "DRY_RUN_OK (pass --apply to execute)"
  exit 0
fi

# Verify target device is online (never kills adb server).
STATE="$("$ADB_BIN" -s "$SERIAL" get-state 2>/dev/null | tr -d '\r' || true)"
if [ "$STATE" != "device" ]; then
  echo "ERROR: device $SERIAL is not ready (state='${STATE:-offline}')" >&2
  exit 1
fi

STAGE="/data/local/tmp/.xhs-proxy-stage-$$"
STAGE_ACTIVE=1
"$ADB_BIN" -s "$SERIAL" shell "mkdir -p '$STAGE' && chmod 700 '$STAGE'"
"$ADB_BIN" -s "$SERIAL" push "$SCRIPT_DIR/start.sh" "$STAGE/start.sh" >/dev/null
"$ADB_BIN" -s "$SERIAL" push "$SCRIPT_DIR/stop.sh" "$STAGE/stop.sh" >/dev/null
"$ADB_BIN" -s "$SERIAL" push "$SCRIPT_DIR/99-xhs-proxy.sh" "$STAGE/99-xhs-proxy.sh" >/dev/null
"$ADB_BIN" -s "$SERIAL" push "$RENDERED_CFG" "$STAGE/config.json" >/dev/null
"$ADB_BIN" -s "$SERIAL" push "$PROXY_ENV_OUT" "$STAGE/proxy.env" >/dev/null
if [ -n "$SING_BOX_BIN" ]; then
  "$ADB_BIN" -s "$SERIAL" push "$SING_BOX_BIN" "$STAGE/sing-box" >/dev/null
fi

INSTALL_CMD="mkdir -p '$PROXY_DIR' '$SERVICE_D' && chmod 700 '$PROXY_DIR' \
  && mv -f '$STAGE/start.sh' '$PROXY_DIR/start.sh' \
  && mv -f '$STAGE/stop.sh' '$PROXY_DIR/stop.sh' \
  && mv -f '$STAGE/config.json' '$PROXY_DIR/config.json' \
  && mv -f '$STAGE/proxy.env' '$PROXY_DIR/proxy.env' \
  && mv -f '$STAGE/99-xhs-proxy.sh' '$SERVICE_D/99-xhs-proxy.sh' \
  && chmod 755 '$PROXY_DIR/start.sh' '$PROXY_DIR/stop.sh' '$SERVICE_D/99-xhs-proxy.sh' \
  && chmod 600 '$PROXY_DIR/config.json' \
  && chmod 644 '$PROXY_DIR/proxy.env' \
  && chown 0:0 '$PROXY_DIR/start.sh' '$PROXY_DIR/stop.sh' '$PROXY_DIR/config.json' '$PROXY_DIR/proxy.env' '$SERVICE_D/99-xhs-proxy.sh'"

if [ -n "$SING_BOX_BIN" ]; then
  INSTALL_CMD="$INSTALL_CMD && mv -f '$STAGE/sing-box' '$PROXY_DIR/sing-box' && chmod 755 '$PROXY_DIR/sing-box' && chown 0:0 '$PROXY_DIR/sing-box'"
fi
INSTALL_CMD="$INSTALL_CMD && rm -rf '$STAGE'"

"$ADB_BIN" -s "$SERIAL" shell "su -c \"$INSTALL_CMD\""
STAGE_ACTIVE=0

if [ "$START_AFTER" = "1" ]; then
  "$ADB_BIN" -s "$SERIAL" shell "su -c '$PROXY_DIR/start.sh'"
fi

echo "INSTALL_OK serial=$SERIAL proxy_dir=$PROXY_DIR $META_LINE"
