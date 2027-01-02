#!/usr/bin/env bash
# Runs the synthetic inbox title, grouping, search and clamp cases on the emulator.
#
# Starts the emulator and Metro when they are not already running, installs the given development
# APK and the notification fixture, then drives scripts/emulator/inbox-check.py. Evidence
# (checks.log, RESULT, UI trees, screenshots, filtered and full logs on failures) goes to --out.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/emulator/inbox-check.sh --apk PATH [options]

  --apk PATH        Development Relay APK built from the checkout Metro serves, or a bundled APK
  --out DIR         Evidence directory (default: $RELAY_EMULATOR_RUNS_DIR/<timestamp>-inbox)
  --groups LIST     Comma-separated groups: titles,longtext,repeats,mixedtags,midnight,page,unknown,
                    message-screen,settings-dark,settings-capture,settings-onboarding,delete-all,
                    tab-probe,today-probe,downgrade-check,
                    update-seed,phone-update,saving-notice,filing-rules,category-seed,
                    category-update,category-screen
  --bundled         APK has its JS bundled and is not debuggable; skip Metro and launch directly
  --stop            Stop the emulator and Metro when finished
  -h, --help
EOF
}

apk=""
out_dir=""
groups="titles,longtext,repeats,mixedtags,midnight,page,unknown"
bundled=0
stop_after=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apk) apk="$2"; shift 2 ;;
    --out) out_dir="$2"; shift 2 ;;
    --groups) groups="$2"; shift 2 ;;
    --bundled) bundled=1; shift ;;
    --stop) stop_after=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) emulator_die "unknown option: $1" ;;
  esac
done

[[ -n "$apk" && -f "$apk" ]] || { usage >&2; exit 2; }
if [[ -z "$out_dir" ]]; then
  out_dir="$RELAY_EMULATOR_RUNS_DIR/$(date -u +%Y%m%dT%H%M%SZ)-inbox"
fi
mkdir -p "$out_dir"
METRO_STARTED=0

cleanup() {
  local status=$?
  trap - EXIT
  if [[ "$METRO_STARTED" == "1" && -f "$RELAY_EMULATOR_HOME/metro.pid" ]]; then
    kill -- "-$(cat "$RELAY_EMULATOR_HOME/metro.pid" 2>/dev/null || echo 0)" >/dev/null 2>&1 ||
      true
    rm -f "$RELAY_EMULATOR_HOME/metro.pid"
  fi
  if [[ "$stop_after" == "1" ]]; then
    "$here/stop.sh" >/dev/null 2>&1 || true
  fi
  if [[ ! -f "$out_dir/RESULT" ]]; then
    echo "RESULT fail (inbox-check did not finish)" > "$out_dir/RESULT"
  fi
  exit "$status"
}
trap cleanup EXIT

if ! adbd get-state >/dev/null 2>&1; then
  "$here/start.sh" >/dev/null
fi
ensure_adb_root || emulator_die "could not get root adb"

ensure_metro() {
  local port="$RELAY_METRO_PORT"
  if curl -fsS "http://127.0.0.1:$port/status" 2>/dev/null | grep -q "packager-status:running"; then
    return 0
  fi
  if ss -ltn "sport = :$port" 2>/dev/null | grep -q LISTEN; then
    emulator_die "port $port is already in use by another process"
  fi
  echo "[inbox] starting Metro on 127.0.0.1:$port" >&2
  (
    cd "$RELAY_REPO_ROOT/apps/mobile"
    env -u EXPO_PUBLIC_RELAY_DEMO -u EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS \
      RELAY_BUILD_VARIANT=development RCT_METRO_PORT="$port" EXPO_NO_TELEMETRY=1 \
      EXPO_PUBLIC_SUPABASE_URL="${EXPO_PUBLIC_SUPABASE_URL:-http://127.0.0.1:55321}" \
      EXPO_PUBLIC_SUPABASE_ANON_KEY="${EXPO_PUBLIC_SUPABASE_ANON_KEY:-synthetic-emulator-anon-key}" \
      EXPO_PUBLIC_API_URL="${EXPO_PUBLIC_API_URL:-http://127.0.0.1:3001}" \
      setsid nohup node node_modules/expo/bin/cli start --dev-client --port "$port" --host lan \
      > "$RELAY_EMULATOR_LOG_DIR/metro.log" 2>&1 < /dev/null &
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

if [[ "$bundled" != "1" ]]; then
  ensure_metro
fi
ensure_fixture_installed
adbd install -r "$(fixture_apk_path)" >/dev/null
echo "[inbox] installing $apk" >&2
adbd uninstall "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true
adbd install "$apk" >/dev/null
adbd shell "pm grant $RELAY_APP_PACKAGE android.permission.POST_NOTIFICATIONS" >/dev/null 2>&1 || true

status=0
python_args=(--out "$out_dir" --device-sh "$here/device.sh" --groups "$groups")
if [[ "$bundled" == "1" ]]; then
  python_args+=(--bundled)
fi
python3 "$here/inbox-check.py" "${python_args[@]}" || status=$?
exit "$status"
