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

ui_tap_labelled_node() {
  local attr="$1" value="$2" xml="${3:-}"
  [[ -n "$xml" ]] || xml="$(dump_ui_xml)"
  local coords x y
  coords="$(python3 -c '
import re, sys, xml.etree.ElementTree as ET
attr, value = sys.argv[1], sys.argv[2]
try:
    root = ET.fromstring(sys.stdin.read())
except ET.ParseError:
    sys.exit(1)
for node in root.iter("node"):
    if node.attrib.get(attr) == value:
        match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.attrib.get("bounds", ""))
        if match:
            x1, y1, x2, y2 = map(int, match.groups())
            print((x1 + x2) // 2, (y1 + y2) // 2)
            sys.exit(0)
sys.exit(1)
' "$attr" "$value" <<< "$xml")" || return 1
  [[ -n "$coords" ]] || return 1
  read -r x y <<< "$coords"
  adbd shell input tap "$x" "$y" >/dev/null 2>&1
}

reopen_dev_client_url() {
  adbd reverse "tcp:$RELAY_METRO_PORT" "tcp:$RELAY_METRO_PORT" >/dev/null 2>&1 || true
  adbd shell "am start -W -a android.intent.action.VIEW -d 'exp+relay://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${RELAY_METRO_PORT}' '$RELAY_APP_PACKAGE'" >/dev/null 2>&1 || true
}

# The Expo development client shows its own onboarding or launcher over Relay until the
# developer menu is acknowledged with Continue and closed. Pressing Back does not save that
# acknowledgement and can finish Relay's activity back to the development launcher, so handle
# the overlay explicitly instead.
handle_dev_overlay() {
  local xml="$1"
  if grep -qF "This is the developer menu" <<< "$xml" && grep -qF 'text="Continue"' <<< "$xml"; then
    ui_tap_labelled_node "text" "Continue" "$xml" && return 0
  fi
  if grep -qF "Open React Native dev menu" <<< "$xml" ||
    grep -qF "Toggle performance monitor" <<< "$xml"; then
    ui_tap_labelled_node "content-desc" "Close" "$xml" && return 0
  fi
  if grep -qF "DEVELOPMENT SERVERS" <<< "$xml" && grep -qF "Relay" <<< "$xml"; then
    reopen_dev_client_url
    return 0
  fi
  return 1
}

wait_for_ui_text() {
  local text="$1"
  local timeout="${2:-90}"
  local start=$SECONDS
  while (( SECONDS - start < timeout )); do
    local xml
    xml="$(dump_ui_xml)"
    if grep -qF -- "$text" <<< "$xml"; then
      return 0
    fi
    if handle_dev_overlay "$xml"; then
      sleep 1
      continue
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
    if handle_dev_overlay "$xml"; then
      sleep 1
      continue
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
