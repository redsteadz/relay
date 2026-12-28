#!/usr/bin/env bash
# Upgrade checks for the local-first archive migration (step 1).
#
# Seeds an old install (01d5139 build) with real captured notifications and legacy rows, upgrades
# to a newer APK with `adb install -r`, and checks that every message survives, including when the
# process is killed during migration or the database volume runs out of space.
#
# Usage:
#   scripts/emulator/upgrade-check.sh --old-apk OLD.apk --new-apk NEW.apk [--scenario all]
#       [--out DIR] [--stop] [--no-metro] [--settle-seconds 25]
#
# Scenarios:
#   normal   seed edge cases, upgrade, verify archive, relaunch and verify idempotence
#   killed   seed many captures, kill the upgrading process during a database write, verify old
#            rows stay intact, relaunch and verify every capture arrives once
#   full     expose app databases on a small tmpfs, upgrade with ENOSPC, verify old rows intact,
#            restore the failed state, free space, relaunch and verify every capture arrives once
#
# The verifier needs no slice-1 class names: it compares the before and after SQLite schemas and
# looks for every seeded capture id in tables that did not exist before the upgrade. Run it on a
# checkout of the slice under test because the development APK loads JavaScript from Metro here.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/emulator/upgrade-check.sh --old-apk PATH --new-apk PATH [options]

  --old-apk PATH       Relay APK built from the old install (01d5139 baseline)
  --new-apk PATH       Relay APK built from the slice under test
  --scenario NAME      normal, killed, full, or all (default: all)
  --out DIR            Evidence directory (default: $RELAY_EMULATOR_HOME/runs/<timestamp>-upgrade)
  --no-metro           Do not start Metro or use the development-client deep link
  --settle-seconds N   Wait after the app reaches its first screen before snapshotting (default 25)
  --seed-count N       Captures to seed for the killed scenario (default 30)
  --kill-attempts N    Kill attempts before giving up on catching a mid-write point (default 3)
  --full-margin-kb N   Free bytes left in the full-volume tmpfs (default 64 KiB)
  --stop               Stop the emulator and Metro when finished
  -h, --help
EOF
}

old_apk=""
new_apk=""
scenario="all"
out_dir=""
use_metro=1
settle_seconds=25
seed_count=30
kill_attempts=3
full_margin_kb=64
stop_after=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --old-apk) old_apk="$2"; shift 2 ;;
    --new-apk) new_apk="$2"; shift 2 ;;
    --scenario) scenario="$2"; shift 2 ;;
    --out) out_dir="$2"; shift 2 ;;
    --no-metro) use_metro=0; shift ;;
    --settle-seconds) settle_seconds="$2"; shift 2 ;;
    --seed-count) seed_count="$2"; shift 2 ;;
    --kill-attempts) kill_attempts="$2"; shift 2 ;;
    --full-margin-kb) full_margin_kb="$2"; shift 2 ;;
    --stop) stop_after=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) emulator_die "unknown option: $1" ;;
  esac
done

[[ -n "$old_apk" && -n "$new_apk" ]] || { usage >&2; exit 2; }
[[ -f "$old_apk" ]] || emulator_die "old APK not found: $old_apk"
[[ -f "$new_apk" ]] || emulator_die "new APK not found: $new_apk"
case "$scenario" in normal|killed|full|all) ;; *) emulator_die "unknown scenario: $scenario" ;; esac

if [[ -z "$out_dir" ]]; then
  out_dir="$RELAY_EMULATOR_RUNS_DIR/$(date -u +%Y%m%dT%H%M%SZ)-upgrade"
fi
mkdir -p "$out_dir"
RUN_DIR="$out_dir"
exec 3>&2
log() { printf '[upgrade] %s\n' "$*" >&3; }
report() { printf '%s\n' "$*" >> "$RUN_DIR/run.log"; printf '[upgrade] %s\n' "$*" >&3; }

DEFAULT_TENANT="$RELAY_SYNTHETIC_TENANT"
SECOND_TENANT="11111111-2222-4333-8444-555555555555"
APP_DB_DIR="/data/data/$RELAY_APP_PACKAGE/databases"
# expo-sqlite stores its databases under files/SQLite on Android, not the native databases dir.
APP_LOCAL_DB_DIR="/data/data/$RELAY_APP_PACKAGE/files/SQLite"
APP_PREFS_DIR="/data/data/$RELAY_APP_PACKAGE/shared_prefs"
APP_UID_GID=""
APP_DB_CTX=""
METRO_STARTED=0
TMPFS_MOUNTED=0

cleanup() {
  local status=$?
  trap - EXIT
  if [[ "$TMPFS_MOUNTED" == "1" ]]; then
    adbd shell "umount '$APP_DB_DIR' 2>/dev/null || true; umount '$APP_LOCAL_DB_DIR' 2>/dev/null || true" >/dev/null 2>&1 || true
    TMPFS_MOUNTED=0
  fi
  if [[ "$METRO_STARTED" == "1" ]]; then
    if [[ -f "$RELAY_EMULATOR_HOME/metro.pid" ]]; then
      kill "$(cat "$RELAY_EMULATOR_HOME/metro.pid" 2>/dev/null || echo 0)" >/dev/null 2>&1 || true
    fi
  fi
  if [[ "$stop_after" == "1" ]]; then
    "$here/stop.sh" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

ensure_emulator() {
  if ! adbd get-state >/dev/null 2>&1; then
    "$here/start.sh" >/dev/null
  fi
  ensure_adb_root || emulator_die "could not get root adb"
}

ensure_metro() {
  [[ "$use_metro" == "1" ]] || return 0
  local port="$RELAY_METRO_PORT"
  if curl -fsS "http://127.0.0.1:$port/status" 2>/dev/null | grep -q "packager-status:running"; then
    return 0
  fi
  if ss -ltn "sport = :$port" 2>/dev/null | grep -q LISTEN; then
    emulator_die "port $port is already in use by another process"
  fi
  report "starting Metro on 127.0.0.1:$port"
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

app_uid_gid() {
  adbd shell "stat -c '%u:%g' '/data/data/$RELAY_APP_PACKAGE'" | tr -d '\r\n'
}

fix_app_files_dir() {
  local dir="$1" uid_gid="$2"
  local ctx="${APP_DB_CTX:-}"
  if [[ -z "$ctx" ]]; then
    ctx="$(adbd shell "stat -c '%C' '/data/data/$RELAY_APP_PACKAGE' 2>/dev/null" | tr -d '\r\n')"
  fi
  adbd shell "chown $uid_gid '$dir'; chmod 771 '$dir'; chown $uid_gid '$dir'/* 2>/dev/null || true; chmod 660 '$dir'/* 2>/dev/null || true"
  if [[ -n "$ctx" && "$ctx" != *"?"* && "$ctx" != *"not found"* ]]; then
    adbd shell "chcon '$ctx' '$dir' '$dir'/* 2>/dev/null || true"
  else
    adbd shell "restorecon -R '/data/data/$RELAY_APP_PACKAGE' >/dev/null 2>&1 || true"
  fi
}

fix_app_database_files() {
  fix_app_files_dir "$APP_DB_DIR" "$1"
}

snapshot_dbs() {
  local dest="$1"
  mkdir -p "$dest"
  : > "$dest/.dbs"
  # Copy the database and any journal/WAL to a scratch directory before backing it up. Opening the
  # live database with sqlite3 would roll back a hot journal in the app's place, so the app would
  # never see the interrupted state the kill test is meant to exercise.
  local work="/data/local/tmp/relay-upgrade-snap"
  local dbs=() db base
  mapfile -t dbs < <(adbd shell "ls '$APP_DB_DIR'/*.db '$APP_LOCAL_DB_DIR'/*.db 2>/dev/null" | tr -d '\r')
  for db in "${dbs[@]}"; do
    [[ -n "$db" ]] || continue
    base="$(basename "$db")"
    adbd shell "rm -rf '$work'; mkdir -p '$work'; cp -p '$db' '$work/$base'; for suffix in -journal -wal; do [ -f '$db'\$suffix ] && cp -p '$db'\$suffix '$work/$base'\$suffix; done; sqlite3 '$work/$base' \".backup '$work/$base.snap'\"" >/dev/null 2>&1 || true
    if adbd shell "test -s '$work/$base.snap'" >/dev/null 2>&1; then
      adbd exec-out cat "$work/$base.snap" > "$dest/$base" < /dev/null
      echo "$base" >> "$dest/.dbs"
    fi
    adbd shell "rm -rf '$work'" >/dev/null 2>&1 || true
  done
}

save_raw_dbs() {
  local dest="$1"
  mkdir -p "$dest/databases" "$dest/files-sqlite"
  local pair sub dir files=() file
  for pair in "databases|$APP_DB_DIR" "files-sqlite|$APP_LOCAL_DB_DIR"; do
    sub="${pair%%|*}"
    dir="${pair#*|}"
    mapfile -t files < <(adbd shell "ls -1 '$dir' 2>/dev/null" | tr -d '\r')
    for file in "${files[@]}"; do
      [[ -n "$file" && "$file" != *-shm ]] || continue
      adbd exec-out cat "$dir/$file" > "$dest/$sub/$file" < /dev/null 2>/dev/null || true
    done
  done
  if adbd shell "test -f '$APP_PREFS_DIR/relay-notification-capture.xml'" >/dev/null 2>&1; then
    adbd exec-out cat "$APP_PREFS_DIR/relay-notification-capture.xml" > "$dest/relay-notification-capture.xml" < /dev/null
  fi
}

restore_raw_dbs() {
  local src="$1" uid_gid="$2"
  adbd shell "am force-stop '$RELAY_APP_PACKAGE' >/dev/null 2>&1 || true; mkdir -p '$APP_DB_DIR' '$APP_LOCAL_DB_DIR'; find '$APP_DB_DIR' -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true; find '$APP_LOCAL_DB_DIR' -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true"
  local pair sub dir file base
  for pair in "databases|$APP_DB_DIR" "files-sqlite|$APP_LOCAL_DB_DIR"; do
    sub="${pair%%|*}"
    dir="${pair#*|}"
    while IFS= read -r file; do
      [[ -n "$file" ]] || continue
      base="$(basename "$file")"
      adbd shell "cat > '$dir/$base'" < "$file"
    done < <(find "$src/$sub" -maxdepth 1 -type f 2>/dev/null | sort)
    fix_app_files_dir "$dir" "$uid_gid"
  done
  if [[ -f "$src/relay-notification-capture.xml" ]]; then
    adbd shell "mkdir -p '$APP_PREFS_DIR'; cat > '$APP_PREFS_DIR/relay-notification-capture.xml'" < "$src/relay-notification-capture.xml"
    adbd shell "chown $uid_gid '$APP_PREFS_DIR/relay-notification-capture.xml'; chmod 660 '$APP_PREFS_DIR/relay-notification-capture.xml'; restorecon '$APP_PREFS_DIR/relay-notification-capture.xml' >/dev/null 2>&1 || true"
  fi
}

clear_remote() {
  adbd shell "rm -rf /data/local/tmp/relay-upgrade-* /data/local/tmp/relay-kill-watch.sh" >/dev/null 2>&1 || true
}

wait_for_capture_count() {
  local tenant="$1" expected="$2"
  local tries=0
  while (( tries < 100 )); do
    local count
    count="$(device_sql relay-capture.db "SELECT COUNT(*) FROM capture_queue WHERE tenant_id='$tenant';" | tr -d '\n')"
    if [[ "${count:-0}" -ge "$expected" ]]; then
      return 0
    fi
    sleep 0.2
    tries=$((tries + 1))
  done
  return 1
}

post_one_capture() {
  local tenant="$1" fixture_id="$2" kind="$3" title="$4" text="$5"
  shift 5
  local attempt before after id tries
  for attempt in 1 2 3; do
    before="$(device_sql relay-capture.db "SELECT COUNT(*) FROM capture_queue WHERE tenant_id='$tenant';" | tr -d '\n')"
    before="${before:-0}"
    bash "$here/device.sh" notify --id "$fixture_id" --title "$title" --text "$text" "$@" >/dev/null
    tries=0
    while (( tries < 50 )); do
      after="$(device_sql relay-capture.db "SELECT COUNT(*) FROM capture_queue WHERE tenant_id='$tenant';" | tr -d '\n')"
      after="${after:-0}"
      if (( after > before )); then
        id="$(device_sql relay-capture.db "SELECT envelope_id FROM capture_queue WHERE tenant_id='$tenant' ORDER BY rowid DESC LIMIT 1;" | tr -d '\r\n')"
        printf '%s\t%s\t%s\t%s\n' "$tenant" "$kind" "$id" "$title" >> "$SEED_TSV"
        return 0
      fi
      sleep 0.2
      tries=$((tries + 1))
    done
    report "no capture yet for '$title' under tenant $tenant (attempt $attempt); waiting for listener"
    bash "$here/device.sh" clear-notifications >/dev/null 2>&1 || true
    sleep 1
  done
  emulator_die "fixture notification '$title' was not captured under tenant $tenant"
}

seed_old_install() {
  local prep_dir="$1" count="$2" long_extra="$3"
  mkdir -p "$prep_dir"
  SEED_TSV="$prep_dir/captures.tsv"
  : > "$SEED_TSV"

  adbd uninstall "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true
  adbd install "$old_apk" >/dev/null
  APP_UID_GID="$(app_uid_gid)"
  APP_DB_CTX="$(adbd shell "stat -c '%C' '/data/data/$RELAY_APP_PACKAGE' 2>/dev/null" | tr -d '\r\n' || true)"
  adbd shell "pm grant $RELAY_APP_PACKAGE android.permission.POST_NOTIFICATIONS" >/dev/null 2>&1 || true
  bash "$here/device.sh" clear-notifications >/dev/null 2>&1 || true
  bash "$here/device.sh" listener grant >/dev/null
  sleep 1
  adbd logcat -c

  # Secondary legacy tenant: captured before the default tenant, then cleared so its notifications
  # are not swept under the default tenant on reconnect.
  RELAY_SYNTHETIC_TENANT="$SECOND_TENANT" bash "$here/device.sh" seed-capture "$RELAY_FIXTURE_PACKAGE" >/dev/null
  post_one_capture "$SECOND_TENANT" 7001 pending "Upgrade secondary one" "Secondary body one"
  post_one_capture "$SECOND_TENANT" 7002 pending "Upgrade secondary two" "Secondary body two"
  adbd shell am force-stop "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true
  bash "$here/device.sh" clear-notifications >/dev/null 2>&1 || true
  sleep 1

  bash "$here/device.sh" seed-capture "$RELAY_FIXTURE_PACKAGE" >/dev/null
  local i kinds=(pending failed aged queue_only content_only)
  for (( i=1; i<=count; i++ )); do
    local kind="pending"
    if (( i <= ${#kinds[@]} )); then
      kind="${kinds[$((i - 1))]}"
    fi
    local title="Upgrade message $i"
    local text="Synthetic upgrade body $i"
    if (( i > 5 && long_extra == 1 )); then
      text="Synthetic upgrade body $i $(printf 'x%.0s' $(seq 1 1400))"
    fi
    local extra=()
    if (( i == 6 )); then
      extra=(--big-text "Expanded body for upgrade message 6" --lines "$(printf 'Line one\nLine two')")
    fi
    post_one_capture "$DEFAULT_TENANT" "$((5000 + i))" "$kind" "$title" "$text" "${extra[@]}"
  done

  adbd shell am force-stop "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true

  local default_ids=() secondary_ids=()
  while IFS=$'\t' read -r tenant kind id title; do
    if [[ "$tenant" == "$DEFAULT_TENANT" ]]; then
      default_ids+=("$id")
    else
      secondary_ids+=("$id")
    fi
  done < "$SEED_TSV"
  [[ "${#default_ids[@]}" -ge 5 ]] || emulator_die "not enough default captures seeded"

  local failed_id="${default_ids[1]}" aged_id="${default_ids[2]}"
  local queue_only_id="${default_ids[3]}" content_only_id="${default_ids[4]}"
  local now_ms
  now_ms="$(adbd shell 'date +%s' | tr -d '\r\n')000"
  local old_ms=$(( now_ms - 40 * 24 * 60 * 60 * 1000 ))
  device_sql relay-capture.db "
    UPDATE capture_queue SET state='failed', attempts=8
      WHERE tenant_id='$DEFAULT_TENANT' AND envelope_id='$failed_id';
    UPDATE capture_queue SET captured_at=$old_ms, expires_at=$old_ms
      WHERE tenant_id='$DEFAULT_TENANT' AND envelope_id='$aged_id';
    UPDATE capture_content SET captured_at=$old_ms, expires_at=$old_ms
      WHERE tenant_id='$DEFAULT_TENANT' AND envelope_id='$aged_id';
    DELETE FROM capture_content
      WHERE tenant_id='$DEFAULT_TENANT' AND envelope_id='$queue_only_id';
    DELETE FROM capture_queue
      WHERE tenant_id='$DEFAULT_TENANT' AND envelope_id='$content_only_id';
  " >/dev/null

  # Quiet outcomes, including rows already past the old 30-day expiry and more than the old 1,000 cap.
  device_sql relay-capture.db "
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1005)
    INSERT INTO silence_outcome
      (tenant_id, envelope_id, application_id, filter_rule_id, decision, decided_at, expires_at)
    SELECT '$DEFAULT_TENANT', printf('legacy-outcome-%04d', i),
      '$RELAY_FIXTURE_PACKAGE', NULL, 'kept', $((now_ms - 31 * 24 * 60 * 60 * 1000)) + i,
      $((now_ms - 24 * 60 * 60 * 1000)) + i
    FROM n;
    INSERT INTO silence_outcome
      (tenant_id, envelope_id, application_id, filter_rule_id, decision, decided_at, expires_at)
    VALUES
      ('$SECOND_TENANT', 'legacy-outcome-secondary-1', '$RELAY_FIXTURE_PACKAGE', NULL, 'kept', $now_ms, $now_ms),
      ('$SECOND_TENANT', 'legacy-outcome-secondary-2', '$RELAY_FIXTURE_PACKAGE', NULL, 'kept', $now_ms, $now_ms);
  " >/dev/null

  # Legacy local derived store, schema version 2. It contains a capture-linked item, a derived-only
  # item with no original text, one under the secondary tenant, and the settings rows.
  local legacy_db="$prep_dir/legacy-local.db"
  rm -f "$legacy_db"
  sqlite3 "$legacy_db" < "$here/fixtures/legacy-local-store-v2.sql"
  local now_iso="2026-12-28T00:00:00.000Z"
  local linked_id="${default_ids[0]}"
  local secondary_link="${secondary_ids[0]}"
  local derived_only="legacy-derived-only-0001"
  local secondary_derived_only="legacy-derived-secondary-0001"
  sqlite3 "$legacy_db" <<SQL
INSERT INTO source_items
  (tenant_id, id, source, application_id, sender, subject, occurred_at, captured_at,
   raw_expires_at, attributes, created_at)
VALUES
  ('$DEFAULT_TENANT', '$linked_id', 'notification', '$RELAY_FIXTURE_PACKAGE', NULL,
   'Linked capture', '$now_iso', '$now_iso', '$now_iso', '{}', '$now_iso'),
  ('$DEFAULT_TENANT', '$derived_only', 'notification', '$RELAY_FIXTURE_PACKAGE', NULL,
   'Derived only', '$now_iso', '$now_iso', NULL, '{}', '$now_iso'),
  ('$SECOND_TENANT', '$secondary_link', 'notification', '$RELAY_FIXTURE_PACKAGE', NULL,
   'Secondary linked', '$now_iso', '$now_iso', '$now_iso', '{}', '$now_iso'),
  ('$SECOND_TENANT', '$secondary_derived_only', 'notification', '$RELAY_FIXTURE_PACKAGE', NULL,
   'Secondary derived only', '$now_iso', '$now_iso', NULL, '{}', '$now_iso');
INSERT INTO source_facts
  (tenant_id, id, source_item_id, normalizer_version, ordinal, kind, certainty, value, provenance, created_at)
VALUES
  ('$DEFAULT_TENANT', 'legacy-fact-linked', '$linked_id', 1, 0, 'amount', 'certain', '"12.34"', '[]', '$now_iso'),
  ('$DEFAULT_TENANT', 'legacy-fact-derived-only', '$derived_only', 1, 0, 'amount', 'certain', '"56.78"', '[]', '$now_iso'),
  ('$SECOND_TENANT', 'legacy-fact-secondary', '$secondary_derived_only', 1, 0, 'amount', 'certain', '"90.12"', '[]', '$now_iso');
INSERT INTO relay_events
  (tenant_id, id, source_item_id, normalizer_version, extractor_version, ordinal, kind, title,
   temporal_status, created_at)
VALUES
  ('$DEFAULT_TENANT', 'legacy-event-linked', '$linked_id', 1, 1, 0, 'reminder', 'Legacy event linked', 'upcoming', '$now_iso'),
  ('$DEFAULT_TENANT', 'legacy-event-derived-only', '$derived_only', 1, 1, 0, 'reminder', 'Legacy event derived only', 'upcoming', '$now_iso'),
  ('$SECOND_TENANT', 'legacy-event-secondary', '$secondary_derived_only', 1, 1, 0, 'reminder', 'Legacy event secondary', 'upcoming', '$now_iso');
INSERT INTO classifications
  (tenant_id, id, source_item_id, method, origin, created_at)
VALUES
  ('$DEFAULT_TENANT', 'legacy-classification-linked', '$linked_id', 'deterministic', 'device', '$now_iso'),
  ('$DEFAULT_TENANT', 'legacy-classification-derived-only', '$derived_only', 'deterministic', 'device', '$now_iso'),
  ('$SECOND_TENANT', 'legacy-classification-secondary', '$secondary_derived_only', 'deterministic', 'device', '$now_iso');
INSERT INTO categories
  (tenant_id, id, slug, name, is_system, quiet_by_default)
VALUES ('$DEFAULT_TENANT', 'legacy-category-1', 'legacy-synthetic', 'Legacy synthetic', 0, 0);
INSERT INTO filter_rules
  (tenant_id, id, series_id, version, name, intent, plan, enabled, category_id, created_at)
VALUES ('$DEFAULT_TENANT', 'legacy-rule-1', 'legacy-series-1', 1, 'Legacy rule', 'synthetic intent', '{}', 1,
  'legacy-category-1', '$now_iso');
INSERT INTO hidden_inbox_events (tenant_id, event_id, hidden_at)
VALUES ('$DEFAULT_TENANT', 'legacy-hidden-event-1', '$now_iso');
SQL

  adbd push "$legacy_db" /data/local/tmp/relay-upgrade-local.db >/dev/null
  adbd shell "mkdir -p '$APP_LOCAL_DB_DIR'; rm -f '$APP_LOCAL_DB_DIR'/relay-local.db*; cp /data/local/tmp/relay-upgrade-local.db '$APP_LOCAL_DB_DIR/relay-local.db'; rm -f /data/local/tmp/relay-upgrade-local.db"
  fix_app_database_files "$APP_UID_GID"
  fix_app_files_dir "$APP_LOCAL_DB_DIR" "$APP_UID_GID"

  # Build the manifest and pre-upgrade snapshots.
  local derived_tsv="$prep_dir/derived.tsv"
  cat > "$derived_tsv" <<EOF
$linked_id	source_items
$derived_only	source_items
$secondary_link	source_items
$secondary_derived_only	source_items
legacy-fact-linked	source_facts
legacy-fact-derived-only	source_facts
legacy-fact-secondary	source_facts
legacy-event-linked	relay_events
legacy-event-derived-only	relay_events
legacy-event-secondary	relay_events
legacy-classification-linked	classifications
legacy-classification-derived-only	classifications
legacy-classification-secondary	classifications
legacy-category-1	categories
legacy-rule-1	filter_rules
legacy-hidden-event-1	hidden_inbox_events
EOF
  python3 - "$SEED_TSV" "$derived_tsv" "$prep_dir/manifest.json" <<'PY'
import json, sys
captures = []
with open(sys.argv[1], encoding="utf-8") as handle:
    for line in handle:
        tenant, kind, capture_id, title = line.rstrip("\n").split("\t")
        captures.append({"tenant": tenant, "kind": kind, "id": capture_id, "title": title})
derived = []
with open(sys.argv[2], encoding="utf-8") as handle:
    for line in handle:
        row_id, table = line.rstrip("\n").split("\t")
        derived.append({"id": row_id, "table": table})
manifest = {
    "captures": captures,
    "derived": derived,
    "quiet_outcome_count": 1007,
}
with open(sys.argv[3], "w", encoding="utf-8") as handle:
    json.dump(manifest, handle, indent=2)
PY

  snapshot_dbs "$prep_dir/pre-dbs"
  save_raw_dbs "$prep_dir/raw-dbs"
  report "seeded ${#default_ids[@]} default captures, ${#secondary_ids[@]} secondary-legacy captures"
}

launch_app() {
  local background="${1:-0}"
  adbd logcat -c
  if [[ "$use_metro" == "1" ]]; then
    adbd reverse "tcp:$RELAY_METRO_PORT" "tcp:$RELAY_METRO_PORT" >/dev/null
    if [[ "$background" == "1" ]]; then
      adbd shell "am start -a android.intent.action.VIEW -d 'exp+relay://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${RELAY_METRO_PORT}' '$RELAY_APP_PACKAGE'" >/dev/null 2>&1 || true
    else
      adbd shell "am start -W -a android.intent.action.VIEW -d 'exp+relay://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${RELAY_METRO_PORT}' '$RELAY_APP_PACKAGE'" >/dev/null
    fi
  else
    if [[ "$background" == "1" ]]; then
      adbd shell "am start -n '$RELAY_APP_PACKAGE/.MainActivity'" >/dev/null 2>&1 || true
    else
      adbd shell "am start -W -n '$RELAY_APP_PACKAGE/.MainActivity'" >/dev/null
    fi
  fi
}

stop_app() {
  adbd shell "am force-stop '$RELAY_APP_PACKAGE'" >/dev/null 2>&1 || true
}

upgrade_and_complete() {
  local prep_dir="$1" sub="$2" timeout="${3:-25}"
  adbd install -r "$new_apk" >/dev/null
  APP_UID_GID="$(app_uid_gid)"
  launch_app 0
  if [[ "$use_metro" == "1" ]]; then
    wait_for_app_ready 120 || report "warning: app did not reach the welcome screen before settling"
  fi
  sleep "$timeout"
  stop_app
  snapshot_dbs "$sub/post-1"
  if ! python3 "$here/verify-upgrade.py" --pre "$prep_dir/pre-dbs" --post "$sub/post-1" \
      --manifest "$prep_dir/manifest.json" --expect complete > "$sub/verify-complete.log" 2>&1; then
    report "complete verification failed for $sub; see $sub/verify-complete.log"
    cat "$sub/verify-complete.log" >> "$RUN_DIR/run.log"
    return 1
  fi
  report "upgrade complete check passed for $sub"
  launch_app 0
  sleep "$timeout"
  stop_app
  snapshot_dbs "$sub/post-2"
  if ! python3 "$here/verify-upgrade.py" --pre "$prep_dir/pre-dbs" --post "$sub/post-2" \
      --manifest "$prep_dir/manifest.json" --expect idempotent --first "$sub/post-1" \
      > "$sub/verify-idempotent.log" 2>&1; then
    report "idempotence check failed for $sub; see $sub/verify-idempotent.log"
    cat "$sub/verify-idempotent.log" >> "$RUN_DIR/run.log"
    return 1
  fi
  report "idempotence check passed for $sub"
}

run_normal() {
  local sub="$RUN_DIR/normal"
  mkdir -p "$sub"
  report "scenario normal: seed and upgrade"
  seed_old_install "$sub/prep" 6 0
  upgrade_and_complete "$sub/prep" "$sub"
}

run_killed() {
  local sub="$RUN_DIR/killed"
  mkdir -p "$sub"
  local attempt=1
  while (( attempt <= kill_attempts )); do
    local attempt_dir="$sub/attempt-$attempt"
    mkdir -p "$attempt_dir"
    report "scenario killed: attempt $attempt"
    seed_old_install "$attempt_dir/prep" "$seed_count" 0

    adbd install -r "$new_apk" >/dev/null
    APP_UID_GID="$(app_uid_gid)"
    # Kill when any SQLite journal/WAL becomes non-empty after launch, falling back to a fixed kill
    # after the app becomes ready if no write is seen.
    cat > "$attempt_dir/kill-watch.sh" <<EOF
#!/system/bin/sh
dir="$APP_DB_DIR"
while true; do
  for f in "\$dir"/relay-*-journal "\$dir"/relay-*-wal; do
    if [ -s "\$f" ]; then
      pid=\$(pidof $RELAY_APP_PACKAGE)
      if [ -n "\$pid" ]; then
        echo "\$f" > /data/local/tmp/relay-upgrade-kill-reason
        kill -9 \$pid
      fi
      exit 0
    fi
  done
  sleep 0.01
done
EOF
    adbd push "$attempt_dir/kill-watch.sh" /data/local/tmp/relay-kill-watch.sh >/dev/null
    adbd shell "chmod 755 /data/local/tmp/relay-kill-watch.sh; rm -f /data/local/tmp/relay-upgrade-kill-reason; setsid nohup sh /data/local/tmp/relay-kill-watch.sh >/dev/null 2>&1 &"
    launch_app 1
    # Wait until either the watcher killed the process or the app has been up long enough.
    local waited=0
    while (( waited < 80 )); do
      if adbd shell "test -f /data/local/tmp/relay-upgrade-kill-reason" >/dev/null 2>&1; then
        break
      fi
      sleep 0.5
      waited=$((waited + 1))
    done
    stop_app
    adbd shell "pkill -f relay-kill-watch.sh >/dev/null 2>&1 || true; rm -f /data/local/tmp/relay-kill-watch.sh" >/dev/null 2>&1 || true
    adbd logcat -d -v threadtime > "$attempt_dir/after-kill-logcat.log" 2>&1 || true
    local reason=""
    reason="$(adbd shell "cat /data/local/tmp/relay-upgrade-kill-reason 2>/dev/null || true" | tr -d '\r\n')"
    save_raw_dbs "$attempt_dir/after-kill-raw"
    snapshot_dbs "$attempt_dir/after-kill"

    local evidence=0
    if find "$attempt_dir/after-kill-raw" -type f \( -name 'relay-*-journal' -o -name 'relay-*-wal' \) -size +0c | grep -q .; then
      evidence=1
      report "kill landed during a database write (${reason:-journal left non-empty})"
    fi
    if [[ "$evidence" == "0" ]] && grep -qiE "upgrade|migrat|archive" "$attempt_dir/after-kill-logcat.log" && \
       grep -qiE "SQLITE|journal|rollback|archive" "$attempt_dir/after-kill-logcat.log"; then
      evidence=1
      report "kill landed during archive migration logging"
    fi

    if ! python3 "$here/verify-upgrade.py" --pre "$attempt_dir/prep/pre-dbs" --post "$attempt_dir/after-kill" \
        --manifest "$attempt_dir/prep/manifest.json" --expect intact > "$attempt_dir/verify-intact.log" 2>&1; then
      report "old rows were not intact after kill on attempt $attempt"
      cat "$attempt_dir/verify-intact.log" >> "$RUN_DIR/run.log"
      return 1
    fi
    report "old rows intact after kill on attempt $attempt"
    if python3 "$here/verify-upgrade.py" --pre "$attempt_dir/prep/pre-dbs" \
        --post "$attempt_dir/after-kill" --manifest "$attempt_dir/prep/manifest.json" \
        --expect complete > "$attempt_dir/verify-after-kill-complete.log" 2>&1; then
      report "attempt $attempt: kill landed after copying finished (inconclusive); retrying"
      attempt=$((attempt + 1))
      continue
    fi
    if [[ "$evidence" == "0" ]]; then
      report "attempt $attempt: no interrupted database write seen after kill; retrying"
      attempt=$((attempt + 1))
      continue
    fi

    log "relaunching after kill"
    launch_app 0
    if [[ "$use_metro" == "1" ]]; then
      wait_for_app_ready 120 || report "warning: relaunch did not reach the welcome screen"
    fi
    sleep "$settle_seconds"
    stop_app
    snapshot_dbs "$attempt_dir/after-resume"
    if ! python3 "$here/verify-upgrade.py" --pre "$attempt_dir/prep/pre-dbs" \
        --post "$attempt_dir/after-resume" --manifest "$attempt_dir/prep/manifest.json" \
        --expect complete > "$attempt_dir/verify-complete.log" 2>&1; then
      report "resume after kill did not complete for attempt $attempt"
      cat "$attempt_dir/verify-complete.log" >> "$RUN_DIR/run.log"
      return 1
    fi
    report "kill recovery check passed on attempt $attempt"
    return 0
  done
  report "killed scenario failed: could not observe a mid-write kill in $kill_attempts attempts"
  return 1
}

run_full() {
  local sub="$RUN_DIR/full"
  mkdir -p "$sub"
  report "scenario full: seed and run migration with the database volume full"
  seed_old_install "$sub/prep" 12 1
  save_raw_dbs "$sub/old-raw"
  local db_bytes local_bytes size_k local_size_k
  db_bytes="$(adbd shell "cat '$APP_DB_DIR'/* 2>/dev/null | wc -c" | tr -d '\r\n')"
  local_bytes="$(adbd shell "cat '$APP_LOCAL_DB_DIR'/* 2>/dev/null | wc -c" | tr -d '\r\n')"
  size_k=$(( (db_bytes / 1024) + full_margin_kb ))
  (( size_k < 64 )) && size_k=64
  local_size_k=$(( (local_bytes / 1024) + full_margin_kb ))
  (( local_size_k < 64 )) && local_size_k=64
  report "mounting ${size_k}k tmpfs over databases (${db_bytes} bytes) and ${local_size_k}k over files/SQLite (${local_bytes} bytes)"

  adbd shell "am force-stop '$RELAY_APP_PACKAGE' >/dev/null 2>&1 || true; umount '$APP_DB_DIR' 2>/dev/null || true; umount '$APP_LOCAL_DB_DIR' 2>/dev/null || true; mount -t tmpfs -o size=${size_k}k tmpfs '$APP_DB_DIR'; mount -t tmpfs -o size=${local_size_k}k tmpfs '$APP_LOCAL_DB_DIR'"
  TMPFS_MOUNTED=1
  restore_raw_dbs "$sub/old-raw" "$APP_UID_GID"

  adbd install -r "$new_apk" >/dev/null
  APP_UID_GID="$(app_uid_gid)"
  launch_app 0
  if [[ "$use_metro" == "1" ]]; then
    wait_for_app_ready 30 || report "warning: full-volume launch did not reach a screen"
  fi
  sleep 8
  stop_app
  save_raw_dbs "$sub/full-failed-raw"
  snapshot_dbs "$sub/full-failed"
  adbd logcat -d -v threadtime | grep -iE "SQLITE_FULL|ENOSPC|disk is full|No space left|migration|archive" \
    > "$sub/full-attempt.log" 2>&1 || true
  if ! python3 "$here/verify-upgrade.py" --pre "$sub/prep/pre-dbs" --post "$sub/full-failed" \
      --manifest "$sub/prep/manifest.json" --expect intact > "$sub/verify-intact.log" 2>&1; then
    report "old rows were not intact after full-storage attempt"
    cat "$sub/verify-intact.log" >> "$RUN_DIR/run.log"
    return 1
  fi
  report "old rows intact after full-storage attempt"
  if python3 "$here/verify-upgrade.py" --pre "$sub/prep/pre-dbs" --post "$sub/full-failed" \
      --manifest "$sub/prep/manifest.json" --expect complete > "$sub/full-completed-unexpectedly.log" 2>&1; then
    report "full-storage attempt still completed every copy; test volume too large"
    return 1
  fi

  adbd shell "umount '$APP_DB_DIR' 2>/dev/null || true; umount '$APP_LOCAL_DB_DIR' 2>/dev/null || true" >/dev/null
  TMPFS_MOUNTED=0
  restore_raw_dbs "$sub/full-failed-raw" "$APP_UID_GID"
  log "relaunching after freeing storage"
  launch_app 0
  if [[ "$use_metro" == "1" ]]; then
    wait_for_app_ready 120 || report "warning: resumed launch did not reach a screen"
  fi
  sleep "$settle_seconds"
  stop_app
  snapshot_dbs "$sub/after-resume"
  if ! python3 "$here/verify-upgrade.py" --pre "$sub/prep/pre-dbs" --post "$sub/after-resume" \
      --manifest "$sub/prep/manifest.json" --expect complete > "$sub/verify-complete.log" 2>&1; then
    report "resume after full storage did not complete"
    cat "$sub/verify-complete.log" >> "$RUN_DIR/run.log"
    return 1
  fi
  report "full-storage recovery check passed"
}

ensure_emulator
clear_remote
ensure_metro

status=0
case "$scenario" in
  normal) run_normal ;;
  killed) run_killed ;;
  full) run_full ;;
  all)
    run_normal || status=1
    run_killed || status=1
    run_full || status=1
    ;;
esac

if [[ "$status" == "0" ]]; then
  echo "RESULT pass" > "$RUN_DIR/RESULT"
  report "RESULT pass; evidence in $RUN_DIR"
else
  echo "RESULT fail" > "$RUN_DIR/RESULT"
  report "RESULT fail; evidence in $RUN_DIR"
fi
exit "$status"
