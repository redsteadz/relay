#!/usr/bin/env bash
# One command to boot the headless, rooted Android emulator and prepare it for tests.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

restart=0
for argument in "$@"; do
  case "$argument" in
    --restart) restart=1 ;;
    -h|--help)
      echo "Usage: scripts/emulator/start.sh [--restart]"
      echo "Starts AVD $RELAY_AVD_NAME headless, roots it, disables animations, syncs the clock,"
      echo "and installs the synthetic notification fixture app."
      exit 0
      ;;
    *) emulator_die "unknown option: $argument" ;;
  esac
done

[[ -x "$ANDROID_HOME/emulator/emulator" ]] || emulator_die "emulator is not installed; run scripts/emulator/install.sh"
[[ -d "$ANDROID_AVD_HOME/$RELAY_AVD_NAME.avd" ]] || emulator_die "AVD $RELAY_AVD_NAME is missing; run scripts/emulator/install.sh"

mkdir -p "$RELAY_EMULATOR_LOG_DIR"

if (( restart )); then
  adbd emu kill >/dev/null 2>&1 || true
  sleep 2
fi

if ! adbd get-state >/dev/null 2>&1; then
  emulator_log "starting $RELAY_AVD_NAME on $RELAY_ANDROID_SERIAL"
  emulator_port="${RELAY_ANDROID_SERIAL#emulator-}"
  if [[ ! "$emulator_port" =~ ^[0-9]+$ ]]; then
    emulator_die "RELAY_ANDROID_SERIAL must look like emulator-5554"
  fi
  setsid nohup "$ANDROID_HOME/emulator/emulator" \
    -avd "$RELAY_AVD_NAME" \
    -port "$emulator_port" \
    -no-window -no-audio -no-boot-anim -no-snapshot \
    -gpu swiftshader_indirect -memory 3072 -cores 4 -no-metrics \
    > "$RELAY_EMULATOR_LOG_DIR/emulator.log" 2>&1 < /dev/null 3>&- &
  echo $! > "$RELAY_EMULATOR_HOME/emulator.pid"
fi

if ! wait_for_boot 180; then
  tail -n 40 "$RELAY_EMULATOR_LOG_DIR/emulator.log" >&2 || true
  emulator_die "emulator did not finish booting within 180s"
fi

ensure_adb_root || emulator_die "could not get root adb on $RELAY_ANDROID_SERIAL"

# Deterministic device baseline: no animations, no lock screen, stay awake, host-synced clock.
adbd shell settings put global window_animation_scale 0 >/dev/null
adbd shell settings put global transition_animation_scale 0 >/dev/null
adbd shell settings put global animator_duration_scale 0 >/dev/null
adbd shell settings put global stay_on_while_plugged_in 7 >/dev/null
adbd shell settings put global auto_time 0 >/dev/null
adbd shell settings put global auto_time_zone 0 >/dev/null
adbd shell setprop persist.sys.timezone UTC >/dev/null
adbd shell cmd alarm set-timezone UTC >/dev/null 2>&1 || true
set_device_time_epoch "$(date +%s)"
adbd shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true
adbd shell wm dismiss-keyguard >/dev/null 2>&1 || true
set_airplane_mode off

ensure_fixture_installed

android_version="$(adbd shell getprop ro.build.version.release | tr -d '\r\n')"
emulator_log "ready: $RELAY_ANDROID_SERIAL Android $android_version, root, fixture $RELAY_FIXTURE_PACKAGE"
