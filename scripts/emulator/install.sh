#!/usr/bin/env bash
# One-time setup for the Android emulator harness on a Linux workstation with KVM.
# Everything it installs lives under $RELAY_EMULATOR_HOME (default ~/.bloks/relay-emulator).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

[[ -r /dev/kvm && -w /dev/kvm ]] || emulator_die "/dev/kvm is not available; the emulator needs hardware acceleration"

MAESTRO_VERSION="cli-2.14.0"
MAESTRO_SHA256="8ec4d45b57d8fe1cabac5063fba93fe8badd1b0768a01918be2c192b28b96500"

mkdir -p "$RELAY_EMULATOR_HOME" "$ANDROID_HOME" "$ANDROID_USER_HOME" "$ANDROID_AVD_HOME" \
  "$RELAY_EMULATOR_HOME/cache/npm" "$RELAY_EMULATOR_HOME/cache/xdg" "$COREPACK_HOME" \
  "$RELAY_MAESTRO_HOME/.maestro" "$RELAY_EMULATOR_HOME/maestro-work"

base_sdk="${BASE_ANDROID_SDK:-$HOME/Android/Sdk}"
if [[ -d "$base_sdk" ]]; then
  for entry in platforms build-tools platform-tools cmake licenses; do
    if [[ -e "$base_sdk/$entry" && ! -e "$ANDROID_HOME/$entry" ]]; then
      ln -s "$base_sdk/$entry" "$ANDROID_HOME/$entry"
    fi
  done
  if [[ -d "$base_sdk/cmdline-tools" && ! -e "$ANDROID_HOME/cmdline-tools" ]]; then
    cp -a "$base_sdk/cmdline-tools" "$ANDROID_HOME/cmdline-tools"
  fi
fi

[[ -x "$ANDROID_HOME/cmdline-tools/latest/bin/android" ]] || emulator_die "Android cmdline-tools not found under $ANDROID_HOME; install the Android SDK command-line tools first"
[[ -n "${JAVA_HOME:-}" && -x "$JAVA_HOME/bin/java" ]] || emulator_die "JDK 17 not found; set JAVA_HOME"

if [[ ! -x "$ANDROID_HOME/emulator/emulator" || ! -d "$ANDROID_HOME/system-images/android-35/google_apis/x86_64" ]]; then
  emulator_log "installing emulator and Android 15 google_apis x86_64 system image"
  yes | "$ANDROID_HOME/cmdline-tools/latest/bin/android" sdk install \
    "$RELAY_ANDROID_EMULATOR_PACKAGE" "system-images/android-35/google_apis/x86_64" --no-metrics
fi

if [[ ! -d "$ANDROID_AVD_HOME/$RELAY_AVD_NAME.avd" ]]; then
  emulator_log "creating AVD $RELAY_AVD_NAME"
  echo no | "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" create avd \
    -n "$RELAY_AVD_NAME" -k "$RELAY_ANDROID_SYSTEM_IMAGE" -d pixel_7 --force
  config="$ANDROID_AVD_HOME/$RELAY_AVD_NAME.avd/config.ini"
  sed -i \
    -e 's/^disk.dataPartition.size=.*/disk.dataPartition.size=3G/' \
    -e 's/^hw.camera.back=.*/hw.camera.back=none/' \
    -e 's/^hw.audioInput=.*/hw.audioInput=no/' \
    -e 's/^hw.audioOutput=.*/hw.audioOutput=no/' \
    -e 's/^hw.gpu.enabled=.*/hw.gpu.enabled=yes/' \
    -e 's/^hw.gpu.mode=.*/hw.gpu.mode=swiftshader_indirect/' \
    -e 's/^hw.keyboard=.*/hw.keyboard=yes/' \
    -e 's/^fastboot.forceColdBoot=.*/fastboot.forceColdBoot=yes/' \
    -e 's/^fastboot.forceFastBoot=.*/fastboot.forceFastBoot=no/' \
    "$config"
fi

if [[ ! -x "$RELAY_MAESTRO_BIN" ]]; then
  emulator_log "downloading Maestro $MAESTRO_VERSION"
  download_dir="$(mktemp -d "${TMPDIR:-/tmp}/relay-maestro.XXXXXX")"
  trap 'rm -rf "$download_dir"' EXIT
  curl -fsSL -o "$download_dir/maestro.zip" \
    "https://github.com/mobile-dev-inc/Maestro/releases/download/$MAESTRO_VERSION/maestro.zip"
  actual="$(sha256sum "$download_dir/maestro.zip" | awk '{print $1}')"
  [[ "$actual" == "$MAESTRO_SHA256" ]] || emulator_die "Maestro checksum mismatch: $actual"
  unzip -q -o "$download_dir/maestro.zip" -d "$RELAY_EMULATOR_HOME/maestro"
fi

ensure_fixture_apk >/dev/null
emulator_log "installed under $RELAY_EMULATOR_HOME"
emulator_log "start: scripts/emulator/start.sh   smoke: scripts/emulator/run.sh"
