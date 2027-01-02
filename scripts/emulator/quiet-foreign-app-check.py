#!/usr/bin/env python3
"""Check that quiet probe v7 leaves a foreign app's notification alone while method C is on.

Emulator check only. Installs quiet-probe v7, quiet-sender and uses the synthetic
notification fixture app, arms method C with quiet=true (hold 5 s, decide 1 s), then posts a
notification from com.redsteadz.notificationfixture. It must stay in the shade, never be
snoozed, and add nothing to the probe's event log. A quiet message from the probe's own
sender is posted first as a control that method C is really muting.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import shlex
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

PROBE_PKG = "com.redsteadz.quietprobe"
SENDER_PKG = "com.redsteadz.quietsender"
FIXTURE_PKG = "com.redsteadz.notificationfixture"
PROBE_CTRL = f"{PROBE_PKG}/.ControlReceiver"
SENDER_RCVR = f"{SENDER_PKG}/.QuietSenderReceiver"
FIXTURE_RCVR = f"{FIXTURE_PKG}/.PostNotificationReceiver"
RELAY_PKG = "com.redsteadz.relay"
APK_DIR = Path.home() / ".bloks/relay-emulator/apks"
DEFAULT_PROBE_APK = APK_DIR / "quiet-probe-v7.apk"
DEFAULT_SENDER_APK = APK_DIR / "quiet-sender.apk"
DEFAULT_FIXTURE_APK = APK_DIR / "notification-fixture.apk"
CONTROL_ID = 7101
FIXTURE_ID = 8803
OBSERVE_S = 8.0
POLL_S = 0.3


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


class Check:
    def __init__(self, args):
        self.serial = args.serial
        self.args = args
        self.out = Path(args.out)
        self.run_log = open(self.out / "run.log", "a", buffering=1)
        self.checks = []
        self.samples = []
        self.started = time.monotonic()
        self.probe_apk = args.probe_apk
        self.sender_apk = args.sender_apk
        self.fixture_apk = args.fixture_apk

    def log(self, msg: str):
        line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        self.run_log.write(line + "\n")

    def sh(self, cmd: str, timeout: int = 20) -> str:
        p = subprocess.run(
            ["adb", "-s", self.serial, "shell", cmd],
            capture_output=True,
            timeout=timeout,
        )
        return p.stdout.decode("utf-8", "replace")

    def sh_q(self, cmd: str, timeout: int = 20) -> str:
        return self.sh(cmd, timeout=timeout).strip()

    def adb(self, *args, timeout: int = 60) -> str:
        p = subprocess.run(
            ["adb", "-s", self.serial, *args],
            capture_output=True,
            timeout=timeout,
        )
        return p.stdout.decode("utf-8", "replace")

    def check(self, name: str, ok: bool, detail: str = ""):
        self.checks.append({"name": name, "ok": bool(ok), "detail": detail})
        self.log(f"{'PASS' if ok else 'FAIL'} {name}{(': ' + detail) if detail else ''}")

    # ---------- device reads ----------
    def probe_events(self):
        out = self.sh(f"run-as {PROBE_PKG} cat files/events.log 2>/dev/null")
        return [line.strip() for line in out.splitlines() if line.strip().startswith("event=")]

    def probe_event_lines(self, events, code):
        needle = f"id={code} "
        return [line for line in events if needle in line]

    def notification_state(self, key: str):
        cmd = (
            "dumpsys notification 2>/dev/null | awk -v k=" + shlex.quote(key) + " '"
            "/Pending snoozed notifications/{pending=1} "
            "index($0,k)>0 { if (pending) snz=1; else active=1 } "
            "END { print \"active=\" active+0; print \"snoozed=\" snz+0 }'"
        )
        out = self.sh(cmd, timeout=15)
        active = re.search(r"active=(\d)", out)
        snoozed = re.search(r"snoozed=(\d)", out)
        return {
            "active": bool(active and active.group(1) == "1"),
            "snoozed": bool(snoozed and snoozed.group(1) == "1"),
        }

    def list_test_packages(self) -> str:
        return self.sh(
            "pm list packages 2>/dev/null "
            "| grep -E '^package:com\\.redsteadz\\.(quietprobe|quietsender)$'"
        ).strip()

    def test_listeners(self) -> str:
        return self.sh(
            "settings get secure enabled_notification_listeners 2>/dev/null "
            "| tr ':' '\\n' | grep -E 'com\\.redsteadz\\.(quietprobe|quietsender)'"
        ).strip()

    def relay_listeners(self) -> str:
        return self.sh(
            "settings get secure enabled_notification_listeners 2>/dev/null "
            "| tr ':' '\\n' | grep -F 'com.redsteadz.relay'"
        ).strip()

    def listener_hints(self):
        out = self.sh(
            "dumpsys notification 2>/dev/null "
            "| grep -m1 -E 'mListenerHints:[[:space:]]*[0-9]+'"
        )
        m = re.search(r"mListenerHints:\s*(\d+)", out)
        return int(m.group(1)) if m else None

    # ---------- actions ----------
    def probe_reset(self):
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.RESET --ez clear_events true "
            ">/dev/null 2>&1"
        )

    def clear_notifications(self):
        self.sh(
            f"am broadcast -a {FIXTURE_PKG}.CLEAR -n {FIXTURE_RCVR} >/dev/null 2>&1"
        )
        self.sh(
            f"am broadcast -a {SENDER_PKG}.CLEAR -n {SENDER_RCVR} >/dev/null 2>&1"
        )
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.CLEAR_NOTIFICATIONS >/dev/null 2>&1"
        )

    def post_fixture(self, title: str, text: str):
        b64 = lambda s: base64.b64encode(s.encode()).decode()
        self.sh(
            f"am broadcast -a {FIXTURE_PKG}.POST -n {FIXTURE_RCVR} "
            f"--ei id {FIXTURE_ID} --es titleB64 {shlex.quote(b64(title))} "
            f"--es textB64 {shlex.quote(b64(text))} >/dev/null 2>&1"
        )

    def post_sender(self, code: int, title: str, text: str):
        self.sh(
            f"am broadcast -a {SENDER_PKG}.POST -n {SENDER_RCVR} "
            f"--es channel message_high --ei id {code} "
            f"--es title {shlex.quote(title)} --es text {shlex.quote(text)} >/dev/null 2>&1"
        )

    # ---------- run ----------
    def run(self):
        self.log("installing probe v7, sender and fixture")
        for label, apk in (
            ("probe", self.probe_apk),
            ("sender", self.sender_apk),
            ("fixture", self.fixture_apk),
        ):
            if not apk.exists():
                raise RuntimeError(f"{label} apk not found: {apk}")
            out = self.adb("install", "-r", str(apk), timeout=120)
            if "Success" not in out:
                raise RuntimeError(f"install {label} failed: {out.strip()}")
        for pkg in (PROBE_PKG, SENDER_PKG, FIXTURE_PKG):
            self.sh(f"pm grant {pkg} android.permission.POST_NOTIFICATIONS >/dev/null 2>&1")
        self.sh(
            f"cmd appops set {PROBE_PKG} RECEIVE_SENSITIVE_NOTIFICATIONS default >/dev/null 2>&1"
        )
        self.relay_before = self.relay_listeners()
        self.sh(
            f"cmd notification allow_listener {PROBE_PKG}/.ProbeListenerService >/dev/null 2>&1"
        )
        self.sh(f"am start -W -n {PROBE_PKG}/.MainActivity >/dev/null 2>&1", timeout=20)
        connected = False
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            evs = self.probe_events()
            if any(e.startswith("event=listener_connected") or e.startswith("event=service_created")
                   for e in evs):
                connected = True
                break
            time.sleep(0.2)
        self.check("probe_listener_connected", connected)
        self.probe_reset()
        deadline = time.monotonic() + 4.0
        cleared = False
        while time.monotonic() < deadline:
            if any(e.startswith("event=events_cleared") for e in self.probe_events()):
                cleared = True
                break
            time.sleep(0.2)
        self.check("probe_events_cleared", cleared)
        self.clear_notifications()
        time.sleep(0.5)

        # Arm method C with quiet=true.
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.CONTROL "
            "--ez method_a false --ez method_b false --ez method_c true --ez quiet true "
            "--es hold 5 --es decide 1 >/dev/null 2>&1"
        )
        applied = None
        quiet_default = None
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            events = self.probe_events()
            applied = next(
                (e for e in events
                 if e.startswith("event=method_a") and "enabled=true" in e
                 and "applied=true" in e and "methodC=true" in e),
                None,
            )
            quiet_default = next(
                (e for e in reversed(events)
                 if e.startswith("event=decision_default") and "quiet=true" in e),
                None,
            )
            if applied and quiet_default:
                break
            time.sleep(0.2)
        self.check("method_c_applied", applied is not None, applied or "no method_a event")
        self.check("quiet_true_armed", quiet_default is not None, quiet_default or "no decision_default")

        # Control: a quiet message from the probe's own sender must be muted/decided quiet.
        self.post_sender(CONTROL_ID, "ForeignControl", "controlbody")
        control_deadline = time.monotonic() + 4.0
        control_events = []
        while time.monotonic() < control_deadline:
            events = self.probe_events()
            control_events = self.probe_event_lines(events, CONTROL_ID)
            if any("event=mute" in e or "event=returned" in e for e in control_events):
                break
            time.sleep(0.2)
        controls_quiet = any("decision=quiet" in e for e in control_events)
        controls_ring = any("event=ring" in e for e in control_events)
        control_state = self.notification_state(f"{SENDER_PKG}|{CONTROL_ID}|")
        self.check(
            "control_sender_quiet_decision",
            controls_quiet and not controls_ring,
            f"events={len(control_events)} quiet_decision={controls_quiet} ring={controls_ring}",
        )
        self.check(
            "control_sender_cancelled_from_shade",
            not control_state["active"],
            json.dumps(control_state),
        )
        time.sleep(0.5)

        events_before = self.probe_events()
        before_count = len(events_before)
        self.log(f"probe events before foreign post: {before_count}")

        fixture_key = f"{FIXTURE_PKG}|{FIXTURE_ID}|"
        self.post_fixture("ForeignQuietCheck", "foreign app quiet check body")
        post_at = time.monotonic()
        active_seen = False
        first_seen_s = None
        absent_after_seen = 0
        snoozed_samples = 0
        active_samples = 0
        samples = []
        while time.monotonic() - post_at < OBSERVE_S:
            elapsed = round(time.monotonic() - post_at, 2)
            st = self.notification_state(fixture_key)
            samples.append({"t_s": elapsed, **st})
            if st["snoozed"]:
                snoozed_samples += 1
            if st["active"]:
                active_samples += 1
                if not active_seen:
                    active_seen = True
                    first_seen_s = elapsed
            elif active_seen:
                absent_after_seen += 1
            time.sleep(POLL_S)
        final_state = self.notification_state(fixture_key)
        events_after = self.probe_events()
        after_count = len(events_after)
        foreign_events = [
            e for e in events_after
            if FIXTURE_PKG in e or f"id={FIXTURE_ID} " in e or "ForeignQuietCheck" in e
        ]
        self.log(
            f"fixture observation: first_seen={first_seen_s}s active_samples={active_samples}/"
            f"{len(samples)} absent_after_seen={absent_after_seen} snoozed_samples={snoozed_samples} "
            f"final={final_state}; probe events {before_count}->{after_count} "
            f"foreign_events={len(foreign_events)}"
        )
        self.samples = samples
        self.check(
            "fixture_posted_in_shade",
            active_seen and first_seen_s is not None and first_seen_s <= 2.0,
            f"first_seen_s={first_seen_s}",
        )
        self.check(
            "fixture_stayed_in_shade",
            active_seen and absent_after_seen == 0 and final_state["active"],
            f"absent_after_seen={absent_after_seen} final_active={final_state['active']} "
            f"active_samples={active_samples}/{len(samples)}",
        )
        self.check(
            "fixture_never_snoozed",
            snoozed_samples == 0 and not final_state["snoozed"],
            f"snoozed_samples={snoozed_samples} final_snoozed={final_state['snoozed']}",
        )
        self.check(
            "probe_log_unchanged",
            before_count == after_count,
            f"{before_count}->{after_count}",
        )
        self.check(
            "probe_log_has_no_foreign_entries",
            len(foreign_events) == 0,
            f"{len(foreign_events)} matching lines",
        )
        (self.out / "probe-events-before.log").write_text("\n".join(events_before) + "\n")
        (self.out / "probe-events-after.log").write_text("\n".join(events_after) + "\n")
        (self.out / "fixture-samples.json").write_text(json.dumps(samples, indent=2) + "\n")

    def cleanup(self):
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.RESET --include-stopped-packages "
            ">/dev/null 2>&1"
        )
        self.clear_notifications()
        self.sh(
            f"cmd notification disallow_listener {PROBE_PKG}/.ProbeListenerService >/dev/null 2>&1"
        )
        for pkg in (PROBE_PKG, SENDER_PKG):
            self.adb("uninstall", pkg, timeout=30)
        for _ in range(12):
            if self.listener_hints() == 0:
                break
            time.sleep(0.5)
        hints = self.listener_hints()
        installed = self.list_test_packages()
        listeners = self.test_listeners()
        relay_after = self.relay_listeners()
        result = {
            "apps_removed": installed == "",
            "listener_hints": hints,
            "test_listeners": listeners,
            "relay_listener_unchanged": relay_after == getattr(self, "relay_before", relay_after),
            "ok": bool(
                installed == ""
                and hints == 0
                and not listeners
                and relay_after == getattr(self, "relay_before", relay_after)
            ),
        }
        self.check("cleanup", result["ok"], json.dumps(result))
        return result


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--serial", default="emulator-5554")
    p.add_argument("--out", required=True)
    p.add_argument("--probe-apk", type=Path, default=DEFAULT_PROBE_APK)
    p.add_argument("--sender-apk", type=Path, default=DEFAULT_SENDER_APK)
    p.add_argument("--fixture-apk", type=Path, default=DEFAULT_FIXTURE_APK)
    args = p.parse_args()
    out = Path(args.out)
    if out.exists():
        print(f"run dir already exists: {out}", file=sys.stderr)
        return 2
    out.mkdir(parents=True)
    c = Check(args)
    status = "pass"
    error = None
    cleanup = None
    try:
        c.run()
    except Exception as e:
        status = "error"
        error = f"{type(e).__name__}: {e}"
        c.log(f"ERROR: {error}")
    finally:
        try:
            cleanup = c.cleanup()
        except Exception as e:
            status = "error"
            error = error or f"cleanup {type(e).__name__}: {e}"
            c.log(f"cleanup error: {e}")
    failed = [x["name"] for x in c.checks if not x["ok"]]
    if status == "pass" and failed:
        status = "fail"
    result = {
        "status": status,
        "error": error,
        "probe_apk": {"path": str(args.probe_apk), "sha256": sha256(args.probe_apk)},
        "checks": c.checks,
        "cleanup": cleanup,
        "samples": c.samples,
        "elapsed_s": round(time.monotonic() - c.started, 1),
    }
    (out / "results.json").write_text(json.dumps(result, indent=2) + "\n")
    lines = [
        "# Quiet probe v7 foreign-app check (method C, quiet on)",
        "",
        f"Status: **{status}**" + (f" ({error})" if error else ""),
        "",
        f"Probe sha256 `{result['probe_apk']['sha256']}`; "
        f"elapsed {result['elapsed_s']} s.",
        "",
        "Method C and quiet=true were armed, then a notification from "
        "com.redsteadz.notificationfixture was posted and observed for 8 seconds.",
        "",
        "## Checks",
        "",
    ]
    for item in c.checks:
        lines.append(
            f"- {'PASS' if item['ok'] else 'FAIL'} {item['name']}"
            + (f": {item['detail']}" if item["detail"] else "")
        )
    if cleanup is not None:
        lines.extend(["", "## Cleanup", "", f"- {json.dumps(cleanup, sort_keys=True)}"])
    (out / "SUMMARY.md").write_text("\n".join(lines) + "\n")
    c.log(f"RESULT {status} checks={len(c.checks)} failed={len(failed)}")
    c.run_log.close()
    return 0 if status == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
