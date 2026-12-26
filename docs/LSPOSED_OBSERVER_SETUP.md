# LSPosed Passive Observer Setup & Rollback (Dual Observer Mode)

UCC supports per-device observer selection between legacy **Frida** (`frida`, default) and the **LSPosed Java passive observer** (`lsposed`, zero Frida runtime/injection):

- `CRAWLER_PHONE_OBSERVER`: fleet default (`frida` | `lsposed`, default `frida`).
- `CRAWLER_PHONE_OBSERVER_DEVICES`: per-serial override, comma-separated `<serial>:<mode>`, e.g.:
  ```
  CRAWLER_PHONE_OBSERVER_DEVICES=7e9c701e:lsposed,c7dee0b3:frida
  ```
- In `lsposed` mode:
  - `PhoneRuntime` skips `frida-server` push/start/kill (`ensureServer()` is a no-op) and forwards `tcp:0 -> tcp:27044`.
  - `ObserverHost` spawns `adapters/xhs-phone/lsposed_host.py` (zero `frida` import), which speaks loopback JSON-RPC (`127.0.0.1:27044`) with `top.pcdtech.ucc.observer`.
  - All redaction, contract verification, `adb forward` lifecycle, and `UiResponseCapture` evidence checks remain identical.

## Building the LSPosed Module APK

```bash
cd android/lsposed-observer
ANDROID_JAR=/path/to/android-33/android.jar ./build-apk.sh
# Output: android/lsposed-observer/dist/ucc-lsposed-observer.apk
```

Use `./build-apk.sh --compile-only` to verify Java 8 compilation against `stubs/` without Android SDK tools.

## Device Setup

> **Safety**: Never reboot, flash, or alter Magisk/Zygisk modules unprompted. Complete manual device steps only during a supervised maintenance window.

### 1. Redmi (`7e9c701e`) — LSPosed v2.2.0 Pre-Installed

1. Install the signed module APK:
   ```bash
   adb -s 7e9c701e install -r android/lsposed-observer/dist/ucc-lsposed-observer.apk
   ```
2. Open **LSPosed Manager** -> **Modules** -> **UCC XHS Observer**:
   - Enable module toggle.
   - Verify scope is **only** `com.xingin.xhs` (pre-declared via `xposed_scope`).
3. Force-stop and relaunch Xiaohongshu (`com.xingin.xhs`).
4. Smoke-verify loopback RPC (read-only):
   ```bash
   adb -s 7e9c701e forward tcp:27044 tcp:27044
   printf '{"rpc":"ping","id":1,"args":[]}\n' | nc -w 3 127.0.0.1 27044
   adb -s 7e9c701e forward --remove tcp:27044
   ```
   Expected reply contains `"ok":true` and `"package":"com.xingin.xhs"`.
5. Enable dual-mode for Redmi in UCC environment:
   ```
   CRAWLER_PHONE_OBSERVER_DEVICES=7e9c701e:lsposed,c7dee0b3:frida
   ```

### 2. OPPO (`c7dee0b3`) — Manual Zygisk + LSPosed Checklist

1. Keep OPPO on `c7dee0b3:frida` until Redmi has soaked cleanly.
2. During a supervised window (human-confirmed reboot required):
   - Open Magisk -> Settings -> enable **Zygisk**.
   - Install LSPosed Zygisk zip in Magisk Modules (do **not** flash or reboot unprompted).
   - Perform one supervised reboot and confirm LSPosed Manager reports **Activated**.
3. Repeat Redmi steps 1-4 using `-s c7dee0b3`.
4. Switch OPPO by updating `CRAWLER_PHONE_OBSERVER_DEVICES=7e9c701e:lsposed,c7dee0b3:lsposed` (or `CRAWLER_PHONE_OBSERVER=lsposed`).

## Instant Rollback to Frida

1. Remove the serial from `CRAWLER_PHONE_OBSERVER_DEVICES` (or set `<serial>:frida` / `CRAWLER_PHONE_OBSERVER=frida`).
2. Restart the UCC service; `PhoneRuntime` immediately resumes managed `frida-server` on port `27043` and `ObserverHost` resumes `observer_host.py`.
3. Optionally disable **UCC XHS Observer** in LSPosed Manager and force-stop `com.xingin.xhs`.
