#!/usr/bin/env bash
# Shared paths and toolchain environment for the Android emulator harness.
# Source this file: source scripts/emulator/env.sh

_emulator_env_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export RELAY_REPO_ROOT="${RELAY_REPO_ROOT:-$(cd "$_emulator_env_dir/../.." && pwd)}"
export RELAY_EMULATOR_HOME="${RELAY_EMULATOR_HOME:-$HOME/.bloks/relay-emulator}"
export RELAY_AVD_NAME="${RELAY_AVD_NAME:-relay_api35}"
export RELAY_ANDROID_SERIAL="${RELAY_ANDROID_SERIAL:-emulator-5554}"
export RELAY_APP_PACKAGE="${RELAY_APP_PACKAGE:-com.redsteadz.relay}"
export RELAY_FIXTURE_PACKAGE="${RELAY_FIXTURE_PACKAGE:-com.redsteadz.notificationfixture}"
export RELAY_LISTENER_COMPONENT="${RELAY_LISTENER_COMPONENT:-com.redsteadz.relay/com.redsteadz.relaydeviceingress.RelayNotificationListenerService}"
export RELAY_SYNTHETIC_TENANT="${RELAY_SYNTHETIC_TENANT:-relay-synthetic-local-development-notification-capture}"
export RELAY_METRO_PORT="${RELAY_METRO_PORT:-8088}"
export RELAY_ANDROID_EMULATOR_PACKAGE="emulator"
export RELAY_ANDROID_SYSTEM_IMAGE="system-images;android-35;google_apis;x86_64"

if [[ -x "$HOME/.local/share/jdk/17/bin/java" ]]; then
  export JAVA_HOME="${JAVA_HOME:-$HOME/.local/share/jdk/17}"
fi
export ANDROID_HOME="${ANDROID_HOME:-$RELAY_EMULATOR_HOME/sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export ANDROID_USER_HOME="$RELAY_EMULATOR_HOME/android-user"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$RELAY_EMULATOR_HOME/avd"
export RELAY_SHARED_CACHES_DIR="${RELAY_SHARED_CACHES_DIR:-$HOME/.bloks/shared-caches}"
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$RELAY_SHARED_CACHES_DIR/gradle}"
export COREPACK_HOME="$RELAY_EMULATOR_HOME/cache/corepack"
export npm_config_cache="$RELAY_EMULATOR_HOME/cache/npm"
export XDG_CACHE_HOME="$RELAY_EMULATOR_HOME/cache/xdg"
export PNPM_HOME="$RELAY_EMULATOR_HOME/pnpm-home"
export RELAY_PNPM_STORE_DIR="${RELAY_PNPM_STORE_DIR:-$RELAY_SHARED_CACHES_DIR/pnpm-store}"

export RELAY_MAESTRO_DIR="$RELAY_EMULATOR_HOME/maestro/maestro"
export RELAY_MAESTRO_BIN="$RELAY_MAESTRO_DIR/bin/maestro"
export RELAY_MAESTRO_HOME="$RELAY_EMULATOR_HOME/home"
export MAESTRO_OPTS="${MAESTRO_OPTS:-"-Duser.home=$RELAY_MAESTRO_HOME"}"
export MAESTRO_CLI_NO_ANALYTICS=1
export MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true

export RELAY_EMULATOR_RUNS_DIR="$RELAY_EMULATOR_HOME/runs"
export RELAY_EMULATOR_LOG_DIR="$RELAY_EMULATOR_HOME/logs"
export RELAY_EMULATOR_APK_DIR="$RELAY_EMULATOR_HOME/apks"
mkdir -p "$RELAY_EMULATOR_HOME" "$RELAY_EMULATOR_RUNS_DIR" "$RELAY_EMULATOR_LOG_DIR" \
  "$RELAY_EMULATOR_APK_DIR" "$RELAY_MAESTRO_HOME/.maestro" "$ANDROID_USER_HOME" \
  "$ANDROID_AVD_HOME" "$GRADLE_USER_HOME" "$RELAY_EMULATOR_HOME/cache/npm" \
  "$RELAY_EMULATOR_HOME/cache/xdg" "$COREPACK_HOME"

export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$RELAY_MAESTRO_DIR/bin:$PNPM_HOME:$PATH"

if [[ -s "$HOME/.config/nvm/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/.config/nvm/nvm.sh" >/dev/null 2>&1 || true
  nvm use 22.23.2 >/dev/null 2>&1 || true
fi
