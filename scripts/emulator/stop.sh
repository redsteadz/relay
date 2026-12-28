#!/usr/bin/env bash
# Stops the emulator and the Metro server started for it.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

adbd emu kill >/dev/null 2>&1 || true

if [[ -f "$RELAY_EMULATOR_HOME/emulator.pid" ]]; then
  pid="$(cat "$RELAY_EMULATOR_HOME/emulator.pid" 2>/dev/null || true)"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
  fi
  rm -f "$RELAY_EMULATOR_HOME/emulator.pid"
fi

# The emulator console token lives under the read-only home on this workstation, so `adb emu kill`
# can fail. Stop the qemu process for this AVD directly and wait for it to exit.
for pid in $(pgrep -f "$ANDROID_HOME/emulator/.*-avd $RELAY_AVD_NAME" 2>/dev/null || true); do
  kill "$pid" 2>/dev/null || true
done
for _ in $(seq 1 20); do
  if ! pgrep -f "$ANDROID_HOME/emulator/.*-avd $RELAY_AVD_NAME" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
for pid in $(pgrep -f "$ANDROID_HOME/emulator/.*-avd $RELAY_AVD_NAME" 2>/dev/null || true); do
  kill -9 "$pid" 2>/dev/null || true
done

if [[ -f "$RELAY_EMULATOR_HOME/metro.pid" ]]; then
  pid="$(cat "$RELAY_EMULATOR_HOME/metro.pid" 2>/dev/null || true)"
  if [[ -n "$pid" ]]; then
    kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  fi
  rm -f "$RELAY_EMULATOR_HOME/metro.pid"
fi

emulator_log "stopped"
