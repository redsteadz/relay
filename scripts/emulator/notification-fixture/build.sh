#!/usr/bin/env bash
# Builds the synthetic notification poster app with the platform SDK only (no Gradle project).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../env.sh
source "$here/../env.sh"

out="${1:-$RELAY_EMULATOR_HOME/apks/notification-fixture.apk}"
work="$(mktemp -d "${TMPDIR:-/tmp}/relay-notification-fixture.XXXXXX")"
trap 'rm -rf "$work"' EXIT

android_jar="$ANDROID_HOME/platforms/android-36/android.jar"
if [[ ! -f "$android_jar" ]]; then
  android_jar="$(find "$ANDROID_HOME/platforms" -maxdepth 2 -name android.jar | sort | tail -1)"
fi
build_tools="$ANDROID_HOME/build-tools/36.0.0"
if [[ ! -d "$build_tools" ]]; then
  build_tools="$(find "$ANDROID_HOME/build-tools" -maxdepth 1 -mindepth 1 -type d | sort | tail -1)"
fi

mkdir -p "$work/classes" "$work/dex" "$(dirname "$out")"

"$build_tools/aapt2" link \
  --manifest "$here/AndroidManifest.xml" \
  -I "$android_jar" \
  --min-sdk-version 24 \
  --target-sdk-version 35 \
  -o "$work/unsigned.apk"

"$JAVA_HOME/bin/javac" \
  -source 11 -target 11 \
  -classpath "$android_jar" \
  -d "$work/classes" \
  "$here"/src/com/redsteadz/notificationfixture/*.java

"$build_tools/d8" \
  --lib "$android_jar" \
  --min-api 24 \
  --output "$work/dex" \
  "$work"/classes/com/redsteadz/notificationfixture/*.class

(cd "$work/dex" && "$JAVA_HOME/bin/jar" uf "$work/unsigned.apk" classes.dex)

"$build_tools/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"

keystore="$RELAY_EMULATOR_HOME/fixture.keystore"
if [[ ! -f "$keystore" ]]; then
  "$JAVA_HOME/bin/keytool" -genkeypair -noprompt \
    -keystore "$keystore" -storepass android -keypass android \
    -alias fixture -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Relay Notification Fixture,O=Relay Test" >/dev/null 2>&1
  chmod 600 "$keystore"
fi

"$build_tools/apksigner" sign \
  --ks "$keystore" --ks-key-alias fixture \
  --ks-pass pass:android --key-pass pass:android \
  --v4-signing-enabled false \
  --out "$out" "$work/aligned.apk"

"$build_tools/apksigner" verify "$out" >/dev/null
echo "Built $out"
