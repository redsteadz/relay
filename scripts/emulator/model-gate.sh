#!/usr/bin/env bash
# Device model-rule gate on the Android emulator.
#
#   fresh install of the test APK
#   -> fake model endpoint at 127.0.0.1:18080 (redirect sink at 18081 via adb reverse)
#   -> model-fake group: older-message agreement, unsure first rule then matching second rule,
#      failing first rule, redirect refusal, retry, Activity, disclosure history, error display
#   -> model-real group: one real Jev request through OpenRouter with OPENROUTER_API_KEY
#   -> install the previous APK over the data and check model-run messages/rules survived
#
# Usage: scripts/emulator/model-gate.sh --apk NEW.apk --out NEW_DIR [--no-downgrade]
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

apk=""
out=""
old_apk="${OLD_APK:-$RELAY_EMULATOR_APK_DIR/relay-08f1c22-local-only-debug-signed.apk}"
run_downgrade=1
stop_after=0
groups="model-fake,model-real"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apk) apk="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --old-apk) old_apk="$2"; shift 2 ;;
    --groups) groups="$2"; shift 2 ;;
    --no-downgrade) run_downgrade=0; shift ;;
    --stop) stop_after=1; shift ;;
    -h|--help)
      echo "Usage: scripts/emulator/model-gate.sh --apk NEW.apk --out NEW_DIR [--old-apk OLD.apk] [--groups LIST] [--no-downgrade] [--stop]"
      exit 0
      ;;
    *) emulator_die "unknown option: $1" ;;
  esac
done

[[ -n "$apk" && -f "$apk" ]] || emulator_die "--apk NEW.apk is required"
[[ -n "$out" && ! -e "$out" ]] || emulator_die "--out must be a new directory path (existing evidence is never reused)"
mkdir -p "$out/model" "$out/rollback"
out="$(cd "$out" && pwd)"
SUMMARY="$out/GATE-SUMMARY"

server_pids=()
cleanup() {
  local status=$?
  trap - EXIT
  for pid in "${server_pids[@]:-}"; do
    [[ -n "$pid" ]] && kill "$pid" >/dev/null 2>&1 || true
  done
  if [[ "$stop_after" == "1" ]]; then
    "$here/stop.sh" >/dev/null 2>&1 || true
  fi
  if [[ ! -f "$out/model/RESULT" ]]; then
    echo "RESULT fail (model gate did not finish)" > "$out/model/RESULT"
  fi
  exit "$status"
}
trap cleanup EXIT

{
  echo "started=$(date -Is)"
  echo "apk=$apk"
  echo "apk_sha256=$(sha256sum "$apk" | cut -d' ' -f1)"
  echo "old_apk=$old_apk"
  echo "old_apk_sha256=$(sha256sum "$old_apk" | cut -d' ' -f1)"
  echo "groups=$groups"
} > "$SUMMARY"

# Two loopback listeners: the model endpoint the app calls, and a sink a redirect must never reach.
python3 "$here/fake-jev-server.py" --host 127.0.0.1 --port 18080 \
  --log "$out/model/fake-model-requests.jsonl" \
  --control "$out/model/fake-model-control.json" > "$out/model/fake-server.out" 2>&1 &
server_pids+=("$!")
python3 "$here/fake-jev-server.py" --host 127.0.0.1 --port 18081 \
  --log "$out/redirect-sink-requests.jsonl" \
  --control "$out/redirect-sink-control.json" > "$out/redirect-server.out" 2>&1 &
server_pids+=("$!")
sleep 0.8
for port in 18080 18081; do
  if ! curl -fsS "http://127.0.0.1:$port/" >/dev/null 2>&1; then
    echo "fake model server on $port did not start" >> "$SUMMARY"
    exit 1
  fi
done
echo "fake_servers=127.0.0.1:18080,127.0.0.1:18081" >> "$SUMMARY"

if ! adbd get-state >/dev/null 2>&1; then
  "$here/start.sh" > "$out/start.log" 2>&1
fi
ensure_adb_root || emulator_die "could not get root adb"
ensure_fixture_installed
adbd reverse tcp:18080 tcp:18080 >/dev/null
adbd reverse tcp:18081 tcp:18081 >/dev/null

echo "[gate] installing $apk fresh" | tee -a "$SUMMARY"
adbd uninstall "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true
adbd install "$apk" > "$out/model/install.log" 2>&1
adbd shell "pm grant $RELAY_APP_PACKAGE android.permission.POST_NOTIFICATIONS" >/dev/null 2>&1 || true

export RELAY_FAKE_MODEL_CONTROL="$out/model/fake-model-control.json"
export RELAY_FAKE_MODEL_LOG="$out/model/fake-model-requests.jsonl"
export RELAY_FAKE_MODEL_SINK_LOG="$out/redirect-sink-requests.jsonl"

model_status=0
python3 "$here/model-check.py" --out "$out/model" --device-sh "$here/device.sh" \
  --bundled --groups "$groups" > "$out/model.log" 2>&1 || model_status=$?
echo "model_status=$model_status" >> "$SUMMARY"
echo "model_result=$(head -1 "$out/model/RESULT" 2>/dev/null)" >> "$SUMMARY"

downgrade_status="not-run"
if [[ "$run_downgrade" == "1" ]]; then
  if [[ ! -f "$out/model/model-ledger.json" ]]; then
    echo "downgrade_status=not-run reason=missing-model-ledger" >> "$SUMMARY"
    downgrade_status=1
  else
    if [[ "$model_status" != "0" ]]; then
      echo "downgrade_note=model-group-had-failures rollback-still-run" >> "$SUMMARY"
    fi
    echo "[gate] installing previous APK over model run data" | tee -a "$SUMMARY"
    cp "$out/model/model-ledger.json" "$out/rollback/model-ledger.json"
    install_status=0
    adbd install -r "$old_apk" > "$out/rollback/install.log" 2>&1 || install_status=$?
    if [[ "$install_status" != "0" ]]; then
      if grep -q "INSTALL_FAILED_VERSION_DOWNGRADE" "$out/rollback/install.log"; then
        adbd install -r -d "$old_apk" >> "$out/rollback/install.log" 2>&1 || install_status=$?
      fi
    fi
    if [[ "$install_status" != "0" ]]; then
      echo "downgrade_install=failed" >> "$SUMMARY"
      echo "downgrade_status=1" >> "$SUMMARY"
      downgrade_status=1
    else
      downgrade_status=0
      python3 "$here/model-check.py" --out "$out/rollback" --device-sh "$here/device.sh" \
        --bundled --groups model-rollback > "$out/rollback.log" 2>&1 || downgrade_status=$?
      echo "downgrade_status=$downgrade_status" >> "$SUMMARY"
      echo "downgrade_result=$(head -1 "$out/rollback/RESULT" 2>/dev/null)" >> "$SUMMARY"
    fi
  fi
else
  downgrade_status="skipped"
  echo "downgrade_status=skipped reason=no-downgrade-flag" >> "$SUMMARY"
fi

if [[ "$model_status" == "0" && ( ( "$run_downgrade" == "0" && "$downgrade_status" == "skipped" ) || ( "$run_downgrade" == "1" && "$downgrade_status" == "0" ) ) ]]; then
  echo "gate_status=pass" >> "$SUMMARY"
  echo "finished=$(date -Is)" >> "$SUMMARY"
  exit 0
fi
echo "gate_status=fail" >> "$SUMMARY"
echo "finished=$(date -Is)" >> "$SUMMARY"
exit 1
