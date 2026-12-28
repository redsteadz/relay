#!/usr/bin/env bash
# One command to run the emulator smoke journey against the real app, real notification listener
# (never demo mode), and the synthetic notification fixture app. Saves per-step screenshots, UI
# trees and filtered logs.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

flow="smoke"
apk=""
rebuild_app=0
keep_data=0
offline=0
keep_running=1
out_dir=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    smoke) flow="smoke"; shift ;;
    --flow) flow="$2"; shift 2 ;;
    --apk) apk="$2"; shift 2 ;;
    --rebuild-app) rebuild_app=1; shift ;;
    --keep-data) keep_data=1; shift ;;
    --offline) offline=1; shift ;;
    --stop) keep_running=0; shift ;;
    --out) out_dir="$2"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/emulator/run.sh [smoke] [options]

  --flow NAME       Journey to run (currently: smoke)
  --apk PATH        Install this Relay APK instead of the cached development build
  --rebuild-app     Rebuild the Relay development APK before running
  --keep-data       Do not uninstall Relay first (keeps existing local data)
  --offline         Turn airplane mode on after the JS bundle loads, before notifications
  --out DIR         Artifact directory (default: $RELAY_EMULATOR_HOME/runs/<timestamp>-<flow>)
  --stop            Stop the emulator and Metro when the run finishes
EOF
      exit 0
      ;;
    *) emulator_die "unknown option: $1" ;;
  esac
done

[[ "$flow" == "smoke" ]] || emulator_die "unknown flow: $flow"

if [[ -z "$apk" ]]; then
  apk="$(relay_apk_path)"
  if [[ ! -f "$apk" || "$rebuild_app" == "1" ]]; then
    apk="$(bash "$here/build-app.sh" | tail -1)"
  fi
elif [[ "$rebuild_app" == "1" ]]; then
  emulator_die "--apk and --rebuild-app cannot be used together"
fi
[[ -f "$apk" ]] || emulator_die "Relay APK not found: $apk"

if [[ -z "$out_dir" ]]; then
  out_dir="$RELAY_EMULATOR_RUNS_DIR/$(date -u +%Y%m%dT%H%M%SZ)-$flow"
fi
RUN_DIR="$out_dir"
mkdir -p "$RUN_DIR/maestro" "$RUN_DIR/screenshots" "$RUN_DIR/ui" "$RUN_DIR/logs"
: > "$RUN_DIR/run.log"

exec 3>&2
log() { printf '[run] %s\n' "$*" >&3; printf '[run] %s\n' "$*" >> "$RUN_DIR/run.log"; }

start_metro() {
  local port="$RELAY_METRO_PORT"
  if curl -fsS "http://127.0.0.1:$port/status" 2>/dev/null | grep -q "packager-status:running"; then
    return 0
  fi
  if [[ -f "$RELAY_EMULATOR_HOME/metro.pid" ]] && kill -0 "$(cat "$RELAY_EMULATOR_HOME/metro.pid" 2>/dev/null || echo 0)" 2>/dev/null; then
    :
  else
    rm -f "$RELAY_EMULATOR_HOME/metro.pid"
  fi
  if ss -ltn "sport = :$port" 2>/dev/null | grep -q LISTEN; then
    emulator_die "port $port is already in use by another process"
  fi
  log "starting Metro on 127.0.0.1:$port"
  (
    cd "$RELAY_REPO_ROOT/apps/mobile"
    # Synthetic public values only: the development build needs configuration strings to avoid
    # its missing-config error screen, and nothing in the smoke journey calls a server.
    env -u EXPO_PUBLIC_RELAY_DEMO -u EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS \
      RELAY_BUILD_VARIANT=development RCT_METRO_PORT="$port" EXPO_NO_TELEMETRY=1 \
      EXPO_PUBLIC_SUPABASE_URL="${EXPO_PUBLIC_SUPABASE_URL:-http://127.0.0.1:55321}" \
      EXPO_PUBLIC_SUPABASE_ANON_KEY="${EXPO_PUBLIC_SUPABASE_ANON_KEY:-synthetic-emulator-anon-key}" \
      EXPO_PUBLIC_API_URL="${EXPO_PUBLIC_API_URL:-http://127.0.0.1:3001}" \
      setsid nohup node node_modules/expo/bin/cli start --dev-client --port "$port" --host lan \
      > "$RELAY_EMULATOR_LOG_DIR/metro.log" 2>&1 < /dev/null 3>&- &
    echo $! > "$RELAY_EMULATOR_HOME/metro.pid"
  )
  local elapsed=0
  while (( elapsed < 90 )); do
    if curl -fsS "http://127.0.0.1:$port/status" 2>/dev/null | grep -q "packager-status:running"; then
      return 0
    fi
    if ! kill -0 "$(cat "$RELAY_EMULATOR_HOME/metro.pid" 2>/dev/null || echo 0)" 2>/dev/null; then
      tail -n 30 "$RELAY_EMULATOR_LOG_DIR/metro.log" >> "$RUN_DIR/run.log" || true
      emulator_die "Metro exited during startup (see $RELAY_EMULATOR_LOG_DIR/metro.log)"
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  tail -n 30 "$RELAY_EMULATOR_LOG_DIR/metro.log" >> "$RUN_DIR/run.log" || true
  emulator_die "Metro did not become ready within 90s"
}

install_relay() {
  if [[ "$keep_data" == "0" ]]; then
    adbd uninstall "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true
  fi
  adbd install -r "$apk"
  adbd shell pm grant "$RELAY_FIXTURE_PACKAGE" android.permission.POST_NOTIFICATIONS >/dev/null 2>&1 || true
  adbd shell am force-stop "$RELAY_FIXTURE_PACKAGE" >/dev/null 2>&1 || true
  bash "$here/device.sh" seed-capture "$RELAY_FIXTURE_PACKAGE"
  bash "$here/device.sh" listener grant
  adbd shell am force-stop "$RELAY_FIXTURE_PACKAGE" >/dev/null 2>&1 || true
  if [[ "$keep_data" == "0" ]]; then
    bash "$here/device.sh" clear-notifications >/dev/null 2>&1 || true
  fi
}

launch_relay() {
  adbd logcat -c
  adbd reverse "tcp:$RELAY_METRO_PORT" "tcp:$RELAY_METRO_PORT" >/dev/null
  adbd shell am start -W -a android.intent.action.VIEW \
    -d "exp+relay://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${RELAY_METRO_PORT}" \
    "$RELAY_APP_PACKAGE" >/dev/null
  if ! wait_for_app_ready 120; then
    filtered_logcat > "$RUN_DIR/logs/launch-failure.log"
    adbd exec-out screencap -p > "$RUN_DIR/screenshots/launch-failure.png" || true
    dump_ui_xml > "$RUN_DIR/ui/launch-failure.xml" || true
    emulator_log "app did not reach the welcome screen; see $RUN_DIR/logs/launch-failure.log"
    return 1
  fi
}

run_maestro() {
  local name="$1"
  local flow_file="$2"
  mkdir -p "$RUN_DIR/maestro/$name"
  (
    cd "$RELAY_EMULATOR_HOME/maestro-work"
    "$RELAY_MAESTRO_BIN" test --no-ansi --udid "$RELAY_ANDROID_SERIAL" \
      --test-output-dir "$RUN_DIR/maestro/$name" "$flow_file"
  )
}

onboarding() {
  run_maestro "01-onboarding" "$here/flows/01-onboarding.yaml"
}

post_notifications() {
  if [[ "$offline" == "1" ]]; then
    set_airplane_mode on
    log "airplane mode on; network is off for capture and UI"
  fi
  bash "$here/device.sh" notify --id 101 --title "Fixture order" \
    --text "Your parcel is at the front desk." \
    --big-text "Expanded fixture text: Your parcel is ready at the front desk. Bring photo ID."
  bash "$here/device.sh" notify --id 102 --title "Fixture long message" \
    --text "Long notification, tap to expand" --long 5000
  bash "$here/device.sh" notify --id 103 --title "Fixture chat" \
    --text "Sam: Dinner Friday?" --lines "$(printf 'Sam: Dinner Friday?\nSam: Booked the table for 8pm.')"
  sleep 2
}

open_queue() {
  run_maestro "02-open-queue" "$here/flows/02-open-queue.yaml"
}

open_queue_item() {
  run_maestro "03-open-queue-item" "$here/flows/03-open-queue-item.yaml"
}

verify_capture() {
  local log_file="$RUN_DIR/logs/04-post-notifications.log"
  local enqueued
  enqueued="$(grep -c "capture enqueued" "$log_file" || true)"
  local allowed
  allowed="$(grep -c "package allowed=true package=$RELAY_FIXTURE_PACKAGE" "$log_file" || true)"
  local queue_ui="$RUN_DIR/ui/05-open-queue.xml"
  local rows=0
  if [[ -f "$queue_ui" ]]; then
    rows="$(grep -o "Notification captured" "$queue_ui" | wc -l | tr -d ' ')"
  fi
  printf 'capture enqueued events: %s\nallowed fixture events: %s\nqueue rows in UI tree: %s\n' \
    "$enqueued" "$allowed" "$rows" >> "$RUN_DIR/run.log"
  if [[ "$enqueued" -lt 3 || "$allowed" -lt 3 || "$rows" -lt 3 ]]; then
    emulator_log "expected 3 captures from the real listener, saw enqueued=$enqueued allowed=$allowed queueRows=$rows"
    return 1
  fi
}

CURRENT_STEP=""
on_error() {
  local status=$?
  trap - ERR
  capture_snapshot "$RUN_DIR" "${CURRENT_STEP}-failed" || true
  printf 'step %s failed (exit %s)\n' "$CURRENT_STEP" "$status" >> "$RUN_DIR/run.log"
  printf '[emulator] step %s failed; artifacts in %s\n' "$CURRENT_STEP" "$RUN_DIR" >&3
  exit "$status"
}

run_step() {
  CURRENT_STEP="$1"
  shift
  log "step $CURRENT_STEP"
  printf '=== %s ===\n' "$CURRENT_STEP" >> "$RUN_DIR/run.log"
  "$@" >> "$RUN_DIR/run.log" 2>&1
  capture_snapshot "$RUN_DIR" "$CURRENT_STEP"
  log "step $CURRENT_STEP ok"
  CURRENT_STEP=""
}

cleanup() {
  trap - ERR
  if [[ "$offline" == "1" ]]; then
    set_airplane_mode off >/dev/null 2>&1 || true
  fi
  if [[ "$keep_running" == "0" ]]; then
    bash "$here/stop.sh" >> "$RUN_DIR/run.log" 2>&1 || true
  fi
}
trap on_error ERR
trap cleanup EXIT

log "flow=$flow apk=$apk out=$RUN_DIR"
bash "$here/start.sh" >> "$RUN_DIR/run.log" 2>&1
log "emulator ready: $(adbd shell getprop ro.build.version.release | tr -d '\r\n') $(adbd shell getprop ro.build.type | tr -d '\r\n')"
start_metro
run_step "01-install" install_relay
run_step "02-launch" launch_relay
run_step "03-onboarding" onboarding
run_step "04-post-notifications" post_notifications
run_step "05-open-queue" open_queue
run_step "06-open-queue-item" open_queue_item
run_step "07-verify-capture" verify_capture

printf 'pass\n' > "$RUN_DIR/RESULT"
log "smoke passed: $RUN_DIR"
