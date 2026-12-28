#!/usr/bin/env bash
# Seeds an installed old Relay build with captured notifications, upgrades it in place to a newer
# build, and launches the new build. Saves raw and backed-up databases, screenshots, UI trees and
# filtered logs on both sides of the upgrade.
#
# Use this for a quick manual upgrade check. The exhaustive scenarios (killed mid-copy, full storage,
# schema verification) are in scripts/emulator/upgrade-check.sh.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/emulator/upgrade.sh --new-apk PATH [--old-apk PATH] [options]

  --old-apk PATH       Relay APK for the old install (default: $RELAY_EMULATOR_HOME/apks/relay-01d5139-development.apk)
  --new-apk PATH       Relay APK to upgrade to
  --messages N         Fixture notifications to capture before upgrading (default: 3)
  --no-metro           Do not start Metro or use the development-client deep link (release APK)
  --settle-seconds N   Wait after the new build reaches its first screen (default: 15)
  --out DIR            Evidence directory (default: $RELAY_EMULATOR_HOME/runs/<timestamp>-upgrade-smoke)
  --stop               Stop the emulator when finished
  -h, --help
EOF
}

old_apk="$RELAY_EMULATOR_APK_DIR/relay-01d5139-development.apk"
new_apk=""
messages=3
use_metro=1
settle_seconds=15
stop_after=0
out_dir=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --old-apk) old_apk="$2"; shift 2 ;;
    --new-apk) new_apk="$2"; shift 2 ;;
    --messages) messages="$2"; shift 2 ;;
    --no-metro) use_metro=0; shift ;;
    --settle-seconds) settle_seconds="$2"; shift 2 ;;
    --out) out_dir="$2"; shift 2 ;;
    --stop) stop_after=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) emulator_die "unknown option: $1" ;;
  esac
done

[[ -n "$new_apk" ]] || { usage >&2; exit 2; }
[[ -f "$old_apk" ]] || emulator_die "old APK not found: $old_apk"
[[ -f "$new_apk" ]] || emulator_die "new APK not found: $new_apk"
[[ "$messages" =~ ^[0-9]+$ && "$messages" -ge 1 && "$messages" -le 20 ]] ||
  emulator_die "--messages must be between 1 and 20"

if [[ -z "$out_dir" ]]; then
  out_dir="$RELAY_EMULATOR_RUNS_DIR/$(date -u +%Y%m%dT%H%M%SZ)-upgrade-smoke"
fi
RUN_DIR="$out_dir"
mkdir -p "$RUN_DIR"/{before,after,logs,ui,screenshots}
: > "$RUN_DIR/run.log"

exec 3>&2
log() { printf '[upgrade] %s\n' "$*" >&3; printf '[upgrade] %s\n' "$*" >> "$RUN_DIR/run.log"; }

APP_DB_DIR="/data/data/$RELAY_APP_PACKAGE/databases"
METRO_STARTED=0
CURRENT_STEP=""

cleanup() {
  local status=$?
  if [[ "$METRO_STARTED" == "1" && -f "$RELAY_EMULATOR_HOME/metro.pid" ]]; then
    kill "$(cat "$RELAY_EMULATOR_HOME/metro.pid" 2>/dev/null || echo 0)" >/dev/null 2>&1 || true
    rm -f "$RELAY_EMULATOR_HOME/metro.pid"
  fi
  if [[ "$stop_after" == "1" ]]; then
    "$here/stop.sh" >> "$RUN_DIR/run.log" 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

on_error() {
  local status=$?
  trap - ERR
  if [[ -n "$CURRENT_STEP" ]]; then
    capture_snapshot "$RUN_DIR" "${CURRENT_STEP}-failed" || true
    printf 'step %s failed (exit %s)\n' "$CURRENT_STEP" "$status" >> "$RUN_DIR/run.log"
    printf '[upgrade] step %s failed; artifacts in %s\n' "$CURRENT_STEP" "$RUN_DIR" >&3
  fi
  exit "$status"
}
trap on_error ERR

run_step() {
  CURRENT_STEP="$1"
  shift
  log "step $CURRENT_STEP"
  printf '=== %s ===\n' "$CURRENT_STEP" >> "$RUN_DIR/run.log"
  "$@" >> "$RUN_DIR/run.log" 2>&1
  log "step $CURRENT_STEP ok"
  CURRENT_STEP=""
}

device_sql() {
  local db="$1" sql="$2"
  adbd shell "test -f '$APP_DB_DIR/$db'" >/dev/null 2>&1 || return 0
  # Run as the app UID so a query can never leave a root-owned database or journal behind.
  if adbd shell "run-as $RELAY_APP_PACKAGE true" >/dev/null 2>&1; then
    adbd shell "run-as $RELAY_APP_PACKAGE sqlite3 '$APP_DB_DIR/$db'" <<<"$sql" 2>/dev/null | tr -d '\r'
  else
    adbd shell "sqlite3 '$APP_DB_DIR/$db'" <<<"$sql" 2>/dev/null | tr -d '\r'
  fi
}

snapshot_dbs() {
  local dest="$1"
  mkdir -p "$dest"
  local snap="/data/data/$RELAY_APP_PACKAGE/cache/relay-upgrade-smoke-snap.db"
  local dbs=() db base
  mapfile -t dbs < <(adbd shell "ls '$APP_DB_DIR'/*.db 2>/dev/null" | tr -d '\r')
  for db in "${dbs[@]}"; do
    [[ -n "$db" ]] || continue
    base="$(basename "$db")"
    if adbd shell "run-as $RELAY_APP_PACKAGE true" >/dev/null 2>&1; then
      adbd shell "run-as $RELAY_APP_PACKAGE sh -c 'mkdir -p cache; rm -f cache/relay-upgrade-smoke-snap.db; sqlite3 \"$APP_DB_DIR/$base\" \".backup $snap\"'" >/dev/null 2>&1 || true
    else
      adbd shell "rm -f '$snap'; sqlite3 '$APP_DB_DIR/$base' \".backup '$snap'\"" >/dev/null 2>&1 || true
    fi
    if adbd shell "test -s '$snap'" >/dev/null 2>&1; then
      adbd exec-out cat "$snap" > "$dest/$base" < /dev/null
    fi
    adbd shell "rm -f '$snap'" >/dev/null 2>&1 || true
  done
}

save_raw_dbs() {
  local dest="$1"
  mkdir -p "$dest"
  local files=() file
  mapfile -t files < <(adbd shell "ls -1 '$APP_DB_DIR' 2>/dev/null" | tr -d '\r')
  for file in "${files[@]}"; do
    [[ -n "$file" ]] || continue
    adbd exec-out cat "$APP_DB_DIR/$file" > "$dest/$file" < /dev/null 2>/dev/null || true
  done
}

start_metro() {
  [[ "$use_metro" == "1" ]] || return 0
  local port="$RELAY_METRO_PORT"
  if curl -fsS "http://127.0.0.1:$port/status" 2>/dev/null | grep -q "packager-status:running"; then
    return 0
  fi
  if ss -ltn "sport = :$port" 2>/dev/null | grep -q LISTEN; then
    emulator_die "port $port is already in use by another process"
  fi
  log "starting Metro on 127.0.0.1:$port"
  (
    cd "$RELAY_REPO_ROOT/apps/mobile"
    env -u EXPO_PUBLIC_RELAY_DEMO -u EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS \
      RELAY_BUILD_VARIANT=development RCT_METRO_PORT="$port" EXPO_NO_TELEMETRY=1 \
      EXPO_PUBLIC_SUPABASE_URL="${EXPO_PUBLIC_SUPABASE_URL:-http://127.0.0.1:55321}" \
      EXPO_PUBLIC_SUPABASE_ANON_KEY="${EXPO_PUBLIC_SUPABASE_ANON_KEY:-synthetic-emulator-anon-key}" \
      EXPO_PUBLIC_API_URL="${EXPO_PUBLIC_API_URL:-http://127.0.0.1:3001}" \
      setsid nohup node node_modules/expo/bin/cli start --dev-client --port "$port" --host lan \
      > "$RELAY_EMULATOR_LOG_DIR/metro.log" 2>&1 < /dev/null 3>&- &
    echo $! > "$RELAY_EMULATOR_HOME/metro.pid"
  )
  METRO_STARTED=1
  local elapsed=0
  while (( elapsed < 90 )); do
    if curl -fsS "http://127.0.0.1:$port/status" 2>/dev/null | grep -q "packager-status:running"; then
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  emulator_die "Metro did not become ready within 90s"
}

post_capture() {
  local fixture_id="$1" title="$2" text="$3"
  shift 3
  local before after tries
  before="$(device_sql relay-capture.db "SELECT COUNT(*) FROM capture_queue;" | tr -d '\n')"
  before="${before:-0}"
  bash "$here/device.sh" notify --id "$fixture_id" --title "$title" --text "$text" "$@" >/dev/null
  tries=0
  while (( tries < 75 )); do
    after="$(device_sql relay-capture.db "SELECT COUNT(*) FROM capture_queue;" | tr -d '\n')"
    after="${after:-0}"
    if (( after > before )); then
      return 0
    fi
    sleep 0.2
    tries=$((tries + 1))
  done
  emulator_die "fixture notification '$title' was not captured"
}

seed_old_install() {
  adbd uninstall "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true
  adbd install "$old_apk" >/dev/null
  adbd shell "pm grant $RELAY_APP_PACKAGE android.permission.POST_NOTIFICATIONS" >/dev/null 2>&1 || true
  bash "$here/device.sh" clear-notifications >/dev/null 2>&1 || true
  bash "$here/device.sh" seed-capture "$RELAY_FIXTURE_PACKAGE" >/dev/null
  bash "$here/device.sh" listener grant >/dev/null
  adbd logcat -c
  local i
  for (( i=1; i<=messages; i++ )); do
    local title="Upgrade seed $i" text="Synthetic upgrade message $i"
    local extra=()
    if (( i == 2 )); then
      extra=(--big-text "Expanded body for upgrade seed 2")
    elif (( i == 3 )); then
      extra=(--lines "$(printf 'First line of upgrade seed 3\nSecond line of upgrade seed 3')")
    fi
    post_capture "$((9000 + i))" "$title" "$text" "${extra[@]}"
  done
  adbd shell "am force-stop '$RELAY_APP_PACKAGE'" >/dev/null 2>&1 || true
  local total
  total="$(device_sql relay-capture.db "SELECT COUNT(*) FROM capture_queue;" | tr -d '\n')"
  printf 'seeded queue captures: %s\n' "${total:-0}" >> "$RUN_DIR/run.log"
  [[ "${total:-0}" -ge "$messages" ]] || emulator_die "seeded queue has ${total:-0} rows, wanted $messages"
  snapshot_dbs "$RUN_DIR/before/dbs"
  save_raw_dbs "$RUN_DIR/before/raw"
  capture_snapshot "$RUN_DIR" "before-upgrade"
}

upgrade_and_launch() {
  adbd install -r "$new_apk" >/dev/null
  adbd logcat -c
  if [[ "$use_metro" == "1" ]]; then
    adbd reverse "tcp:$RELAY_METRO_PORT" "tcp:$RELAY_METRO_PORT" >/dev/null
    adbd shell am start -W -a android.intent.action.VIEW \
      -d "exp+relay://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${RELAY_METRO_PORT}" \
      "$RELAY_APP_PACKAGE" >/dev/null
    if ! wait_for_app_ready 120; then
      filtered_logcat > "$RUN_DIR/logs/launch-failure.log"
      capture_snapshot "$RUN_DIR" "launch-failure"
      emulator_die "new build did not reach its first screen"
    fi
  else
    adbd shell am start -W -n "$RELAY_APP_PACKAGE/.MainActivity" >/dev/null
  fi
  sleep "$settle_seconds"
  capture_snapshot "$RUN_DIR" "after-upgrade"
  adbd shell "am force-stop '$RELAY_APP_PACKAGE'" >/dev/null 2>&1 || true
  snapshot_dbs "$RUN_DIR/after/dbs"
  save_raw_dbs "$RUN_DIR/after/raw"

  python3 - "$RUN_DIR/before/dbs/relay-capture.db" "$RUN_DIR/after/dbs/relay-capture.db" >> "$RUN_DIR/run.log" <<'PY'
import sqlite3, sys
for label, path in (("before", sys.argv[1]), ("after", sys.argv[2])):
    connection = sqlite3.connect(path)
    tables = [row[0] for row in connection.execute(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    counts = []
    for table in tables:
        if table == "android_metadata":
            continue
        count = connection.execute('SELECT COUNT(*) FROM "' + table + '"').fetchone()[0]
        counts.append(f"{table}={count}")
    print(f"relay-capture.db {label} tables: {', '.join(counts)}")
PY
}

log "old-apk=$old_apk new-apk=$new_apk messages=$messages out=$RUN_DIR"
run_step "00-start" bash "$here/start.sh"
run_step "01-start-metro" start_metro
run_step "02-seed-old-install" seed_old_install
run_step "03-upgrade-and-launch" upgrade_and_launch

printf 'pass\n' > "$RUN_DIR/RESULT"
log "upgrade smoke passed: $RUN_DIR"
