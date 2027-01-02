#!/usr/bin/env python3
"""Pixel-safe Quiet probe check (method C only).

Runs against a physical phone (or an emulator for proof) and only ever reads data for the two
test packages, com.redsteadz.quietprobe and com.redsteadz.quietsender:

- every dump and logcat query is filtered on the device to those two packages before output
  reaches the host; no --noredact, no root, no logcat clearing
- no changes to Do Not Disturb, volume, ringer mode or screen timeout
- refuses to start when the phone is locked or the screen is off, DND is on, the ringer is not
  normal, notification volume is 0, or any reported call state is not 0
- locked/unlocked is worked out on the phone; the current window focus never leaves the device
- starts an on-phone dead-man timer (~7 minutes) before installing or muting anything: if the
  computer loses its adb connection or dies, the phone itself removes the listener and both apps
- stops if a call comes in, DND turns on, the screen locks/turns off, or 6 minutes elapse
- method C only: 3 unheld baselines, 20 quiet and 20 normal messages, no CPU load
- cleanup always runs (including on failure and when killed): removes both test apps, confirms
  mListenerHints is 0 and Relay still has notification access
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import signal
import statistics
import subprocess
import sys
import time
import traceback
from collections import Counter
from datetime import datetime, timezone, timedelta
from pathlib import Path

PROBE_PKG = "com.redsteadz.quietprobe"
SENDER_PKG = "com.redsteadz.quietsender"
RELAY_PKG = "com.redsteadz.relay"
PROBE_CTRL = f"{PROBE_PKG}/.ControlReceiver"
SENDER_RCVR = f"{SENDER_PKG}/.QuietSenderReceiver"
APK_DIR = Path.home() / ".bloks/relay-emulator/apks"
DEFAULT_PROBE_APK = Path(os.environ.get("QUIET_PROBE_APK", str(APK_DIR / "quiet-probe-v8.apk")))
DEFAULT_SENDER_APK = Path(os.environ.get("QUIET_SENDER_APK", str(APK_DIR / "quiet-sender.apk")))
TAG_PAT = re.compile(r'(\w+)=("[^"]*"|\S+)')

HOLD = "5"
DECIDE = "1"
WAIT_AFTER = 2.4
BASELINE_WAIT = 1.2
BASELINE_N = 3
QUIET_N = 20
ALLOW_N = 20
DEADMAN_DIR = "/data/local/tmp"
DEADMAN_TOKEN = f"{DEADMAN_DIR}/relay-quiet-deadman.token"
DEADMAN_STATUS = f"{DEADMAN_DIR}/relay-quiet-deadman.status"
DEADMAN_LOG = f"{DEADMAN_DIR}/relay-quiet-deadman.log"
DEADMAN_PID = f"{DEADMAN_DIR}/relay-quiet-deadman.pid"
DEADMAN_SCRIPT = f"{DEADMAN_DIR}/relay-quiet-deadman.sh"
DEFAULT_DEADMAN_S = 420

DEADMAN_SHELL = """#!/system/bin/sh
# On-device dead-man cleanup for the Pixel Quiet probe check.
# Runs on the phone; removes the listener and both test apps even if the host connection is gone.
runid="$1"
delay="${2:-420}"
token=/data/local/tmp/relay-quiet-deadman.token
status=/data/local/tmp/relay-quiet-deadman.status
log=/data/local/tmp/relay-quiet-deadman.log
echo "armed runid=$runid pid=$$ at=$(date +%s)" >> "$log"
i=0
while [ "$i" -lt "$delay" ]; do
  sleep 1
  i=$((i + 1))
  if [ "$(cat "$token" 2>/dev/null)" != "$runid" ]; then
    echo "disarmed runid=$runid at=$(date +%s)" >> "$log"
    exit 0
  fi
done
if [ "$(cat "$token" 2>/dev/null)" != "$runid" ]; then exit 0; fi
echo "firing runid=$runid at=$(date +%s)" >> "$log"
am broadcast -n com.redsteadz.quietprobe/.ControlReceiver -a com.redsteadz.quietprobe.RESET --include-stopped-packages >/dev/null 2>&1
am broadcast -a com.redsteadz.quietsender.CLEAR -n com.redsteadz.quietsender/.QuietSenderReceiver >/dev/null 2>&1
cmd notification disallow_listener com.redsteadz.quietprobe/.ProbeListenerService >/dev/null 2>&1
pm uninstall com.redsteadz.quietprobe >/dev/null 2>&1
pm uninstall com.redsteadz.quietsender >/dev/null 2>&1
hints=$(dumpsys notification 2>/dev/null | grep -m1 -E 'mListenerHints:[[:space:]]*[0-9]+' | sed 's/.*mListenerHints://' | tr -d '\\r ')
apps=$(pm list packages 2>/dev/null | grep -E '^package:com\\.redsteadz\\.(quietprobe|quietsender)$' | tr '\\n' ',')
echo "fired runid=$runid at=$(date +%s) hints=$hints apps=$apps" > "$status"
rm -f "$token"
"""


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def cleanup_flag_text(v) -> str:
    if v is None:
        return "unknown"
    return "yes" if v else "no"


def cleanup_value_text(v) -> str:
    if v is None:
        return "unknown"
    if isinstance(v, bool):
        return str(v)
    return str(v)


def new_lines(before, after):
    remaining = Counter(before)
    out = []
    for line in after:
        if remaining[line] > 0:
            remaining[line] -= 1
        else:
            out.append(line)
    return out


def parse_kv(rest: str) -> dict:
    out = {}
    for k, v in TAG_PAT.findall(rest):
        if len(v) >= 2 and v[0] == '"' and v[-1] == '"':
            v = v[1:-1]
        out[k] = v
    return out


def parse_tz(value: str):
    m = re.match(r"^([+-])(\d{2})(\d{2})$", value.strip())
    if not m:
        return timezone.utc
    sign = 1 if m.group(1) == "+" else -1
    return timezone(sign * timedelta(hours=int(m.group(2)), minutes=int(m.group(3))))


def parse_device_ts(ts: str, year: int, tz) -> int:
    """Parse a device-local 'MM-DD HH:MM:SS(.|:)mmm' timestamp into epoch ms."""
    m = re.match(r"^(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})[.:](\d{3})", ts.strip())
    if not m:
        raise ValueError(f"bad device timestamp: {ts!r}")
    month, day, hour, minute, second, ms = (int(x) for x in m.groups())
    dt = datetime(year, month, day, hour, minute, second, ms * 1000, tzinfo=tz)
    return int(dt.timestamp() * 1000)


class Refused(Exception):
    pass


class TestAbort(Exception):
    pass


class Device:
    def __init__(self, serial: str):
        self.serial = serial

    def adb(self, *args, timeout: int = 30) -> str:
        p = subprocess.run(
            ["adb", "-s", self.serial, *args],
            capture_output=True,
            timeout=timeout,
        )
        return p.stdout.decode("utf-8", "replace") + (
            ("\n" + p.stderr.decode("utf-8", "replace")) if p.stderr else ""
        )

    def sh(self, cmd: str, timeout: int = 20) -> str:
        p = subprocess.run(
            ["adb", "-s", self.serial, "shell", cmd],
            capture_output=True,
            timeout=timeout,
        )
        return p.stdout.decode("utf-8", "replace")

    def sh_result(self, cmd: str, timeout: int = 20):
        """Return (ok, stdout). ok is False when adb got no reply from the device."""
        try:
            p = subprocess.run(
                ["adb", "-s", self.serial, "shell", cmd],
                capture_output=True,
                timeout=timeout,
            )
        except Exception:
            return False, ""
        out = p.stdout.decode("utf-8", "replace")
        err = p.stderr.decode("utf-8", "replace").strip()
        if p.returncode != 0 and not out.strip() and err:
            return False, ""
        return True, out

    def sh_q(self, cmd: str, timeout: int = 20) -> str:
        return self.sh(cmd, timeout=timeout).strip()

    def device_reachable(self) -> bool:
        try:
            p = subprocess.run(
                ["adb", "-s", self.serial, "get-state"],
                capture_output=True,
                timeout=10,
            )
        except Exception:
            return False
        return p.returncode == 0 and p.stdout.decode("utf-8", "replace").strip() == "device"

    # ---------- filtered state reads ----------
    def listener_hints(self):
        ok, out = self.sh_result(
            "dumpsys notification 2>/dev/null | grep -m1 -E 'mListenerHints:[[:space:]]*[0-9]+'"
        )
        if not ok:
            return None
        m = re.search(r"mListenerHints:\s*(\d+)", out)
        return int(m.group(1)) if m else None

    def relay_listeners(self):
        ok, out = self.sh_result(
            "settings get secure enabled_notification_listeners 2>/dev/null "
            "| tr ':' '\\n' | grep -F 'com.redsteadz.relay'"
        )
        return out.strip() if ok else None

    def test_listeners(self):
        ok, out = self.sh_result(
            "settings get secure enabled_notification_listeners 2>/dev/null "
            "| tr ':' '\\n' | grep -E 'com\\.redsteadz\\.(quietprobe|quietsender)'"
        )
        return out.strip() if ok else None

    def test_packages_installed(self):
        ok, out = self.sh_result(
            "pm list packages 2>/dev/null "
            "| grep -E '^package:com\\.redsteadz\\.(quietprobe|quietsender)$'"
        )
        return out.strip() if ok else None

    def interruption_filter(self):
        ok, out = self.sh_result(
            "dumpsys notification 2>/dev/null | grep -m1 -E 'mInterruptionFilter=[0-9]+'"
        )
        if not ok:
            return None
        m = re.search(r"mInterruptionFilter=(\d+)", out)
        return m.group(1) if m else None

    def settings_snapshot(self) -> dict:
        def q(cmd):
            ok, out = self.sh_result(cmd)
            return out.strip() if ok else None
        return {
            "zen_mode": q("settings get global zen_mode"),
            "mode_ringer": q("settings get global mode_ringer"),
            "screen_off_timeout": q("settings get system screen_off_timeout"),
            "notification_volume": q(
                "cmd media_session volume --stream 5 --get 2>/dev/null "
                "| grep -E 'volume is [0-9]+ in range' | tail -1 || true"
            ),
            "interruption_filter": self.interruption_filter(),
        }

    def safety_state(self) -> dict:
        # Locked/unlocked is derived on the phone. The window focus names the app that is open,
        # so it is never sent to the host, logged, or stored in the run directory.
        cmd = (
            "wake=$(dumpsys power 2>/dev/null | grep -m1 -E 'mWakefulness=' "
            "| sed 's/.*mWakefulness=//' | tr -d '\\r'); "
            "calls=$(dumpsys telephony.registry 2>/dev/null | grep -E 'mCallState=[0-9]+' "
            "| sed 's/.*mCallState=//' | tr -d '\\r' | tr '\\n' ','); "
            "zen=$(settings get global zen_mode 2>/dev/null | tr -d '\\r'); "
            "win=$(dumpsys window 2>/dev/null); "
            "flags=$(echo \"$win\" | grep -E "
            "'(isKeyguardShowing|mDreamingLockscreen|mShowingLockscreen|mKeyguardShowing)='); "
            "focus=$(echo \"$win\" | grep -m1 'mCurrentFocus=' | sed 's/.*mCurrentFocus=//'); "
            "locked=unknown; "
            "if echo \"$flags\" | grep -Eq '=true'; then locked=1; "
            "elif echo \"$focus\" | grep -q 'Keyguard'; then locked=1; "
            "elif [ -n \"$flags\" ]; then locked=0; "
            "else case \"$focus\" in "
            '""|*NotificationShade*|null*) locked=unknown ;; '
            "*) locked=0 ;; "
            "esac; fi; "
            "echo wake=$wake; echo calls=$calls; echo zen=$zen; echo locked=$locked"
        )
        out = self.sh(cmd, timeout=15)
        wake = re.search(r"wake=(\S+)", out)
        calls_raw = re.search(r"calls=([^\n]*)", out)
        calls = [c.strip() for c in calls_raw.group(1).split(",") if c.strip()] if calls_raw else []
        zen = re.search(r"zen=(\S+)", out)
        locked_raw = re.search(r"locked=(1|0|unknown)", out)
        locked = (
            {"1": True, "0": False, "unknown": None}.get(locked_raw.group(1))
            if locked_raw
            else None
        )
        return {
            "wake": wake.group(1) if wake else None,
            "calls": calls,
            "zen": zen.group(1) if zen else None,
            "locked": locked,
        }


class PixelQuietCheck:
    def __init__(self, args):
        self.args = args
        self.serial = args.serial
        self.d = Device(args.serial)
        self.out = Path(args.out)
        self.run_log = open(self.out / "run.log", "a", buffering=1)
        self.records = []
        self.started_mono = time.monotonic()
        self.deadline = self.started_mono + args.hard_stop_s
        self.year = 2027
        self.tz = timezone.utc
        self.probe_uid = None
        self.sender_uid = None
        self.id_counter = 100000 + (int(time.time() * 1000) % 1000000)
        self.cleanup_running = False
        self.watchdog = None
        self.emulator = False
        self.vibration_available = True
        self.abort_reason = None
        self.deadman_runid = None
        self.deadman_armed = False

    def log(self, msg: str):
        line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        self.run_log.write(line + "\n")

    def sleep(self, seconds: float):
        time.sleep(seconds)

    # ---------- adb helpers ----------
    def sh(self, cmd: str, timeout: int = 20) -> str:
        return self.d.sh(cmd, timeout=timeout)

    def sh_q(self, cmd: str, timeout: int = 20) -> str:
        return self.d.sh_q(cmd, timeout=timeout)

    def adb(self, *args, timeout: int = 30) -> str:
        return self.d.adb(*args, timeout=timeout)

    def device_now_ms(self) -> int:
        val = self.sh_q("date +%s%3N")
        try:
            return int(val)
        except ValueError:
            return int(time.time() * 1000)

    def next_id(self) -> int:
        self.id_counter += 1
        return self.id_counter

    # ---------- safety ----------
    def check_preconditions(self) -> dict:
        self.log("preconditions: checking phone is ready (no changes made)")
        st = self.d.safety_state()
        if st["wake"] != "Awake":
            raise Refused(f"phone screen is off or asleep (mWakefulness={st['wake']})")
        if st["locked"] is not False:
            raise Refused("phone is locked or unlock state cannot be confirmed")
        if st["zen"] != "0":
            raise Refused(f"Do Not Disturb is on (zen_mode={st['zen']}); turn it off first")
        filt = self.d.interruption_filter()
        if filt is not None and filt != "1":
            raise Refused(f"Do Not Disturb interruption filter is active (mInterruptionFilter={filt})")
        if not st["calls"]:
            raise Refused("cannot read call state (mCallState) on this phone")
        if any(c != "0" for c in st["calls"]):
            raise Refused(f"a call is active (mCallState={','.join(st['calls'])})")
        snap = self.d.settings_snapshot()
        if snap["mode_ringer"] != "2":
            raise Refused(
                f"ringer mode is not normal (mode_ringer={snap['mode_ringer']}); "
                "this test does not change volume or ringer mode"
            )
        vol = re.search(
            r"volume is (\d+) in range \[(\d+)\.\.(\d+)\]",
            snap["notification_volume"] or "",
        )
        if vol and int(vol.group(1)) == 0:
            raise Refused(f"notification volume is 0 ({snap['notification_volume']})")
        relay = self.d.relay_listeners()
        if not relay or RELAY_PKG not in relay:
            raise Refused("Relay does not have notification access on this phone; refusing to start")
        self.pre_settings = snap
        self.pre_relay_listeners = relay
        self.pre_hints = self.d.listener_hints()
        self.log(
            "preconditions ok: wake=Awake unlocked=true zen_mode=0 interruption_filter="
            f"{snap['interruption_filter']} mode_ringer={snap['mode_ringer']} "
            f"screen_off_timeout={snap['screen_off_timeout']} volume={snap['notification_volume']!r} "
            f"relay_listener={relay} hints={self.pre_hints} "
            f"call_states={len(st['calls'])} all_zero=true"
        )
        return {
            "safety": st,
            "settings": snap,
            "relay_listeners": relay,
            "listener_hints": self.pre_hints,
        }

    def check_safety(self):
        st = self.d.safety_state()
        if time.monotonic() >= self.deadline:
            raise TestAbort("hard_stop_6_minutes")
        if st["wake"] != "Awake":
            raise TestAbort(f"screen_off_or_asleep:mWakefulness={st['wake']}")
        if st["locked"] is not False:
            raise TestAbort("phone_locked")
        if st["zen"] != "0":
            raise TestAbort(f"dnd_enabled:zen_mode={st['zen']}")
        if not st["calls"]:
            raise TestAbort("call_state_unavailable")
        if any(c != "0" for c in st["calls"]):
            raise TestAbort(f"call_in_progress:mCallState={','.join(st['calls'])}")

    def keep_awake(self):
        # A HOME key event resets Android's user-activity timer without touching any setting.
        self.sh("input keyevent KEYCODE_HOME >/dev/null 2>&1")
        self.sleep(0.25)

    def press_home(self):
        self.keep_awake()

    # ---------- probe / sender controls ----------
    def probe_reset(self, clear_events=True):
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.RESET"
            + (" --ez clear_events true" if clear_events else "")
            + " >/dev/null 2>&1"
        )

    def probe_clear_notifications(self):
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.CLEAR_NOTIFICATIONS >/dev/null 2>&1"
        )

    def sender_clear(self):
        self.sh(f"am broadcast -a {SENDER_PKG}.CLEAR -n {SENDER_RCVR} >/dev/null 2>&1")

    def probe_control(self, a=None, b=None, c=None, quiet=None, hold=None, decide=None,
                      clear_events=False):
        parts = [f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.CONTROL"]
        if a is not None:
            parts.append(f"--ez method_a {'true' if a else 'false'}")
        if b is not None:
            parts.append(f"--ez method_b {'true' if b else 'false'}")
        if c is not None:
            parts.append(f"--ez method_c {'true' if c else 'false'}")
        if quiet is not None:
            parts.append(f"--ez quiet {'true' if quiet else 'false'}")
        if hold is not None:
            parts.append(f"--es hold {shlex.quote(str(hold))}")
        if decide is not None:
            parts.append(f"--es decide {shlex.quote(str(decide))}")
        if clear_events:
            parts.append("--ez clear_events true")
        parts.append(">/dev/null 2>&1")
        self.sh(" ".join(parts))
        self.sleep(0.4)

    def set_method(self, method, hold=None, decide=None, quiet=True):
        if method == "C":
            self.probe_control(a=False, b=False, c=True, quiet=quiet, hold=hold, decide=decide)
        else:
            self.probe_control(a=False, b=False, c=False, quiet=quiet, hold=hold, decide=decide)

    def set_quiet(self, quiet: bool):
        self.probe_control(quiet=quiet)
        self.sleep(0.15)

    def sender_post(self, nid, title, text):
        q = shlex.quote
        self.sh(
            f"am broadcast -a {SENDER_PKG}.POST -n {SENDER_RCVR} "
            f"--es channel message_high --ei id {nid} --es title {q(title)} --es text {q(text)} "
            ">/dev/null 2>&1"
        )

    # ---------- filtered reads ----------
    def probe_events(self, logcat_fallback=True):
        # Probe's own event file via run-as (our debuggable test app; not root). Falls back to
        # logcat filtered on the device to our probe's unique tag, with no clearing.
        out = self.sh(f"run-as {PROBE_PKG} cat files/events.log 2>/dev/null")
        lines = [line.strip() for line in out.splitlines() if line.strip().startswith("event=")]
        if not lines and logcat_fallback:
            uid = self.probe_uid or "0"
            out2 = self.sh(
                "logcat -d -v uid,time -b main -s QuietProbe 2>/dev/null "
                f"| grep -F '({uid}:' | grep -F 'event='"
            )
            lines = []
            for raw in out2.splitlines():
                idx = raw.find("event=")
                if idx >= 0:
                    lines.append(raw[idx:].strip())
        parsed = []
        for line in lines:
            m = re.match(r"event=(\S+)\s+wallMs=(\d+)\s+elapsedMs=(\d+)\s*(.*)", line)
            if not m:
                parsed.append({"raw": line})
                continue
            d = {
                "event": m.group(1),
                "wallMs": int(m.group(2)),
                "elapsedMs": int(m.group(3)),
                "raw": line,
            }
            d.update(parse_kv(m.group(4)))
            parsed.append(d)
        return parsed

    def sender_post_line(self, nid: int, since_ms: int, timeout: float = 2.0):
        deadline = time.monotonic() + timeout
        uid = self.sender_uid or "0"
        while time.monotonic() < deadline:
            out = self.sh(
                "logcat -d -v uid,time -b main -s QuietSender 2>/dev/null "
                f"| grep -F '({uid}:' | grep -F 'post id={nid} '"
            )
            for line in out.splitlines():
                if f"post id={nid} " not in line:
                    continue
                m = re.search(r"wallMs=(\d+) elapsedMs=(\d+)", line)
                if not m:
                    continue
                wall = int(m.group(1))
                if wall >= since_ms - 1000 and wall <= since_ms + 15000:
                    return {
                        "raw": line.strip(),
                        "wallMs": wall,
                        "elapsedMs": int(m.group(2)),
                    }
            time.sleep(0.1)
        return None

    def audio_snapshot(self):
        p, s = self.probe_uid, self.sender_uid
        first = self.sh(
            "dumpsys audio 2>/dev/null "
            f"| grep -E 'new player piid:[0-9]+ uid/pid:({p}|{s})/'"
        )
        piids = sorted(set(re.findall(r"piid:(\d+)", first)))
        if not piids:
            return []
        pat = "|".join(piids)
        out = self.sh(
            "dumpsys audio 2>/dev/null "
            f"| grep -E '(new player|player) piid:({pat})([^0-9]|$)'"
        )
        return [line.rstrip() for line in out.splitlines() if line.strip()]

    def vib_snapshot(self):
        p, s = self.probe_uid, self.sender_uid
        out = self.sh(
            "dumpsys vibrator_manager 2>/dev/null "
            f"| grep -E 'com\\.redsteadz\\.(quietprobe|quietsender)|uid=({p}|{s})([^0-9]|$)'"
        )
        return [line.rstrip() for line in out.splitlines() if line.strip()]

    def heads_events(self, key_prefix: str):
        out = self.sh(
            "logcat -d -v time -b events 2>/dev/null "
            "| grep -F 'sysui_heads_up_status' "
            f"| grep -F {shlex.quote(key_prefix)}"
        )
        items = []
        for line in out.splitlines():
            if "sysui_heads_up_status" not in line:
                continue
            tm = re.match(r"^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})", line.strip())
            m = re.search(r"\[(0\|[^,]+),(\d)\]", line)
            if not tm or not m:
                continue
            try:
                tms = parse_device_ts(tm.group(1), self.year, self.tz)
            except ValueError:
                continue
            items.append({"key": m.group(1), "state": int(m.group(2)), "time_ms": tms,
                          "raw": line.strip()})
        items.sort(key=lambda x: x["time_ms"])
        return items

    def binder_events(self, key_prefix: str):
        out = self.sh(
            "dumpsys activity service com.android.systemui 2>/dev/null "
            f"| grep -F {shlex.quote(key_prefix)} "
            "| grep -E 'HeadsUpViewBinder:|HeadsUpManager: (show notification|notification removed)'"
        )
        events = []
        seen = set()
        for line in out.splitlines():
            if key_prefix not in line:
                continue
            if not any(
                tag in line
                for tag in (
                    "HeadsUpViewBinder:",
                    "HeadsUpManager: show notification",
                    "HeadsUpManager: notification removed",
                )
            ):
                continue
            tm = re.match(r"^\s*(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+", line)
            if not tm:
                continue
            try:
                tms = parse_device_ts(tm.group(1), self.year, self.tz)
            except ValueError:
                continue
            key = (tms, line.strip())
            if key in seen:
                continue
            seen.add(key)
            if "HeadsUpViewBinder: start binding" in line:
                kind = "start_binding"
            elif "HeadsUpViewBinder: aborted" in line:
                kind = "aborted"
            elif "HeadsUpManager: show notification" in line:
                kind = "show_notification"
            elif "HeadsUpManager: notification removed" in line:
                kind = "removed"
            else:
                kind = "other"
            events.append({"time_ms": tms, "kind": kind, "raw": line.strip()})
        events.sort(key=lambda e: e["time_ms"])
        return events

    def sender_in_shade(self, nid: int) -> bool:
        needle = f"com.redsteadz.quietsender|{nid}|"
        out = self.sh(
            f"dumpsys notification 2>/dev/null | grep -c -F {shlex.quote(needle)}"
        ).strip()
        try:
            return int(out) > 0
        except ValueError:
            return False

    # ---------- parsing ----------
    def parse_audio_starts(self, play_new):
        players = {}
        starts = []
        for line in play_new:
            tm = re.match(r"^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{3}) (.*)$", line.strip())
            if not tm:
                continue
            try:
                tms = parse_device_ts(tm.group(1), self.year, self.tz)
            except ValueError:
                continue
            body = tm.group(2)
            m = re.match(
                r"new player piid:(\d+) uid/pid:(\d+)/(\d+) type:(\S+) attr:AudioAttributes: usage=(\S+)",
                body,
            )
            if m:
                players[m.group(1)] = {
                    "piid": m.group(1),
                    "uid": m.group(2),
                    "type": m.group(4),
                    "usage": m.group(5),
                }
                continue
            m = re.match(r"player piid:(\d+) new AudioAttributes:AudioAttributes: usage=(\S+)", body)
            if m:
                if m.group(1) in players:
                    players[m.group(1)]["usage"] = m.group(2)
                continue
            m = re.match(r"player piid:(\d+) event:(\w+)", body)
            if m:
                if m.group(2) == "started":
                    info = players.get(m.group(1), {"piid": m.group(1), "uid": "?", "type": "?", "usage": "?"})
                    starts.append({"time_ms": tms, "piid": m.group(1), **info})
        return starts

    def parse_vib_entries(self, vib_new):
        entries = []
        for line in vib_new:
            if "duration:" not in line:
                continue
            tm = re.match(r"^\s*(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) \|", line)
            tms = None
            if tm:
                try:
                    tms = parse_device_ts(tm.group(1), self.year, self.tz)
                except ValueError:
                    tms = None
            usage = re.search(r"usage:\s*(\S+)", line)
            origin = re.search(r"\| ([^|]*uid=\d+[^|]*) \|", line)
            reason = re.search(r"reason:\s*([^|]+)", line)
            entries.append({
                "time_ms": tms,
                "usage": usage.group(1) if usage else None,
                "origin": origin.group(1).strip() if origin else None,
                "reason": reason.group(1).strip() if reason else None,
                "raw": line.strip(),
            })
        return entries

    @staticmethod
    def events_for(events, nid: int):
        key_part = f"|{nid}|"
        out = []
        for ev in events:
            if ev.get("id") == str(nid) or key_part in (ev.get("key") or "") or key_part in (ev.get("raw") or ""):
                out.append(ev)
        return out

    # ---------- on-phone dead-man timer ----------
    def arm_deadman(self):
        if not self.args.deadman_s or self.args.deadman_s <= 0:
            raise RuntimeError("dead-man timer must be enabled (positive --deadman-s)")
        runid = f"{int(time.time())}-{os.getpid()}"
        path = self.out / "deadman.sh"
        path.write_text(DEADMAN_SHELL)
        out = self.adb("push", str(path), DEADMAN_SCRIPT, timeout=30).strip()
        if "pushed" not in out.lower() and "error" in out.lower():
            raise RuntimeError(f"could not push dead-man script: {out}")
        launch = (
            f"rm -f {DEADMAN_STATUS} {DEADMAN_LOG} {DEADMAN_PID}; "
            f"printf '%s' {shlex.quote(runid)} > {DEADMAN_TOKEN}; "
            f"chmod 644 {DEADMAN_TOKEN} {DEADMAN_SCRIPT}; "
            f"setsid sh {DEADMAN_SCRIPT} {shlex.quote(runid)} {int(self.args.deadman_s)} "
            f">/dev/null 2>&1 </dev/null & "
            f"echo $! > {DEADMAN_PID}; sleep 0.8; "
            f"echo token=$(cat {DEADMAN_TOKEN} 2>/dev/null); "
            f"echo pid=$(cat {DEADMAN_PID} 2>/dev/null); "
            f"echo alive=$(kill -0 $(cat {DEADMAN_PID} 2>/dev/null) 2>/dev/null && echo yes || echo no)"
        )
        out = self.sh(launch, timeout=15)
        flat = " ".join(out.split())
        self.log(f"dead-man timer armed on phone ({self.args.deadman_s}s): {flat}")
        log_text = self.sh(f"cat {DEADMAN_LOG} 2>/dev/null").strip()
        if f"token={runid}" not in out or "alive=yes" not in out or f"armed runid={runid}" not in log_text:
            raise RuntimeError(f"on-phone dead-man timer did not arm: {out.strip()!r} log={log_text!r}")
        self.deadman_runid = runid
        self.deadman_armed = True

    def disarm_deadman(self):
        out = self.sh(
            f"rm -f {DEADMAN_TOKEN}; sleep 1.5; cat {DEADMAN_LOG} 2>/dev/null",
            timeout=15,
        ).strip()
        try:
            (self.out / "deadman-device.log").write_text(out + "\n")
        except Exception:
            pass
        if self.deadman_runid and f"disarmed runid={self.deadman_runid}" not in out and \
                f"fired runid={self.deadman_runid}" not in out:
            self.log(f"warning: dead-man disarm not confirmed in device log: {out!r}")
        return out

    # ---------- setup ----------
    def setup(self):
        self.log("setup: device time and APKs")
        self.year = int(self.sh_q("date +%Y") or "2027")
        tz_raw = self.sh_q("date +%z")
        self.tz = parse_tz(tz_raw)
        qemu = self.sh_q("getprop ro.kernel.qemu")
        self.emulator = qemu == "1" or self.serial.startswith("emulator-")
        model = self.sh_q("getprop ro.product.model")
        android = self.sh_q("getprop ro.build.version.release")
        build = self.sh_q("getprop ro.build.display.id")
        self.vibration_available = not self.emulator
        self.env = {
            "serial": self.serial,
            "model": model,
            "android": android,
            "build": build,
            "emulator": self.emulator,
            "vibration_measured": self.vibration_available,
            "device_timezone": tz_raw,
            "probe_apk": {"path": str(self.args.probe_apk), "sha256": sha256(self.args.probe_apk)},
            "sender_apk": {"path": str(self.args.sender_apk), "sha256": sha256(self.args.sender_apk)},
            "started": datetime.now(timezone.utc).isoformat(),
            "hard_stop_s": self.args.hard_stop_s,
            "privacy": "all dumps/logcat filtered on the device to quietprobe/quietsender; "
                       "no --noredact, no root, no logcat clearing",
        }
        self.log(
            f"device: model={model} android={android} build={build} emulator={self.emulator} "
            f"tz={tz_raw} probe_sha256={self.env['probe_apk']['sha256']} "
            f"sender_sha256={self.env['sender_apk']['sha256']}"
        )
        for label, apk in (("probe", self.args.probe_apk), ("sender", self.args.sender_apk)):
            if not apk.exists():
                raise RuntimeError(f"{label} apk not found: {apk}")
        # Arm the on-phone cleanup timer before installing anything or changing listener state.
        self.arm_deadman()
        for label, apk in (("probe", self.args.probe_apk), ("sender", self.args.sender_apk)):
            out = self.adb("install", "-r", str(apk), timeout=120)
            self.log(f"install {label}: {out.strip().splitlines()[-1] if out.strip() else 'no output'}")
            if "Success" not in out:
                raise RuntimeError(f"install {label} failed: {out.strip()}")
        out = self.sh(
            "cmd package list packages -U 2>/dev/null "
            "| grep -E 'package:com\\.redsteadz\\.(quietprobe|quietsender) '"
        )
        for line in out.splitlines():
            m = re.match(r"package:(\S+)\s+uid:(\d+)", line.strip())
            if not m:
                continue
            if m.group(1) == PROBE_PKG:
                self.probe_uid = m.group(2)
            elif m.group(1) == SENDER_PKG:
                self.sender_uid = m.group(2)
        if not self.probe_uid or not self.sender_uid:
            raise RuntimeError(f"could not read test package uids: {out!r}")
        for pkg in (PROBE_PKG, SENDER_PKG):
            self.sh(f"pm grant {pkg} android.permission.POST_NOTIFICATIONS >/dev/null 2>&1")
        # This test is the normal untrusted-listener condition: keep the appop at default.
        self.sh(f"cmd appops set {PROBE_PKG} RECEIVE_SENSITIVE_NOTIFICATIONS default >/dev/null 2>&1")
        self.sh(f"cmd notification allow_listener {PROBE_PKG}/.ProbeListenerService >/dev/null 2>&1")
        self.sh(f"am start -W -n {PROBE_PKG}/.MainActivity >/dev/null 2>&1", timeout=20)
        self.sleep(0.5)
        deadline = time.monotonic() + 4.0
        connected = False
        while time.monotonic() < deadline:
            evs = self.probe_events(logcat_fallback=False)
            if any(e.get("event") in ("listener_connected", "service_created") for e in evs):
                connected = True
                break
            time.sleep(0.2)
        if not connected:
            raise RuntimeError("probe listener did not connect after allow_listener")
        self.probe_reset(clear_events=True)
        deadline = time.monotonic() + 4.0
        cleared = False
        while time.monotonic() < deadline:
            evs = self.probe_events()
            if any(e.get("event") == "events_cleared" for e in evs):
                cleared = True
                break
            time.sleep(0.2)
        if not cleared:
            raise RuntimeError("probe did not emit events_cleared after RESET")
        self.press_home()
        self.log(f"setup ok: probe_uid={self.probe_uid} sender_uid={self.sender_uid}")
        self.records.append({"group": "env", "case": "environment", **self.env,
                             "uids": {"probe": self.probe_uid, "sender": self.sender_uid}})

    def wait_method_state(self, want_enabled: bool, timeout: float = 2.5) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            evs = self.probe_events()
            for ev in reversed(evs):
                if ev.get("event") != "method_a":
                    continue
                if ev.get("enabled") == ("true" if want_enabled else "false"):
                    if ev.get("applied") == "true" or ev.get("enabled") == "false":
                        return True
                break
            time.sleep(0.15)
        return False

    # ---------- one trigger ----------
    def collect_baseline(self, i: int) -> dict:
        self.check_safety()
        self.keep_awake()
        self.sender_clear()
        self.probe_clear_notifications()
        self.sleep(0.4)
        nid = self.next_id()
        key_prefix = f"0|{SENDER_PKG}|{nid}|null|"
        title = f"Pixel baseline {i}"
        text = f"pixel baseline message {i}"
        post_before = self.device_now_ms()
        self.sender_post(nid, title, text)
        post_info = self.sender_post_line(nid, since_ms=post_before, timeout=2.0)
        post_wall = post_info["wallMs"] if post_info else post_before
        end = time.monotonic() + BASELINE_WAIT
        while time.monotonic() < end:
            self.sleep(min(0.35, max(0.0, end - time.monotonic())))
            self.check_safety()
        heads = self.heads_events(key_prefix)
        binder = self.binder_events(key_prefix)
        starts = [b for b in binder if b["kind"] == "start_binding"]
        shows = [b for b in binder if b["kind"] == "show_notification"]
        head_shown = any(h["state"] == 1 for h in heads)
        first_start = starts[0] if starts else None
        first_show = None
        show_times = [b["time_ms"] for b in shows] + [h["time_ms"] for h in heads if h["state"] == 1]
        if show_times:
            first_show = min(show_times)
        rec = {
            "case": f"baseline-r{i}",
            "group": "baseline",
            "title": title,
            "id": nid,
            "key_prefix": key_prefix,
            "post": post_info,
            "post_wall_ms": post_wall,
            "arrival_start_binding_offsets_ms": [b["time_ms"] - post_wall for b in starts],
            "arrival_first_start_binding_offset_ms": (
                first_start["time_ms"] - post_wall if first_start else None
            ),
            "banner_shown": bool(head_shown or shows),
            "banner_first_offset_ms": (first_show - post_wall) if first_show else None,
            "heads_events": heads,
            "binder_events": binder,
            "valid": bool(post_info and starts),
        }
        self.records.append(rec)
        self.log(
            f"{rec['case']}: posted={post_info is not None} "
            f"start_bind={rec['arrival_first_start_binding_offset_ms']} "
            f"banner={rec['banner_first_offset_ms']} valid={rec['valid']}"
        )
        return rec

    def collect_test(self, rep: int, decision: str) -> dict:
        self.check_safety()
        self.keep_awake()
        self.sender_clear()
        self.probe_clear_notifications()
        self.sleep(0.4)
        audio_before = self.audio_snapshot()
        vib_before = self.vib_snapshot()
        nid = self.next_id()
        key_prefix = f"0|{SENDER_PKG}|{nid}|null|"
        label = "quiet" if decision == "quiet" else "normal"
        title = f"Pixel {label} {rep}"
        text = f"pixel {label} message {rep}"
        post_before = self.device_now_ms()
        self.sender_post(nid, title, text)
        post_info = self.sender_post_line(nid, since_ms=post_before, timeout=2.0)
        post_wall = post_info["wallMs"] if post_info else post_before
        end = time.monotonic() + WAIT_AFTER
        while time.monotonic() < end:
            self.sleep(min(0.35, max(0.0, end - time.monotonic())))
            self.check_safety()
        audio_after = self.audio_snapshot()
        vib_after = self.vib_snapshot()
        play_new = new_lines(audio_before, audio_after)
        vib_new = new_lines(vib_before, vib_after)
        starts = self.parse_audio_starts(play_new)
        starts = [s for s in starts if post_wall - 1000 <= s["time_ms"] <= post_wall + 15000]
        first_start = min(starts, key=lambda s: s["time_ms"]) if starts else None
        vib_entries = self.parse_vib_entries(vib_new)
        heads = self.heads_events(key_prefix)
        binder = self.binder_events(key_prefix)
        events_all = self.probe_events()
        events = self.events_for(events_all, nid)
        in_shade = self.sender_in_shade(nid)
        for ev in events:
            if "wallMs" in ev and post_wall:
                ev["offset_from_post_ms"] = ev["wallMs"] - post_wall
        for b in binder:
            b["offset_from_post_ms"] = b["time_ms"] - post_wall
        for h in heads:
            h["offset_from_post_ms"] = h["time_ms"] - post_wall

        def first_event(name, **filters):
            for ev in events:
                if ev.get("event") != name:
                    continue
                if all(str(ev.get(k)) == str(v) for k, v in filters.items()):
                    return ev
            return None

        received_ev = first_event("received")
        hold_ev = first_event("hold")
        snoozed_evs = [e for e in events if e.get("event") == "snoozed_check"]
        snz_hold = next((e for e in snoozed_evs if e.get("phase") == "hold"), None)
        decision_ev = first_event("decision")
        early_finish = first_event("early_finish")
        early_quiet = first_event("early_quiet")
        returned_ev = first_event("returned")
        mute_ev = first_event("mute")
        ring_ev = first_event("ring")
        expected_return = None
        if hold_ev and hold_ev.get("returnAtWallMs"):
            try:
                expected_return = int(hold_ev["returnAtWallMs"])
            except ValueError:
                expected_return = None
        actual_return = None
        if returned_ev and returned_ev.get("actualReturnAtWallMs"):
            try:
                actual_return = int(returned_ev["actualReturnAtWallMs"])
            except ValueError:
                actual_return = None
        split_ms = (actual_return - 50) if actual_return else post_wall + 1000
        arrival_binder = [b for b in binder if b["time_ms"] < split_ms]
        return_binder = [b for b in binder if b["time_ms"] >= split_ms]
        arrival_starts = [b for b in arrival_binder if b["kind"] == "start_binding"]
        return_starts = [b for b in return_binder if b["kind"] == "start_binding"]
        arrival_shows = [b for b in arrival_binder if b["kind"] == "show_notification"]
        return_shows = [b for b in return_binder if b["kind"] == "show_notification"]
        heads_before = [h for h in heads if h["state"] == 1 and h["time_ms"] < split_ms]
        heads_after = [h for h in heads if h["state"] == 1 and h["time_ms"] >= split_ms]
        hold_wall = hold_ev["wallMs"] if hold_ev else None
        rec = {
            "case": f"{decision}-r{rep}",
            "group": "quiet" if decision == "quiet" else "normal",
            "decision_label": decision,
            "rep": rep,
            "title": title,
            "id": nid,
            "key_prefix": key_prefix,
            "post": post_info,
            "post_wall_ms": post_wall,
            "wait_after_s": WAIT_AFTER,
            "probe_events": events,
            "received_wall_offset_ms": (
                received_ev["wallMs"] - post_wall if received_ev else None
            ),
            "hold_wall_offset_ms": hold_wall - post_wall if hold_wall else None,
            "snoozed_check_hold_offset_ms": (
                snz_hold["wallMs"] - post_wall if snz_hold else None
            ),
            "snoozed_check_hold": snz_hold.get("snoozed") if snz_hold else None,
            "decision_wall_offset_ms": (
                decision_ev["wallMs"] - post_wall if decision_ev else None
            ),
            "decision_value": decision_ev.get("decision") if decision_ev else None,
            "early_finish_offset_ms": (
                early_finish["wallMs"] - post_wall if early_finish else None
            ),
            "early_finish_accepted": early_finish.get("accepted") if early_finish else None,
            "early_quiet_offset_ms": (
                early_quiet["wallMs"] - post_wall if early_quiet else None
            ),
            "early_quiet_accepted": early_quiet.get("accepted") if early_quiet else None,
            "returned_wall_offset_ms": (
                returned_ev["wallMs"] - post_wall if returned_ev else None
            ),
            "returned_actual_wall_ms": actual_return,
            "returned_lateness_ms": (
                int(returned_ev.get("latenessMs", 0)) if returned_ev else None
            ),
            "returned_content_matches_decision": (
                returned_ev.get("content_matches_decision") if returned_ev else None
            ),
            "mute_event": bool(mute_ev),
            "mute_cancelled": mute_ev.get("cancelled") if mute_ev else None,
            "ring_event": bool(ring_ev),
            "ring_result": ring_ev.get("result") if ring_ev else None,
            "ring_reason": ring_ev.get("reason") if ring_ev else None,
            "ring_sound_started": ring_ev.get("soundStarted") if ring_ev else None,
            "ring_vibrate_started": ring_ev.get("vibrateStarted") if ring_ev else None,
            "ring_wall_offset_ms": ring_ev["wallMs"] - post_wall if ring_ev else None,
            "audio_started": bool(first_start),
            "audio_starts": starts,
            "audio_first_start_offset_ms": (
                first_start["time_ms"] - post_wall if first_start else None
            ),
            "audio_new_lines": play_new[:20],
            "vibrated": bool(vib_entries),
            "vibrator_entries": vib_entries[:10],
            "heads_up_shown_before_return": bool(heads_before or arrival_shows),
            "heads_up_shown_at_return": bool(heads_after or return_shows),
            "heads_up_first_offset_ms": (
                min(h["time_ms"] for h in heads if h["state"] == 1) - post_wall
                if any(h["state"] == 1 for h in heads)
                else None
            ),
            "arrival_start_binding_count": len(arrival_starts),
            "arrival_start_binding_offsets_ms": [b["time_ms"] - post_wall for b in arrival_starts],
            "arrival_first_start_binding_offset_ms": (
                arrival_starts[0]["time_ms"] - post_wall if arrival_starts else None
            ),
            "arrival_gap_banner_minus_hold_ms": (
                arrival_starts[0]["time_ms"] - hold_wall if arrival_starts and hold_wall else None
            ),
            "near_miss_arrival_start_binding": bool(arrival_starts),
            "return_start_binding_count": len(return_starts),
            "return_start_binding_offsets_from_post_ms": [
                b["time_ms"] - post_wall for b in return_starts
            ],
            "return_start_binding_offsets_from_return_ms": (
                [b["time_ms"] - actual_return for b in return_starts] if actual_return else None
            ),
            "return_gap_banner_minus_return_ms": (
                return_starts[0]["time_ms"] - actual_return if return_starts and actual_return else None
            ),
            "near_miss_return_start_binding": bool(return_starts),
            "shade_sender_present": in_shade,
            "heads_events": heads,
            "binder_events": binder,
        }
        rec["hard_findings"] = self.evaluate_findings(rec)
        self.records.append(rec)
        self.log(
            f"{rec['case']}: recv={rec['received_wall_offset_ms']} "
            f"hold={rec['hold_wall_offset_ms']} snoozed={rec['snoozed_check_hold_offset_ms']} "
            f"dec={rec['decision_value']} ret={rec['returned_wall_offset_ms']} "
            f"ret_late={rec['returned_lateness_ms']} "
            f"arr_head={rec['heads_up_shown_before_return']} "
            f"arr_bind={rec['arrival_first_start_binding_offset_ms']} "
            f"ret_head={rec['heads_up_shown_at_return']} "
            f"ret_bind={rec['return_start_binding_offsets_from_return_ms']} "
            f"ring={rec['ring_event']}/{rec['ring_result']} "
            f"audio={rec['audio_started']} vib={rec['vibrated']} "
            f"findings={len(rec['hard_findings'])}"
        )
        if rec["hard_findings"]:
            self.log(f"  findings: {'; '.join(rec['hard_findings'])}")
        return rec

    def evaluate_findings(self, rec: dict):
        findings = []
        label = rec["decision_label"]
        base_events_ok = (
            rec["post"] is not None
            and rec["received_wall_offset_ms"] is not None
            and rec["hold_wall_offset_ms"] is not None
            and rec["snoozed_check_hold"] == "true"
            and rec["decision_wall_offset_ms"] is not None
            and rec["returned_wall_offset_ms"] is not None
        )
        if not base_events_ok:
            findings.append("missing expected probe events")
        if rec["decision_value"] != label:
            findings.append(f"decision={rec['decision_value']} expected {label}")
        if rec["returned_content_matches_decision"] == "false":
            findings.append("returned content mismatch")
        if label == "quiet":
            if rec["audio_started"]:
                findings.append("quiet sound")
            if rec["vibrated"]:
                findings.append("quiet vibration")
            if rec["heads_up_shown_before_return"]:
                findings.append("quiet arrival banner shown")
            if rec["heads_up_shown_at_return"]:
                findings.append("quiet return banner shown")
            if rec["ring_event"]:
                findings.append(f"quiet ring event ({rec['ring_result']})")
            if not rec["mute_event"]:
                findings.append("quiet mute event missing")
        else:
            if not rec["ring_event"]:
                findings.append("normal ring event missing")
            else:
                if rec["ring_result"] != "started":
                    findings.append(f"normal ring result={rec['ring_result']} reason={rec['ring_reason']}")
                if rec["ring_sound_started"] != "true":
                    findings.append("normal ring soundStarted is not true")
            if not rec["audio_started"]:
                findings.append("normal sound not observed in audio events")
            if self.vibration_available and not rec["vibrated"]:
                findings.append("normal vibration not observed")
            if rec["heads_up_shown_before_return"]:
                findings.append("normal arrival banner shown (hold leaked)")
            if not rec["heads_up_shown_at_return"]:
                findings.append("normal return banner not shown")
        return findings

    # ---------- run ----------
    def run_tests(self):
        self.log("=== baselines: probe methods off, unheld ===")
        self.set_method(None, hold="0", decide="0")
        self.sleep(0.3)
        baselines = []
        for i in range(1, BASELINE_N + 1):
            rec = self.collect_baseline(i)
            baselines.append(rec)
            if not rec["valid"]:
                raise TestAbort("baseline_detection_blind")
        self.log("=== method C: hold=5 decide=1, 20 quiet + 20 normal ===")
        self.set_method("C", hold=HOLD, decide=DECIDE, quiet=True)
        if not self.wait_method_state(True):
            raise TestAbort("method_c_hint_not_applied")
        self.log("method C applied: listener hint active")
        total = QUIET_N + ALLOW_N
        for rep in range(1, total + 1):
            decision = "quiet" if rep % 2 == 1 else "allow"
            self.set_quiet(decision == "quiet")
            self.collect_test(rep, decision)

    # ---------- cleanup ----------
    def do_cleanup(self, label: str = "main"):
        d = self.d

        def note(msg):
            line = f"[cleanup:{label} {datetime.now().strftime('%H:%M:%S')}] {msg}"
            print(line, flush=True)
            try:
                with open(self.out / "cleanup.log", "a", buffering=1) as f:
                    f.write(line + "\n")
            except Exception:
                pass

        result = {"label": label, "apps_removed": None, "listener_hints": None,
                  "relay_listener_present": None, "test_listeners": None,
                  "settings_unchanged": None, "deadman_disarmed": None, "ok": False,
                  "unknown_checks": []}
        try:
            if not self.pre_settings:
                note("no pre-state; device not ready for cleanup")
            elif not d.device_reachable():
                note("device did not reply; cleanup checks unknown")
                result["unknown_checks"] = [
                    "apps_removed", "listener_hints", "relay_listener_present",
                    "test_listeners", "settings_unchanged", "deadman_disarmed", "ok",
                ]
                result["error"] = "device_unreachable"
            else:
                note("cancel probe work and remove both test apps")
                self.sh(
                    f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.RESET "
                    "--include-stopped-packages >/dev/null 2>&1"
                )
                self.sh(f"am broadcast -a {SENDER_PKG}.CLEAR -n {SENDER_RCVR} >/dev/null 2>&1")
                self.sh(
                    f"cmd notification disallow_listener {PROBE_PKG}/.ProbeListenerService "
                    ">/dev/null 2>&1"
                )
                for pkg in (PROBE_PKG, SENDER_PKG):
                    out = self.adb("uninstall", pkg, timeout=30).strip()
                    note(f"uninstall {pkg}: {out.splitlines()[-1] if out else 'no output'}")
                for _ in range(12):
                    if self.d.listener_hints() == 0:
                        break
                    self.sleep(0.5)
                hints = self.d.listener_hints()
                installed = self.d.test_packages_installed()
                relay = self.d.relay_listeners()
                test_listeners = self.d.test_listeners()
                post_settings = self.d.settings_snapshot()
                reachable_after = d.device_reachable()
                apps_removed = (
                    None if installed is None
                    else installed == ""
                )
                relay_present = None if relay is None else RELAY_PKG in relay
                test_listeners_clear = None if test_listeners is None else test_listeners == ""
                settings_after_valid = (
                    post_settings
                    if post_settings and all(v is not None for v in post_settings.values())
                    else None
                )
                settings_unchanged = (
                    None if settings_after_valid is None
                    else settings_after_valid == self.pre_settings
                )
                result.update({
                    "apps_removed": apps_removed,
                    "listener_hints": hints,
                    "relay_listener_present": relay_present,
                    "relay_listener": relay,
                    "test_listeners": test_listeners,
                    "test_packages_installed": installed,
                    "settings_before": self.pre_settings,
                    "settings_after": post_settings,
                    "settings_unchanged": settings_unchanged,
                })
                result["deadman_disarmed"] = False
                base_ok = bool(
                    reachable_after
                    and apps_removed is True
                    and hints == 0
                    and relay_present is True
                    and test_listeners_clear is True
                    and settings_unchanged is True
                )
                if base_ok:
                    out = self.disarm_deadman()
                    if not out:
                        result["deadman_disarmed"] = None
                    elif self.deadman_runid and (
                        f"disarmed runid={self.deadman_runid}" in out
                        or f"fired runid={self.deadman_runid}" in out
                    ):
                        result["deadman_disarmed"] = True
                    else:
                        result["deadman_disarmed"] = False
                    result["ok"] = result["deadman_disarmed"] is True
                else:
                    note("cleanup incomplete or unknown; leaving the on-phone dead-man timer armed")
                    result["ok"] = False
                for key in ("apps_removed", "listener_hints", "relay_listener_present",
                            "test_listeners", "settings_unchanged", "deadman_disarmed"):
                    if result.get(key) is None:
                        result["unknown_checks"].append(key)
                if not reachable_after:
                    result["unknown_checks"].append("ok")
                note(
                    f"apps_removed={cleanup_value_text(apps_removed)} "
                    f"mListenerHints={cleanup_value_text(hints)} "
                    f"relay_listener_present={cleanup_value_text(relay_present)} "
                    f"test_listeners={cleanup_value_text(test_listeners)!r} "
                    f"settings_unchanged={cleanup_value_text(settings_unchanged)} "
                    f"deadman_disarmed={cleanup_value_text(result['deadman_disarmed'])} "
                    f"ok={result['ok']}"
                )
        except Exception as e:
            note(f"cleanup exception: {type(e).__name__}: {e}")
            result["error"] = f"{type(e).__name__}: {e}"
            result["ok"] = False
        (self.out / "cleanup.json").write_text(json.dumps(result, indent=2) + "\n")
        with open(self.out / "cleanup.done", "w") as f:
            f.write("done\n")
        return result

    def cleanup(self):
        self.cleanup_running = True
        try:
            res = self.do_cleanup("main")
        finally:
            if self.watchdog is not None:
                try:
                    self.watchdog.terminate()
                    self.watchdog.wait(timeout=3)
                except Exception:
                    try:
                        self.watchdog.kill()
                    except Exception:
                        pass
        return res

    # ---------- outputs ----------
    def write_outputs(self, status: str, abort_reason=None, cleanup=None):
        out = {
            "status": status,
            "abort_reason": abort_reason,
            "env": getattr(self, "env", {}),
            "prestate": getattr(self, "prestate", {}),
            "cleanup": cleanup,
            "records": self.records,
            "elapsed_s": round(time.monotonic() - self.started_mono, 1),
        }
        (self.out / "results.json").write_text(json.dumps(out, indent=2) + "\n")
        (self.out / "SUMMARY.md").write_text(self.build_summary(status, abort_reason, cleanup))
        self.run_log.close()

    def build_summary(self, status, abort_reason, cleanup):
        lines = ["# Pixel Quiet probe check (method C, screen on)", ""]
        env = getattr(self, "env", {})
        lines.append(f"Status: **{status}**" + (f" ({abort_reason})" if abort_reason else ""))
        lines.append("")
        lines.append(
            f"Device: {env.get('model')} Android {env.get('android')} ({env.get('serial')}), "
            f"emulator={env.get('emulator')}. Probe sha256 `{env.get('probe_apk', {}).get('sha256')}`, "
            f"sender sha256 `{env.get('sender_apk', {}).get('sha256')}`. "
            f"Elapsed {round(time.monotonic() - self.started_mono, 1)} s."
        )
        lines.append("")
        lines.append(
            "Privacy: every dump and logcat query was filtered on the device to "
            "com.redsteadz.quietprobe and com.redsteadz.quietsender; no --noredact, no root, "
            "no logcat clearing. Locked/unlocked is worked out on the phone; window focus is "
            "never sent to the host or written to the run directory. No DND, volume, ringer "
            "mode or screen timeout was changed."
        )
        lines.append("")
        pre = getattr(self, "prestate", {})
        if pre:
            lines.append("## Preconditions")
            lines.append("")
            lines.append(f"- Safety: {json.dumps(pre.get('safety', {}), sort_keys=True)}")
            lines.append(f"- Settings (read-only): {json.dumps(pre.get('settings', {}), sort_keys=True)}")
            lines.append(f"- Relay listener: `{pre.get('relay_listeners', '')}`")
            lines.append("")
        baselines = [r for r in self.records if r.get("group") == "baseline"]
        tests = [r for r in self.records if r.get("group") in ("quiet", "normal")]
        quiet = [r for r in tests if r.get("decision_label") == "quiet"]
        allow = [r for r in tests if r.get("decision_label") == "allow"]

        def fmt(v, nd=0):
            if v is None:
                return "-"
            if isinstance(v, bool):
                return "yes" if v else "no"
            if isinstance(v, float):
                return f"{v:.{nd}f}"
            return str(v)

        def stats(vals):
            vals = [v for v in vals if v is not None]
            if not vals:
                return {"n": 0, "min": None, "median": None, "max": None, "mean": None}
            return {"n": len(vals), "min": min(vals), "median": statistics.median(vals),
                    "max": max(vals), "mean": sum(vals) / len(vals)}

        def sfmt(s):
            if not s["n"]:
                return "none"
            return (f"n={s['n']} min={fmt(s['min'])} med={fmt(s['median'])} "
                    f"mean={fmt(s['mean'], 1)} max={fmt(s['max'])}")

        if baselines:
            bo = [r.get("arrival_first_start_binding_offset_ms") for r in baselines
                  if r.get("arrival_first_start_binding_offset_ms") is not None]
            bh = [r.get("banner_first_offset_ms") for r in baselines if r.get("banner_first_offset_ms") is not None]
            lines.append("## Baselines (unheld, probe off, 3)")
            lines.append("")
            lines.append(f"- arrival->HeadsUpViewBinder start {sfmt(stats(bo))}")
            lines.append(f"- arrival->banner shown {sfmt(stats(bh))}")
            lines.append("- Valid: " + ", ".join(
                f"{r['case']}={'yes' if r.get('valid') else 'NO'}" for r in baselines))
            lines.append("")
        if tests:
            lines.append(f"## Messages (quiet={len(quiet)}, normal={len(allow)})")
            lines.append("")
            for label, rows in (("quiet", quiet), ("normal", allow)):
                if not rows:
                    continue
                lines.append(f"### {label}")
                lines.append("")
                lines.append(f"- post->received: {sfmt(stats([r.get('received_wall_offset_ms') for r in rows]))}")
                lines.append(f"- post->hold: {sfmt(stats([r.get('hold_wall_offset_ms') for r in rows]))}")
                lines.append(f"- post->decision: {sfmt(stats([r.get('decision_wall_offset_ms') for r in rows]))}")
                lines.append(f"- post->return: {sfmt(stats([r.get('returned_wall_offset_ms') for r in rows]))}")
                lines.append(f"- return lateness: {sfmt(stats([r.get('returned_lateness_ms') for r in rows]))}")
                lines.append(f"- near-miss arrival start binding: {sum(1 for r in rows if r.get('near_miss_arrival_start_binding'))}/{len(rows)}")
                lines.append(f"- near-miss return start binding: {sum(1 for r in rows if r.get('near_miss_return_start_binding'))}/{len(rows)}")
                lines.append(f"- actual arrival banner shown: {sum(1 for r in rows if r.get('heads_up_shown_before_return'))}/{len(rows)}")
                lines.append(f"- return banner shown: {sum(1 for r in rows if r.get('heads_up_shown_at_return'))}/{len(rows)}")
                lines.append(f"- sound observed (OS audio events): {sum(1 for r in rows if r.get('audio_started'))}/{len(rows)}")
                lines.append(f"- vibration observed (OS vibrator history): {sum(1 for r in rows if r.get('vibrated'))}/{len(rows)}")
                lines.append(f"- ring event: {sum(1 for r in rows if r.get('ring_event'))}/{len(rows)}")
                findings = [(r["case"], r["hard_findings"]) for r in rows if r.get("hard_findings")]
                lines.append(f"- cases with hard findings: {len(findings)}/{len(rows)}")
                for case, fs in findings:
                    lines.append(f"  - {case}: {'; '.join(fs)}")
                near = [(r["case"], r.get("arrival_first_start_binding_offset_ms"),
                         r.get("return_start_binding_offsets_from_return_ms"))
                        for r in rows if r.get("near_miss_arrival_start_binding")
                        or (label == "quiet" and r.get("near_miss_return_start_binding"))]
                if near:
                    lines.append(f"- near-miss cases: {len(near)}")
                    for case, arr, ret in near:
                        lines.append(f"  - {case}: arrival_start={arr} return_starts={ret}")
                lines.append("")
            if not env.get("vibration_measured"):
                lines.append("Note: vibration hardware is not measurable on this emulator; "
                             "vibration entries are reported but not part of the pass gate.")
                lines.append("")
        if cleanup is not None:
            lines.append("## Cleanup")
            lines.append("")
            lines.append(
                f"- Both test apps removed: {cleanup_flag_text(cleanup.get('apps_removed'))}"
            )
            lines.append(
                f"- mListenerHints after uninstall: "
                f"{cleanup_value_text(cleanup.get('listener_hints'))}"
            )
            lines.append(
                f"- Relay notification access kept: "
                f"{cleanup_flag_text(cleanup.get('relay_listener_present'))}"
            )
            tl = cleanup.get("test_listeners")
            lines.append(
                f"- Test listeners left: {'unknown' if tl is None else repr(tl)}"
            )
            lines.append(
                f"- DND/volume/ringer/screen timeout unchanged: "
                f"{cleanup_flag_text(cleanup.get('settings_unchanged'))}"
            )
            lines.append(
                f"- On-phone dead-man timer disarmed: "
                f"{cleanup_flag_text(cleanup.get('deadman_disarmed'))}"
            )
            lines.append(
                f"- Cleanup ok: {cleanup_flag_text(cleanup.get('ok'))}"
            )
            if cleanup.get("unknown_checks"):
                lines.append(
                    f"- Unknown cleanup checks: {', '.join(cleanup['unknown_checks'])}"
                )
            lines.append("")
        return "\n".join(lines) + "\n"


def cleanup_watch(serial: str, out_dir: str, parent_pid: int):
    """Separate process: if the main script dies without finishing cleanup, do it."""
    out = Path(out_dir)
    while True:
        try:
            os.kill(parent_pid, 0)
        except OSError:
            break
        time.sleep(0.4)
    time.sleep(0.5)
    if (out / "cleanup.done").exists():
        return
    pre = {}
    pre_path = out / "prestate.json"
    if pre_path.exists():
        try:
            pre = json.loads(pre_path.read_text())
        except Exception:
            pre = {}
    # Reuse the checker cleanup with the stored pre-state.
    args = argparse.Namespace(
        serial=serial, out=str(out), probe_apk=DEFAULT_PROBE_APK, sender_apk=DEFAULT_SENDER_APK,
        hard_stop_s=360, deadman_s=DEFAULT_DEADMAN_S,
    )
    c = PixelQuietCheck(args)
    c.pre_settings = pre.get("settings")
    c.pre_relay_listeners = pre.get("relay_listeners")
    c.cleanup_running = True
    res = c.do_cleanup("watchdog")
    tl = res.get("test_listeners")
    summary = [
        "# Pixel Quiet probe check (method C, screen on)",
        "",
        "Status: **killed** (main process ended without finishing; watchdog ran cleanup)",
        "",
        f"- Both test apps removed: {cleanup_flag_text(res.get('apps_removed'))}",
        f"- mListenerHints after uninstall: {cleanup_value_text(res.get('listener_hints'))}",
        f"- Relay notification access kept: {cleanup_flag_text(res.get('relay_listener_present'))}",
        f"- Test listeners left: {'unknown' if tl is None else repr(tl)}",
        f"- DND/volume/ringer/screen timeout unchanged: "
        f"{cleanup_flag_text(res.get('settings_unchanged'))}",
        f"- On-phone dead-man timer disarmed: {cleanup_flag_text(res.get('deadman_disarmed'))}",
        f"- Cleanup ok: {cleanup_flag_text(res.get('ok'))}",
    ]
    if res.get("unknown_checks"):
        summary.append(f"- Unknown cleanup checks: {', '.join(res['unknown_checks'])}")
    summary.append("")
    try:
        (out / "SUMMARY.md").write_text("\n".join(summary) + "\n")
        c.run_log.close()
    except Exception:
        pass


def parse_args(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--serial", required=True, help="adb serial of the phone or emulator")
    p.add_argument("--out", required=True, help="new output directory (must not exist)")
    p.add_argument("--probe-apk", type=Path, default=DEFAULT_PROBE_APK)
    p.add_argument("--sender-apk", type=Path, default=DEFAULT_SENDER_APK)
    p.add_argument("--hard-stop-s", type=int, default=360)
    p.add_argument("--deadman-s", type=int, default=DEFAULT_DEADMAN_S,
                   help="on-phone cleanup timeout in seconds (default 420)")
    return p.parse_args(argv)


def main(argv=None):
    if argv is None:
        argv = sys.argv[1:]
    if len(argv) >= 4 and argv[0] == "--cleanup-watch":
        cleanup_watch(argv[1], argv[2], int(argv[3]))
        return 0
    args = parse_args(argv)
    out = Path(args.out)
    if out.exists():
        print(f"run dir already exists: {out}", file=sys.stderr)
        return 2
    out.mkdir(parents=True)
    check = PixelQuietCheck(args)

    def on_signal(signum, frame):
        if check.cleanup_running:
            return
        raise TestAbort(f"signal_{signum}")

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        try:
            signal.signal(sig, on_signal)
        except Exception:
            pass

    status = "pass"
    abort_reason = None
    cleanup = None
    try:
        check.log("preconditions: checking device")
        state = check.adb("get-state").strip()
        if "device" not in state:
            raise Refused(f"device {args.serial} not ready: {state}")
        check.prestate = check.check_preconditions()
        (out / "prestate.json").write_text(json.dumps(check.prestate, indent=2) + "\n")
        # Watchdog for forced kill (SIGKILL) or a crash during cleanup.
        check.watchdog = subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--cleanup-watch",
             args.serial, str(out), str(os.getpid())],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        check.setup()
        check.run_tests()
        check.log("all messages completed")
    except Refused as e:
        status = "refused"
        abort_reason = str(e)
        check.log(f"REFUSED: {e}")
        check.write_outputs(status, abort_reason, None)
        return 2
    except TestAbort as e:
        status = "aborted"
        abort_reason = str(e)
        check.log(f"ABORTED: {e}")
    except Exception as e:
        status = "error"
        abort_reason = f"{type(e).__name__}: {e}"
        check.log(f"ERROR: {abort_reason}")
        check.log(traceback.format_exc())
    finally:
        if (out / "prestate.json").exists():
            try:
                cleanup = check.cleanup()
            except Exception as e:
                check.log(f"cleanup wrapper error: {type(e).__name__}: {e}")
                cleanup = {"ok": False, "error": str(e)}

    tests = [r for r in check.records if r.get("group") in ("quiet", "normal")]
    baselines = [r for r in check.records if r.get("group") == "baseline"]
    hard = [r for r in tests if r.get("hard_findings")]
    quiet = [r for r in tests if r.get("decision_label") == "quiet"]
    allow = [r for r in tests if r.get("decision_label") == "allow"]
    cleanup_ok = bool(cleanup and cleanup.get("ok"))
    complete = len(baselines) == BASELINE_N and len(quiet) == QUIET_N and len(allow) == ALLOW_N
    if status == "pass" and (hard or not complete or not cleanup_ok):
        status = "fail"
        if not complete:
            abort_reason = abort_reason or f"incomplete baselines={len(baselines)} quiet={len(quiet)} normal={len(allow)}"
        if not cleanup_ok:
            abort_reason = abort_reason or "cleanup_failed"
        if hard:
            abort_reason = abort_reason or f"{len(hard)} cases with hard findings"
    check.write_outputs(status, abort_reason, cleanup)
    return 0 if status == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
