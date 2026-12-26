#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="${BUILD_DIR:-$SCRIPT_DIR/build}"
DIST_DIR="${DIST_DIR:-$SCRIPT_DIR/dist}"
OUT_APK="$DIST_DIR/ucc-lsposed-observer.apk"
COMPILE_ONLY=0
if [[ "${1:-}" == "--compile-only" ]]; then
  COMPILE_ONLY=1
fi

command -v javac >/dev/null 2>&1 || { echo "ERROR: javac not found in PATH" >&2; exit 1; }

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/stubs-classes" "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$BUILD_DIR/res-flat" "$DIST_DIR"

echo "[1/5] Compiling compile-only Android/Xposed stubs (Java 8)..."
mapfile -t STUB_FILES < <(find "$SCRIPT_DIR/stubs" -name '*.java' | sort)
javac --release 8 -d "$BUILD_DIR/stubs-classes" "${STUB_FILES[@]}"

echo "[2/5] Compiling observer module sources (Java 8)..."
mapfile -t SRC_FILES < <(find "$SCRIPT_DIR/src" -name '*.java' | sort)
javac --release 8 -cp "$BUILD_DIR/stubs-classes" -d "$BUILD_DIR/classes" "${SRC_FILES[@]}"

if [[ "$COMPILE_ONLY" == "1" ]]; then
  echo "Compile-only verification succeeded."
  exit 0
fi

echo "[3/5] Dexing compiled classes with d8..."
mapfile -t CLASS_FILES < <(find "$BUILD_DIR/classes" -name '*.class' | sort)
if [[ -n "${D8_JAR:-}" ]]; then
  java -cp "$D8_JAR" com.android.tools.r8.D8 --min-api 26 --output "$BUILD_DIR/dex" "${CLASS_FILES[@]}"
elif command -v d8 >/dev/null 2>&1; then
  d8 --min-api 26 --output "$BUILD_DIR/dex" "${CLASS_FILES[@]}"
else
  echo "ERROR: set D8_JAR or install d8 on PATH" >&2
  exit 1
fi

ANDROID_PLATFORM_JAR="${ANDROID_JAR:-${FRAMEWORK_RES_APK:-}}"
if [[ -z "$ANDROID_PLATFORM_JAR" || ! -f "$ANDROID_PLATFORM_JAR" ]]; then
  echo "ERROR: set ANDROID_JAR (or pulled FRAMEWORK_RES_APK) to link resources with aapt2" >&2
  exit 1
fi
command -v aapt2 >/dev/null 2>&1 || { echo "ERROR: aapt2 not found in PATH" >&2; exit 1; }

echo "[4/5] Compiling resources and linking APK with aapt2..."
aapt2 compile --dir "$SCRIPT_DIR/res" -o "$BUILD_DIR/res-flat/res.zip"
aapt2 link   -I "$ANDROID_PLATFORM_JAR"   --manifest "$SCRIPT_DIR/AndroidManifest.xml"   --min-sdk-version 26   --target-sdk-version 33   -A "$SCRIPT_DIR/assets"   -o "$BUILD_DIR/unsigned.apk"   "$BUILD_DIR/res-flat/res.zip"

python3 - "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/dex/classes.dex" <<'PYEOF'
import sys, zipfile
apk_path, dex_path = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk_path, 'a', compression=zipfile.ZIP_STORED) as zf:
    zf.write(dex_path, arcname='classes.dex')
PYEOF

APK_TO_SIGN="$BUILD_DIR/unsigned.apk"
if command -v zipalign >/dev/null 2>&1; then
  zipalign -f -p 4 "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/aligned.apk"
  APK_TO_SIGN="$BUILD_DIR/aligned.apk"
fi

echo "[5/5] V2-signing APK..."
KEYSTORE="${KEYSTORE:-$BUILD_DIR/debug.keystore}"
KEY_ALIAS="${KEY_ALIAS:-uccobserver}"
KEYSTORE_PASS="${KEYSTORE_PASS:-uccobserver}"
if [[ ! -f "$KEYSTORE" ]]; then
  command -v keytool >/dev/null 2>&1 || { echo "ERROR: keytool not found to generate debug keystore" >&2; exit 1; }
  keytool -genkeypair -v -keystore "$KEYSTORE" -storepass "$KEYSTORE_PASS" -keypass "$KEYSTORE_PASS"     -alias "$KEY_ALIAS" -keyalg RSA -keysize 2048 -validity 3650     -dname "CN=UCC Observer, OU=PCDTECH, O=PCDTECH, L=Seoul, C=KR"
fi

if command -v apksigner >/dev/null 2>&1; then
  apksigner sign --v1-signing-enabled true --v2-signing-enabled true     --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" --ks-pass "pass:$KEYSTORE_PASS" --key-pass "pass:$KEYSTORE_PASS"     --out "$OUT_APK" "$APK_TO_SIGN"
elif [[ -n "${APKSIG_JAR:-}" ]]; then
  java -jar "$APKSIG_JAR" sign --v1-signing-enabled true --v2-signing-enabled true     --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" --ks-pass "pass:$KEYSTORE_PASS" --key-pass "pass:$KEYSTORE_PASS"     --out "$OUT_APK" "$APK_TO_SIGN"
else
  echo "ERROR: install apksigner on PATH or set APKSIG_JAR" >&2
  exit 1
fi

echo "Built signed LSPosed observer APK: $OUT_APK"
