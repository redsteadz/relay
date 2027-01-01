#!/usr/bin/env bash
# Installs the previous local-only APK over the current install and checks the saved messages open.
#
# Usage: scripts/emulator/downgrade-check.sh --previous-apk OLD.apk --out DIR [--seed-from DIR] [--stop]
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

previous_apk=""
out_dir=""
seed_from=""
stop_after=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --previous-apk) previous_apk="$2"; shift 2 ;;
    --out) out_dir="$2"; shift 2 ;;
    --seed-from) seed_from="$2"; shift 2 ;;
    --stop) stop_after=1; shift ;;
    -h|--help)
      echo "Usage: scripts/emulator/downgrade-check.sh --previous-apk OLD.apk --out DIR [--seed-from DIR] [--stop]"
      exit 0
      ;;
    *) emulator_die "unknown option: $1" ;;
  esac
done

[[ -n "$previous_apk" && -f "$previous_apk" ]] || emulator_die "previous APK not found: $previous_apk"
if [[ -z "$out_dir" ]]; then
  out_dir="$RELAY_EMULATOR_RUNS_DIR/$(date -u +%Y%m%dT%H%M%SZ)-downgrade"
fi
mkdir -p "$out_dir"

finish() {
  local status=$?
  if [[ "$stop_after" == "1" ]]; then
    "$here/stop.sh" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap finish EXIT

if ! adbd get-state >/dev/null 2>&1; then
  "$here/start.sh" >/dev/null
fi
ensure_adb_root || emulator_die "could not get root adb"

if [[ -n "$seed_from" && -f "$seed_from/seed-state.json" ]]; then
  cp "$seed_from/seed-state.json" "$out_dir/seed-state.json"
fi

echo "[downgrade] installing previous build over the current install: $previous_apk"
install_status=0
adbd install -r "$previous_apk" > "$out_dir/install.log" 2>&1 || install_status=$?
if [[ "$install_status" != "0" ]]; then
  if grep -q "INSTALL_FAILED_VERSION_DOWNGRADE" "$out_dir/install.log"; then
    echo "[downgrade] plain install -r was refused as a version downgrade; retrying with -r -d" | tee -a "$out_dir/install.log"
    adbd install -r -d "$previous_apk" >> "$out_dir/install.log" 2>&1
  else
    cat "$out_dir/install.log" >&2
    exit 1
  fi
fi
adbd shell dumpsys package "$RELAY_APP_PACKAGE" 2>/dev/null |
  grep -E "versionName|versionCode|lastUpdateTime" | head -5 >> "$out_dir/install.log" || true

echo "[downgrade] checking the previous build opens with saved messages"
status=0
python3 "$here/inbox-check.py" --out "$out_dir" --device-sh "$here/device.sh" --bundled \
  --groups downgrade-check || status=$?
exit "$status"
