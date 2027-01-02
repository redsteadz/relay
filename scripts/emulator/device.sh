#!/usr/bin/env bash
# Device controls for the Relay emulator: clock, network, listener access, fixture notifications,
# and per-step evidence capture (screenshot, UI tree, filtered log).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$here/env.sh"
# shellcheck source=lib.sh
source "$here/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/emulator/device.sh <command> [args]

  status
  time [now | @<epoch> | +<N><s|m|h|d> | <ISO date>]
  advance <N><s|m|h|d>
  airplane <on|off|status>
  listener <grant|revoke|status>
  seed-capture [--paused] [package ...] seed synthetic local tenant for the fixture app
  notify [--id N] [--title TEXT] [--text TEXT] [--big-text TEXT] [--long CHARS]
         [--lines "one\ntwo"] [--summary TEXT] [--sub-text TEXT] [--ongoing]
         [--foreground-service] [--media] [--category CATEGORY]
         [--progress MAX [--progress-value N]] [--indeterminate]
         [--conversation TITLE] [--sender NAME] [--no-title] [--no-text]
  clear-notifications [--id N]
  snapshot <run-dir> <step>
  ui                                  print current UI hierarchy
  logs                                print filtered logcat
EOF
}

duration_seconds() {
  local value="$1"
  if [[ ! "$value" =~ ^([0-9]+)([smhd])$ ]]; then
    emulator_die "duration must look like 31d, 6h, 30m or 45s"
  fi
  local amount="${BASH_REMATCH[1]}"
  case "${BASH_REMATCH[2]}" in
    s) echo "$amount" ;;
    m) echo $((amount * 60)) ;;
    h) echo $((amount * 3600)) ;;
    d) echo $((amount * 86400)) ;;
  esac
}

print_device_time() {
  adbd shell date -u '+%Y-%m-%dT%H:%M:%SZ' | tr -d '\r\n'
  printf ' (epoch %s)\n' "$(device_time_epoch)"
}

command="${1:-status}"
[[ $# -gt 0 ]] && shift

case "$command" in
  status)
    state="$(adbd get-state 2>/dev/null || echo missing)"
    echo "serial: $RELAY_ANDROID_SERIAL"
    echo "state: $state"
    if [[ "$state" == "device" ]]; then
      echo "android: $(adbd shell getprop ro.build.version.release | tr -d '\r\n') ($(adbd shell getprop ro.build.type | tr -d '\r\n'))"
      echo "root: $(adbd shell id -u | tr -d '\r\n')"
      echo "time: $(print_device_time)"
      echo "airplane: $(adbd shell settings get global airplane_mode_on | tr -d '\r\n')"
      echo "listener: $(adbd shell settings get secure enabled_notification_listeners | tr -d '\r\n')"
    fi
    ;;

  time)
    target="${1:-show}"
    if [[ "$target" == "show" ]]; then
      print_device_time
      exit 0
    fi
    if [[ "$target" == "now" ]]; then
      epoch="$(date +%s)"
    elif [[ "$target" =~ ^@([0-9]+)$ ]]; then
      epoch="${BASH_REMATCH[1]}"
    elif [[ "$target" =~ ^\+([0-9]+[smhd])$ ]]; then
      epoch=$(( $(device_time_epoch) + $(duration_seconds "${BASH_REMATCH[1]}") ))
    elif [[ "$target" =~ ^[0-9]+$ ]]; then
      epoch="$target"
    else
      epoch="$(date -u -d "$target" +%s)" || emulator_die "could not parse time: $target"
    fi
    set_device_time_epoch "$epoch"
    print_device_time
    ;;

  advance)
    [[ $# -ge 1 ]] || emulator_die "advance needs a duration, e.g. 31d"
    epoch=$(( $(device_time_epoch) + $(duration_seconds "$1") ))
    set_device_time_epoch "$epoch"
    print_device_time
    ;;

  airplane)
    state="${1:-status}"
    if [[ "$state" == "status" ]]; then
      value="$(adbd shell settings get global airplane_mode_on | tr -d '\r\n')"
      echo "$value"
    else
      set_airplane_mode "$state"
      echo "airplane $state"
    fi
    ;;

  listener)
    action="${1:-status}"
    case "$action" in
      grant)
        # Real condition on the phone is an untrusted listener (appop default/ignore).
        # Use grant-trusted only for marker tests that explicitly need unredacted content.
        adbd shell appops set "$RELAY_APP_PACKAGE" RECEIVE_SENSITIVE_NOTIFICATIONS default \
          >/dev/null 2>&1 || true
        adbd shell cmd notification disallow_listener "$RELAY_LISTENER_COMPONENT" >/dev/null 2>&1 || true
        adbd shell cmd notification allow_listener "$RELAY_LISTENER_COMPONENT" >/dev/null
        ;;
      grant-trusted)
        adbd shell appops set "$RELAY_APP_PACKAGE" RECEIVE_SENSITIVE_NOTIFICATIONS allow \
          >/dev/null 2>&1 || true
        adbd shell cmd notification disallow_listener "$RELAY_LISTENER_COMPONENT" >/dev/null 2>&1 || true
        adbd shell cmd notification allow_listener "$RELAY_LISTENER_COMPONENT" >/dev/null
        ;;
      revoke)
        adbd shell cmd notification disallow_listener "$RELAY_LISTENER_COMPONENT" >/dev/null
        ;;
      status)
        ;;
      *) emulator_die "listener action must be grant, revoke or status" ;;
    esac
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      listeners="$(adbd shell settings get secure enabled_notification_listeners | tr -d '\r\n')"
      if [[ "$action" == "grant" || "$action" == "grant-trusted" ]]; then
        if [[ "$listeners" == *"$RELAY_APP_PACKAGE"* ]]; then
          echo "listener granted"
          exit 0
        fi
      fi
      if [[ "$action" == "revoke" && "$listeners" != *"$RELAY_APP_PACKAGE"* ]]; then
        echo "listener revoked"
        exit 0
      fi
      if [[ "$action" == "status" ]]; then
        break
      fi
      sleep 0.25
    done
    if [[ "$listeners" == *"$RELAY_APP_PACKAGE"* ]]; then
      echo "listener granted"
    else
      echo "listener not granted: $listeners"
      [[ "$action" == "status" ]] || exit 1
    fi
    ;;

  seed-capture)
    paused=false
    if [[ "${1:-}" == "--paused" ]]; then
      paused=true
      shift
    fi
    packages=("$@")
    if [[ ${#packages[@]} -eq 0 ]]; then
      packages=("$RELAY_FIXTURE_PACKAGE")
    fi
    if ! adbd shell pm path "$RELAY_APP_PACKAGE" >/dev/null 2>&1; then
      emulator_die "$RELAY_APP_PACKAGE is not installed"
    fi
    xml_file="$(mktemp "${TMPDIR:-/tmp}/relay-capture-prefs.XXXXXX")"
    trap 'rm -f "$xml_file"' EXIT
    {
      printf '%s\n' "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>"
      printf '%s\n' '<map>'
      printf '    <string name="tenant_id">%s</string>\n' "$RELAY_SYNTHETIC_TENANT"
      printf '%s\n' '    <set name="allowed_packages">'
      for package in "${packages[@]}"; do
        printf '        <string>%s</string>\n' "$package"
      done
      printf '%s\n' '    </set>'
      printf '    <boolean name="paused" value="%s" />\n' "$paused"
      printf '%s\n' '</map>'
    } > "$xml_file"
    # Write the preferences before stopping the package. Stopping a package whose notification
    # listener is enabled makes Android restart that listener almost immediately; if that happened
    # before the file was in place, the new process would cache an empty configuration and miss
    # every capture until something force-stopped it again.
    prefs_given=0
    if adbd shell "run-as $RELAY_APP_PACKAGE sh -c 'mkdir -p shared_prefs && cat > shared_prefs/relay-notification-capture.xml'" < "$xml_file"; then
      prefs_given=1
    else
      adbd push "$xml_file" /data/local/tmp/relay-notification-capture.xml >/dev/null
      uid="$(adbd shell stat -c %u "/data/data/$RELAY_APP_PACKAGE" | tr -d '\r\n')"
      ctx="$(adbd shell "stat -c '%C' '/data/data/$RELAY_APP_PACKAGE' 2>/dev/null" | tr -d '\r\n' || true)"
      prefs_dir="/data/data/$RELAY_APP_PACKAGE/shared_prefs"
      prefs_file="$prefs_dir/relay-notification-capture.xml"
      if [[ -n "$uid" ]] && adbd shell "mkdir -p '$prefs_dir' && cp /data/local/tmp/relay-notification-capture.xml '$prefs_file' && chown $uid:$uid '$prefs_dir' '$prefs_file' && chmod 771 '$prefs_dir' && chmod 660 '$prefs_file'"; then
        if [[ -n "$ctx" && "$ctx" != *"?"* && "$ctx" != *"not found"* ]]; then
          adbd shell "chcon '$ctx' '$prefs_dir' '$prefs_file' 2>/dev/null || restorecon '$prefs_dir' '$prefs_file'" >/dev/null 2>&1 || true
        else
          adbd shell "restorecon '$prefs_dir' '$prefs_file'" >/dev/null 2>&1 || true
        fi
        prefs_given=1
      fi
      adbd shell rm -f /data/local/tmp/relay-notification-capture.xml >/dev/null 2>&1 || true
    fi
    [[ "$prefs_given" == "1" ]] || emulator_die "could not write capture preferences"
    adbd shell am force-stop "$RELAY_APP_PACKAGE" >/dev/null 2>&1 || true
    sleep 0.3
    echo "seeded synthetic capture tenant for: ${packages[*]}"
    ;;

  notify)
    id=""
    title="Fixture notification"
    text="Synthetic notification body"
    big_text=""
    long_chars=""
    lines=""
    summary=""
    sub_text=""
    ongoing=0
    foreground_service=0
    media=0
    category=""
    progress_max=0
    progress_value=0
    indeterminate=0
    conversation=""
    sender=""
    no_title=0
    no_text=0
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --id) id="$2"; shift 2 ;;
        --title) title="$2"; shift 2 ;;
        --text) text="$2"; shift 2 ;;
        --big-text) big_text="$2"; shift 2 ;;
        --long) long_chars="$2"; shift 2 ;;
        --lines) lines="$2"; shift 2 ;;
        --summary) summary="$2"; shift 2 ;;
        --sub-text) sub_text="$2"; shift 2 ;;
        --ongoing) ongoing=1; shift ;;
        --foreground-service) foreground_service=1; shift ;;
        --media) media=1; shift ;;
        --category) category="$2"; shift 2 ;;
        --progress) progress_max="$2"; shift 2 ;;
        --progress-value) progress_value="$2"; shift 2 ;;
        --indeterminate) indeterminate=1; shift ;;
        --conversation) conversation="$2"; shift 2 ;;
        --sender) sender="$2"; shift 2 ;;
        --no-title) no_title=1; shift ;;
        --no-text) no_text=1; shift ;;
        *) emulator_die "unknown notify option: $1" ;;
      esac
    done
    broadcast=(-a com.redsteadz.notificationfixture.POST -n "$RELAY_FIXTURE_PACKAGE/.PostNotificationReceiver")
    [[ -n "$id" ]] && broadcast+=(--ei id "$id")
    broadcast+=(--es "titleB64" "$(printf '%s' "$title" | base64 -w0)")
    broadcast+=(--es "textB64" "$(printf '%s' "$text" | base64 -w0)")
    [[ -n "$big_text" ]] && broadcast+=(--es "bigTextB64" "$(printf '%s' "$big_text" | base64 -w0)")
    [[ -n "$long_chars" ]] && broadcast+=(--ei longChars "$long_chars")
    [[ -n "$lines" ]] && broadcast+=(--es "linesB64" "$(printf '%s' "$lines" | base64 -w0)")
    [[ -n "$summary" ]] && broadcast+=(--es "summaryTextB64" "$(printf '%s' "$summary" | base64 -w0)")
    [[ -n "$sub_text" ]] && broadcast+=(--es "subTextB64" "$(printf '%s' "$sub_text" | base64 -w0)")
    [[ -n "$conversation" ]] && broadcast+=(--es "conversationTitleB64" "$(printf '%s' "$conversation" | base64 -w0)")
    [[ -n "$sender" ]] && broadcast+=(--es "senderB64" "$(printf '%s' "$sender" | base64 -w0)")
    [[ "$no_title" == "1" ]] && broadcast+=(--ez noTitle true)
    [[ "$no_text" == "1" ]] && broadcast+=(--ez noText true)
    [[ "$ongoing" == "1" ]] && broadcast+=(--ez ongoing true)
    [[ "$foreground_service" == "1" ]] && broadcast+=(--ez foregroundService true)
    [[ "$media" == "1" ]] && broadcast+=(--ez mediaStyle true)
    [[ -n "$category" ]] && broadcast+=(--es "categoryB64" "$(printf '%s' "$category" | base64 -w0)")
    [[ "$progress_max" != "0" ]] && broadcast+=(--ei progressMax "$progress_max")
    [[ "$progress_value" != "0" ]] && broadcast+=(--ei progress "$progress_value")
    [[ "$indeterminate" == "1" ]] && broadcast+=(--ez progressIndeterminate true)
    if [[ "$foreground_service" == "1" ]]; then
      # Android 12+ denies startForegroundService from a background broadcast receiver, and
      # NotificationManager.notify strips FLAG_FOREGROUND_SERVICE. Starting the fixture service
      # from the adb shell is allowed and produces a real foreground-service notification.
      adbd shell am start-foreground-service \
        -n "$RELAY_FIXTURE_PACKAGE/.ForegroundPosterService" "${broadcast[@]:4}" | tail -1
    else
      adbd shell am broadcast "${broadcast[@]}" | tail -1
    fi
    ;;

  clear-notifications)
    broadcast=(-a com.redsteadz.notificationfixture.CLEAR -n "$RELAY_FIXTURE_PACKAGE/.PostNotificationReceiver")
    if [[ "${1:-}" == "--id" ]]; then
      broadcast+=(--ei id "$2")
    fi
    adbd shell am broadcast "${broadcast[@]}" | tail -1
    ;;

  snapshot)
    [[ $# -eq 2 ]] || emulator_die "snapshot needs <run-dir> <step>"
    capture_snapshot "$1" "$2"
    echo "captured $2 in $1"
    ;;

  ui)
    adbd shell uiautomator dump /sdcard/relay-emulator-ui.xml >/dev/null 2>&1 || true
    adbd exec-out cat /sdcard/relay-emulator-ui.xml
    adbd shell rm -f /sdcard/relay-emulator-ui.xml >/dev/null 2>&1 || true
    ;;

  logs)
    filtered_logcat
    ;;

  -h|--help|help)
    usage
    ;;

  *)
    usage >&2
    exit 2
    ;;
esac
