#!/usr/bin/env bash
# Checks a local-only update over the previous local-only build with saved data:
# seeds messages and saved app choices on the old APK, installs the new APK in place with
# `adb install -r`, then checks the schema upgrade, Today counts, saving notice and filing.
#
# Usage: scripts/emulator/update-check.sh --old-apk OLD.apk --new-apk NEW.apk [--out DIR] [--stop]
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

old_apk=""
new_apk=""
out_dir=""
stop_after=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --old-apk) old_apk="$2"; shift 2 ;;
    --new-apk) new_apk="$2"; shift 2 ;;
    --out) out_dir="$2"; shift 2 ;;
    --stop) stop_after=1; shift ;;
    -h|--help)
      echo "Usage: scripts/emulator/update-check.sh --old-apk OLD.apk --new-apk NEW.apk [--out DIR] [--stop]"
      exit 0
      ;;
    *) emulator_die "unknown option: $1" ;;
  esac
done

[[ -n "$old_apk" && -f "$old_apk" ]] || emulator_die "old APK not found: $old_apk"
[[ -n "$new_apk" && -f "$new_apk" ]] || emulator_die "new APK not found: $new_apk"
if [[ -z "$out_dir" ]]; then
  out_dir="$RELAY_EMULATOR_RUNS_DIR/$(date -u +%Y%m%dT%H%M%SZ)-update"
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

echo "[update] seeding old build $old_apk"
seed_status=0
"$here/inbox-check.sh" --apk "$old_apk" --bundled --groups update-seed --out "$out_dir" || seed_status=$?
if [[ "$seed_status" != "0" || ! -f "$out_dir/seed-state.json" ]]; then
  echo "[update] seed failed; see $out_dir/RESULT" >&2
  exit 1
fi
cp "$out_dir/RESULT" "$out_dir/RESULT-seed" 2>/dev/null || true
cp "$out_dir/checks.log" "$out_dir/checks-seed.log" 2>/dev/null || true

echo "[update] installing new build over the old install: $new_apk"
adbd install -r "$new_apk" >/dev/null

echo "[update] checking the updated install"
check_status=0
python3 "$here/inbox-check.py" --out "$out_dir" --device-sh "$here/device.sh" --bundled \
  --groups phone-update,saving-notice,filing-rules || check_status=$?
exit "$check_status"
