# `sing-box v2` Per-UID Transparent Proxy Kit

Reusable SIM-less per-UID transparent proxy kit for rooted Android fleet phones (Magisk).
Isolates **only** the configured target app UID (default `com.xingin.xhs`) through an upstream
SOCKS5 or HTTP residential proxy without creating a VPN interface (`NOT_VPN`), while leaving
ADB, `frida-server`, loopback, local LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
`100.64.0.0/10`), and system apps untouched.

## Files

| File | Runs On | Purpose |
| --- | --- | --- |
| `config.template.json` | Host (rendered) -> Device `0600` | Parameterized `sing-box` 1.14+ redirect template (`${PROXY_HOST}`, `${PROXY_PORT}`, `${PROXY_USER}`, `${PROXY_PASS}`) |
| `start.sh` | Android (root) | Dynamically resolves target UID, arms Fail-Closed iptables/ip6tables chains, starts `sing-box` with PID tracking and log rotation |
| `stop.sh` | Android (root) | Idempotent teardown removing only `XHS_PROXY_*` chains and stopping `sing-box` by PID |
| `99-xhs-proxy.sh` | Android Magisk `service.d` | Boot hook waiting for `sys.boot_completed=1` + `wlan0` IPv4 before calling `start.sh` |
| `install.sh` | Host operator | `--dry-run` (default) / `--apply` installer; renders `config.json` privately (`0600`), verifies optional binary SHA-256 |
| `verify.sh` | Host operator | Read-only audit checking `pidof sing-box`, `XHS_PROXY_*` chains, Fail-Closed rules, `0600` perms, and UID vs shell egress IP separation |

## Security & Fail-Closed Design

- **Zero hardcoded UIDs or secrets**: `start.sh` resolves the app UID dynamically and refuses UIDs `< 10000`. Credentials come only from a `0600` `.env` file or process environment (never CLI arguments).
- **Fail-Closed Kill-Switch**: `start.sh` installs strict block rules *before* starting `sing-box`. If `sing-box` fails config validation or fails to listen, the target UID remains blocked instead of falling back to office Wi-Fi. Once running, all non-LAN TCP is redirected to `127.0.0.1:<port>` (immediate `ECONNREFUSED` if `sing-box` later exits), while UDP/QUIC and IPv6 are rejected.

## Operator Usage

1. Prepare a private `0600` env file outside the repository:
   ```sh
   PROXY_TYPE=socks
   PROXY_HOST=proxy.example.invalid
   PROXY_PORT=1080
   PROXY_USER=replace_me
   PROXY_PASS=replace_me
   DNS_SERVER=223.5.5.5
   LISTEN_PORT=1536
   TARGET_PACKAGE=com.xingin.xhs
   ```
2. Preview first (`--dry-run` is default):
   ```sh
   sh deploy/phone/proxy/install.sh \
     --serial <ADB_SERIAL> \
     --config-file /path/to/private-proxy.env \
     --sing-box-bin /path/to/sing-box-arm64 \
     --sing-box-sha256 <64_HEX_SHA256>
   ```
3. Apply and start on the phone:
   ```sh
   sh deploy/phone/proxy/install.sh \
     --serial <ADB_SERIAL> \
     --config-file /path/to/private-proxy.env \
     --apply --start
   ```
4. Verify (read-only):
   ```sh
   sh deploy/phone/proxy/verify.sh --serial <ADB_SERIAL>
   ```

## Rollback

To disable isolation cleanly on a single phone without affecting other apps or rebooting:
1. Run `/data/adb/xhs-proxy/stop.sh` as root on the target device (`adb -s <SERIAL> shell "su -c /data/adb/xhs-proxy/stop.sh"`). This stops `sing-box` and removes only the `XHS_PROXY_TCP`, `XHS_PROXY_KILL`, and `XHS_PROXY_V6KILL` chains.
2. To prevent automatic restart after reboot, move or remove `/data/adb/service.d/99-xhs-proxy.sh` on that device.
3. Optionally remove `/data/adb/xhs-proxy/` once direct Wi-Fi connectivity is confirmed.
