#!/usr/bin/env bash
# Builds the Relay development APK on this workstation and copies it out of the Gradle tree.
# The development build is debuggable, uses the real Android notification listener, and needs
# Metro while it runs; it never enables demo mode.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

[[ -x "$JAVA_HOME/bin/java" ]] || emulator_die "JDK 17 not found at $JAVA_HOME; set JAVA_HOME"
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [[ "$node_major" != "22" ]]; then
  echo "[emulator] node $(node -v 2>/dev/null || echo missing) is active; Relay needs Node 22 (nvm use 22.23.2)" >&2
  exit 1
fi

unset EXPO_PUBLIC_RELAY_DEMO EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS
app_dir="$RELAY_REPO_ROOT/apps/mobile"
if [[ ! -d "$app_dir/node_modules" ]]; then
  echo "[emulator] installing workspace dependencies" >&2
  (cd "$RELAY_REPO_ROOT" && pnpm install --frozen-lockfile --store-dir "$RELAY_PNPM_STORE_DIR")
fi

(cd "$RELAY_REPO_ROOT" && pnpm --filter "@relay/mobile^..." build)

cd "$app_dir"
RELAY_BUILD_VARIANT=development node node_modules/expo/bin/cli prebuild --platform android --clean
if [[ -n "${RELAY_ANDROID_NDK_DIR:-}" ]]; then
  [[ -f "$RELAY_ANDROID_NDK_DIR/source.properties" ]] || emulator_die "RELAY_ANDROID_NDK_DIR does not look like an NDK: $RELAY_ANDROID_NDK_DIR"
  printf 'ndk.dir=%s\n' "$RELAY_ANDROID_NDK_DIR" > android/local.properties
fi
cd android
# The emulator is x86_64; building only that ABI saves three native builds and hundreds of MB.
RELAY_BUILD_VARIANT=development ./gradlew assembleDebug \
  -PreactNativeArchitectures=x86_64 --console=plain

source_apk="$app_dir/android/app/build/outputs/apk/debug/app-debug.apk"
[[ -f "$source_apk" ]] || emulator_die "Gradle succeeded but no debug APK was produced"
out="$(relay_apk_path)"
mkdir -p "$(dirname "$out")"
cp "$source_apk" "$out"
echo "$out"
