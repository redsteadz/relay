#!/usr/bin/env bash
# Small helpers shared by the emulator scripts. Source after env.sh.

adbd() {
  adb -s "$RELAY_ANDROID_SERIAL" "$@"
}

emulator_log() {
  echo "[emulator] $*"
}

emulator_die() {
  echo "[emulator] error: $*" >&2
  exit 1
}

android_build_tools() {
  local directory
  directory="$(find "$ANDROID_HOME/build-tools" -maxdepth 1 -mindepth 1 -type d | sort | tail -1)"
  [[ -n "$directory" ]] || emulator_die "Android build-tools are not installed under $ANDROID_HOME"
  echo "$directory"
}

android_jar() {
  local jar
  jar="$(find "$ANDROID_HOME/platforms" -maxdepth 2 -name android.jar | sort | tail -1)"
  [[ -n "$jar" ]] || emulator_die "Android platform android.jar is not installed under $ANDROID_HOME"
  echo "$jar"
}

fixture_apk_path() {
  echo "$RELAY_EMULATOR_APK_DIR/notification-fixture.apk"
}

relay_apk_path() {
  echo "$RELAY_EMULATOR_APK_DIR/relay-development.apk"
}

ensure_fixture_apk() {
  local apk
  apk="$(fixture_apk_path)"
  if [[ ! -f "$apk" || "${RELAY_REBUILD_FIXTURE:-0}" == "1" ]]; then
    bash "$RELAY_REPO_ROOT/scripts/emulator/notification-fixture/build.sh" "$apk"
  fi
  echo "$apk"
}

ensure_fixture_installed() {
  local apk
  apk="$(ensure_fixture_apk)"
  adbd install -r "$apk" >/dev/null
  adbd shell pm grant "$RELAY_FIXTURE_PACKAGE" android.permission.POST_NOTIFICATIONS >/dev/null 2>&1 || true
}

wait_for_boot() {
  local timeout="${1:-180}"
  local elapsed=0
  while (( elapsed < timeout )); do
    if adbd get-state >/dev/null 2>&1; then
      local booted
      booted="$(adbd shell getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')"
      if [[ "$booted" == "1" ]]; then
        return 0
      fi
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  return 1
}

ensure_adb_root() {
  local uid
  uid="$(adbd shell id -u 2>/dev/null | tr -d '\r\n')"
  if [[ "$uid" == "0" ]]; then
    return 0
  fi
  adbd root >/dev/null 2>&1 || true
  local elapsed=0
  while (( elapsed < 30 )); do
    sleep 1
    uid="$(adbd shell id -u 2>/dev/null | tr -d '\r\n')"
    if [[ "$uid" == "0" ]]; then
      return 0
    fi
    elapsed=$((elapsed + 1))
  done
  return 1
}

device_time_epoch() {
  adbd shell date +%s 2>/dev/null | tr -d '\r\n'
}

set_device_time_epoch() {
  local epoch="$1"
  adbd shell settings put global auto_time 0 >/dev/null
  if adbd shell id -u | tr -d '\r\n' | grep -qx 0; then
    adbd shell date -u -s "@$epoch" >/dev/null
  else
    adbd shell su 0 date -u -s "@$epoch" >/dev/null
  fi
}

set_airplane_mode() {
  local state="$1"
  case "$state" in
    on) adbd shell cmd connectivity airplane-mode enable >/dev/null ;;
    off) adbd shell cmd connectivity airplane-mode disable >/dev/null ;;
    *) emulator_die "airplane mode must be on or off" ;;
  esac
  local actual
  actual="$(adbd shell settings get global airplane_mode_on 2>/dev/null | tr -d '\r\n')"
  if [[ "$state" == "on" && "$actual" != "1" ]]; then
    emulator_die "airplane mode did not turn on (global=$(printf '%q' "$actual"))"
  fi
  if [[ "$state" == "off" && "$actual" != "0" ]]; then
    emulator_die "airplane mode did not turn off (global=$(printf '%q' "$actual"))"
  fi
}

filtered_logcat() {
  adbd logcat -d -v threadtime \
    RelayNotificationCapture:V ReactNativeJS:V ReactNative:V AndroidRuntime:V '*:S' "$@"
}

dump_ui_xml() {
  adbd shell uiautomator dump /sdcard/relay-emulator-ui.xml >/dev/null 2>&1 || true
  adbd exec-out cat /sdcard/relay-emulator-ui.xml 2>/dev/null || true
  adbd shell rm -f /sdcard/relay-emulator-ui.xml >/dev/null 2>&1 || true
}

wait_for_ui_text() {
  local text="$1"
  local timeout="${2:-90}"
  local start=$SECONDS
  while (( SECONDS - start < timeout )); do
    if dump_ui_xml | grep -qF -- "$text"; then
      return 0
    fi
    sleep 2
  done
  return 1
}

wait_for_app_ready() {
  local timeout="${1:-120}"
  local start=$SECONDS
  while (( SECONDS - start < timeout )); do
    local xml
    xml="$(dump_ui_xml)"
    if grep -qF "Get started" <<< "$xml"; then
      return 0
    fi
    if grep -qF "This is the developer menu" <<< "$xml" ||
      grep -qF "React Native dev menu" <<< "$xml" ||
      grep -qF "Open React Native dev menu" <<< "$xml"; then
      adbd shell input keyevent 4 >/dev/null 2>&1 || true
    fi
    sleep 2
  done
  return 1
}

capture_snapshot() {
  local run_dir="$1"
  local step="$2"
  mkdir -p "$run_dir/screenshots" "$run_dir/ui" "$run_dir/logs"
  adbd exec-out screencap -p > "$run_dir/screenshots/$step.png"
  adbd shell uiautomator dump /sdcard/relay-emulator-ui.xml >/dev/null 2>&1 || true
  adbd exec-out cat /sdcard/relay-emulator-ui.xml > "$run_dir/ui/$step.xml" 2>/dev/null || true
  adbd shell rm -f /sdcard/relay-emulator-ui.xml >/dev/null 2>&1 || true
  filtered_logcat > "$run_dir/logs/$step.log"
}
