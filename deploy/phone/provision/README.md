# 5-Phone Fleet Provisioning & Magisk DenyList Kit（5 机入网与 Magisk 隔离套件）

Reusable, idempotent onboarding scripts for owned, rooted Android fleet phones.
Every script defaults to `--dry-run` / `audit` (read-only), operates on one explicit
`--serial <serial>` at a time, and **never** runs `adb kill-server`, reboots, or flashes devices.

## Components（组件说明）

| Script | Default Mode | Purpose |
| --- | --- | --- |
| `magisk-denylist.sh` | `--mode audit` (read-only) | Audits `su -v`, `magisk -v`, Zygisk status, `magisk --denylist status`, and `magisk --denylist ls`. With `--mode apply`, idempotently enables DenyList, adds configured `--packages` (default `com.xingin.xhs`), and verifies via `--denylist ls`. Works host-side (`--serial`) or on-device (`--local`). |
| `provision-phone.sh` | `--dry-run` (read-only) | Unified 5-phone onboarding: audits ADB state, Android version/ABI, root/Magisk, battery/USB, Frida presence, and target app versions. With `--apply`, installs optional `95-charge-limit.sh`, `sing-box v2` proxy kit, Magisk DenyList, and plugged-in screen/USB stability toggles (`stay_on_while_plugged_in=3`, dim brightness, ADB connection timeout hygiene). |

## Standard Onboarding Workflow（标准入网流程）

1. **Read-only hardware & software audit（只读体检）**:
   ```sh
   sh deploy/phone/provision/provision-phone.sh --serial <ADB_SERIAL> --check-only
   ```
2. **Dry-run full plan preview（预览变更，不改动手机）**:
   ```sh
   sh deploy/phone/provision/provision-phone.sh \
     --serial <ADB_SERIAL> \
     --with-battery \
     --with-proxy-config /path/to/private-proxy.env \
     --sing-box-bin /path/to/sing-box-arm64 \
     --sing-box-sha256 <64_HEX_SHA256> \
     --with-denylist
   ```
3. **Apply explicitly（确认后执行）**:
   ```sh
   sh deploy/phone/provision/provision-phone.sh \
     --serial <ADB_SERIAL> \
     --with-battery \
     --with-proxy-config /path/to/private-proxy.env \
     --sing-box-bin /path/to/sing-box-arm64 \
     --sing-box-sha256 <64_HEX_SHA256> \
     --with-denylist \
     --apply
   ```
4. **Post-provision verification（入网验收）**:
   - Start & verify proxy isolation: `sh deploy/phone/proxy/verify.sh --serial <ADB_SERIAL>`
   - Disable Play Store / vendor App Store auto-updates on the phone manually so `com.xingin.xhs` does not silently upgrade past the verified Frida contract.
   - Register the phone's `exit_ip` / `asn` metadata in `config/phone-proxies.json` and check IP/ASN collision audit.
   - Register the phone in `config/pacing.json`: an entry under `devices` with `"role": "warm_in"` (2-hour smooth ramp) or `"hot_standby"` before promoting to `"active"`, and its hours under `sleep`. Without both it takes no work (`PACING_ENTRY_MISSING`, `PACING_SLEEP_MISSING`).
   - Pin at least the `asn` of a proxied phone; pin `exit_ip` alone only for a static address. The exit check sees IPv4 only: `XHS_PROXY_V6KILL` must be loaded (`verify.sh` checks it).
   - Battery: the 50–70% limit works only with `--screen-timeout-ms 2147483647` (never). While charging is paused Android sees no cable, so with a shorter timeout the phone would go dark and, with a PIN, lock; such a phone is paused at 42 °C only. Use no PIN on a dedicated phone.
   - Follows, messages and posts need both the id in `PHONE_ACTIVITY` and an entry with active hours in `config/activity.json`.

## Rollback（回滚步骤）

Each step can be reverted independently on the target device without rebooting or flashing:
1. **Battery guard**: remove `/data/adb/service.d/95-charge-limit.sh` and stop any running `95-charge-limit.sh` process so its `trap` releases charging back to normal.
2. **Transparent proxy**: run `/data/adb/xhs-proxy/stop.sh` as root and move/remove `/data/adb/service.d/99-xhs-proxy.sh` (see `deploy/phone/proxy/README.md`).
3. **Magisk DenyList**: remove individual packages via `magisk --denylist rm <package>` (or disable via `magisk --denylist disable`) as root.
4. **Stability toggles**: reset Android settings (`stay_on_while_plugged_in`, `screen_off_timeout`, `screen_brightness_mode`, `adb_allowed_connection_time`) via `adb -s <SERIAL> shell settings delete ...`.
