#!/usr/bin/env python3
"""Screen-off arrival->sorted timing on the Relay emulator (cc6a730+).

Assumes the APK is installed and seeded by inbox-check.py --groups timing-seed: Relay has a
deterministic SORTWAKE text rule (body contains SORTWAKE -> Deliveries) registered, all apps on,
and the quiet-sender app is installed with POST_NOTIFICATIONS. For each case the script forces
Relay stopped, puts the screen off, sets the permission (battery whitelist) and state (normal,
forced Doze, or rare standby bucket), posts quiet-sender messages one at a time, and measures
from the sender's post wallMs to the deterministic classification created_at timestamp.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

PACKAGE = "com.redsteadz.relay"
SENDER_PKG = "com.redsteadz.quietsender"
SENDER_RCVR = f"{SENDER_PKG}/.QuietSenderReceiver"
DEFAULT_SERIAL = "emulator-5554"


def parse_iso_ms(value: str) -> int | None:
    value = (value or "").strip()
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


class Device:
    def __init__(self, serial: str):
        self.serial = serial

    def adb(self, *args, timeout: int = 30) -> str:
        p = subprocess.run(
            ["adb", "-s", self.serial, *args], capture_output=True, timeout=timeout
        )
        return p.stdout.decode("utf-8", "replace")

    def sh(self, cmd: str, timeout: int = 30) -> str:
        p = subprocess.run(
            ["adb", "-s", self.serial, "shell", cmd], capture_output=True, timeout=timeout
        )
        return p.stdout.decode("utf-8", "replace")

    def sh_q(self, cmd: str, timeout: int = 30) -> str:
        return self.sh(cmd, timeout=timeout).strip()

    def sql(self, db_path: str, sql: str, timeout: int = 20) -> str:
        # The local-only release-style APK is not debuggable. Copy the database and its WAL to
        # scratch as the rooted emulator shell and read the copy; never open the live DB directly.
        absolute = f"/data/data/{PACKAGE}/{db_path}"
        scratch = "/data/local/tmp/orion-timing-db"
        quoted_sql = shlex.quote(sql.strip())
        cmd = (
            f"rm -rf {scratch} && mkdir -p {scratch} && cp '{absolute}' {scratch}/db; "
            f"[ -f '{absolute}-wal' ] && cp '{absolute}-wal' {scratch}/db-wal || true; "
            f"[ -f '{absolute}-shm' ] && cp '{absolute}-shm' {scratch}/db-shm || true; "
            f"[ -f '{absolute}-journal' ] && cp '{absolute}-journal' {scratch}/db-journal || true; "
            f"rc=0; sqlite3 {scratch}/db {quoted_sql} || rc=$?; rm -rf {scratch}; exit $rc"
        )
        p = subprocess.run(
            ["adb", "-s", self.serial, "shell", cmd],
            text=True,
            capture_output=True,
            timeout=timeout,
        )
        if p.returncode != 0:
            raise RuntimeError(f"sqlite3 {db_path} failed: {p.stderr.strip() or p.stdout.strip()}")
        return p.stdout.replace("\r", "")


class Timing:
    def __init__(self, args):
        self.args = args
        self.d = Device(args.serial)
        self.out = Path(args.out)
        self.out.mkdir(parents=True, exist_ok=False)
        self.log_file = open(self.out / "run.log", "a", buffering=1)
        self.base_id = 50000 + (int(time.time() * 1000) % 400000)
        self.seq = 0
        self.run_tag = self.letters(int(time.time()) % 100000)
        self.records = []
        self.original_stay_on = None
        self.year = int(self.d.sh_q("date +%Y") or "2027")

    @staticmethod
    def letters(value: int) -> str:
        """Letter-only token so Android's sensitive-notification redaction cannot trigger."""
        n = max(0, int(value))
        out = ""
        while True:
            out = chr(ord("a") + (n % 26)) + out
            n = n // 26 - 1
            if n < 0:
                break
        return out

    def log(self, msg: str):
        line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        self.log_file.write(line + "\n")

    def screen_state(self) -> str:
        out = self.d.sh("dumpsys power 2>/dev/null | grep -m1 -E 'mWakefulness='")
        m = re.search(r"mWakefulness=(\w+)", out)
        return m.group(1) if m else "unknown"

    def screen_off(self):
        self.d.sh("input keyevent KEYCODE_SLEEP >/dev/null 2>&1")
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            if self.screen_state() == "Asleep":
                return
            time.sleep(0.3)
        raise RuntimeError(f"screen did not turn off: mWakefulness={self.screen_state()}")

    def screen_on(self):
        self.d.sh("input keyevent KEYCODE_WAKEUP >/dev/null 2>&1")
        time.sleep(0.3)
        self.d.sh("wm dismiss-keyguard >/dev/null 2>&1")
        time.sleep(0.3)

    def battery_exempt(self) -> bool:
        out = self.d.sh("dumpsys deviceidle whitelist 2>/dev/null | grep -c com.redsteadz.relay")
        try:
            return int(out.strip()) > 0
        except ValueError:
            return "com.redsteadz.relay" in out

    def set_battery_exempt(self, enabled: bool):
        sign = "+" if enabled else "-"
        self.d.sh(f"dumpsys deviceidle whitelist {sign}com.redsteadz.relay >/dev/null 2>&1")
        time.sleep(0.4)

    def battery_state(self) -> dict[str, str]:
        out = self.d.sh("dumpsys battery 2>/dev/null")
        fields: dict[str, str] = {}
        for raw in out.splitlines():
            line = raw.strip()
            if not line or line.endswith(":") or ":" not in line:
                continue
            key, _, value = line.partition(":")
            key = key.strip().lower().replace(" ", "_")
            if key in {
                "ac_powered",
                "usb_powered",
                "wireless_powered",
                "dock_powered",
                "status",
                "health",
                "present",
                "level",
                "scale",
                "voltage",
                "temperature",
                "charge_counter",
                "technology",
            }:
                fields[key] = value.strip()
        return fields

    @staticmethod
    def battery_power_summary(state: dict[str, str]) -> str:
        return (
            f"ac={state.get('ac_powered')} usb={state.get('usb_powered')} "
            f"wireless={state.get('wireless_powered')} status={state.get('status')} "
            f"level={state.get('level')} temp={state.get('temperature')}"
        )

    @staticmethod
    def battery_unplugged(state: dict[str, str]) -> bool:
        return all(
            state.get(key, "false").lower() == "false"
            for key in ("ac_powered", "usb_powered", "wireless_powered")
        )

    def battery_unplug(self) -> dict[str, str]:
        self.d.sh("dumpsys battery unplug >/dev/null 2>&1")
        time.sleep(0.4)
        state = self.battery_state()
        self.log(f"battery unplugged: {self.battery_power_summary(state)}")
        return state

    def battery_reset(self) -> dict[str, str]:
        self.d.sh("dumpsys battery reset >/dev/null 2>&1")
        time.sleep(0.4)
        state = self.battery_state()
        self.log(f"battery reset: {self.battery_power_summary(state)}")
        return state

    def standby_bucket(self) -> str:
        out = self.d.sh_q(
            "am get-standby-bucket com.redsteadz.relay 2>/dev/null "
            "|| cmd jobscheduler get-standby-bucket com.redsteadz.relay 2>/dev/null"
        )
        return out

    def set_bucket(self, bucket: str):
        out = self.d.sh(
            f"am set-standby-bucket --force com.redsteadz.relay {bucket} 2>&1 "
            f"|| am set-standby-bucket com.redsteadz.relay {bucket} 2>&1 "
            f"|| cmd jobscheduler set-standby-bucket com.redsteadz.relay {bucket} 2>&1"
        )
        time.sleep(0.4)
        return out.strip()

    def doze_state(self) -> str:
        out = self.d.sh("dumpsys deviceidle 2>/dev/null | grep -E 'mState=|mLightState=' | head -2")
        return " ".join(out.split())

    def force_idle(self):
        self.d.sh("dumpsys deviceidle force-idle >/dev/null 2>&1")
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            state = self.doze_state()
            if "IDLE" in state:
                return state
            time.sleep(0.4)
        return self.doze_state()

    def unforce_idle(self):
        self.d.sh("dumpsys deviceidle unforce >/dev/null 2>&1")
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if "IDLE" not in self.doze_state():
                return
            time.sleep(0.4)
        self.d.sh("dumpsys deviceidle unforce >/dev/null 2>&1")
        time.sleep(0.6)

    def stop_relay(self):
        self.d.sh(f"am force-stop {PACKAGE} >/dev/null 2>&1")
        deadline = time.monotonic() + 4.0
        pid = self.d.sh_q(f"pidof {PACKAGE}")
        while pid and time.monotonic() < deadline:
            time.sleep(0.2)
            pid = self.d.sh_q(f"pidof {PACKAGE}")
        top = self.d.sh_q(
            "dumpsys activity activities 2>/dev/null | grep -m1 -E 'mResumedActivity|topResumedActivity'"
        )
        return pid, top

    def sender_clear(self):
        self.d.sh(
            f"am broadcast -a {SENDER_PKG}.CLEAR -n {SENDER_RCVR} >/dev/null 2>&1"
        )

    def next_id(self) -> int:
        self.seq += 1
        return self.base_id + self.seq

    def post(self, nid: int, title: str, text: str) -> int:
        self.d.sh(
            f"am broadcast -a {SENDER_PKG}.POST -n {SENDER_RCVR} "
            f"--es channel message_high --ei id {nid} "
            f"--es title {shlex.quote(title)} --es text {shlex.quote(text)} >/dev/null 2>&1"
        )
        deadline = time.monotonic() + 2.5
        while time.monotonic() < deadline:
            out = self.d.sh(
                "logcat -d -v time -b main -s QuietSender 2>/dev/null "
                f"| grep -F 'post id={nid} ' | tail -1"
            )
            if f"post id={nid} " in out:
                m = re.search(r"wallMs=(\d+) elapsedMs=(\d+)", out)
                if m:
                    return int(m.group(1))
            time.sleep(0.08)
        raise RuntimeError(f"sender post log for id {nid} not found")

    def lookup(self, title: str):
        escaped = title.replace("'", "''")
        sql = (
            "SELECT COALESCE(si.occurred_at,'') || '|' || COALESCE(si.captured_at,'') || '|' || "
            "COALESCE(si.created_at,'') || '|' || COALESCE(c.created_at,'') || '|' || "
            "COALESCE(cat.slug,'') || '|' || COALESCE(c.method,'') "
            "FROM source_items si "
            "LEFT JOIN classifications c ON c.source_item_id = si.id AND c.superseded_at IS NULL "
            "LEFT JOIN categories cat ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            f"WHERE si.application_id = '{SENDER_PKG}' AND si.subject = '{escaped}' "
            "ORDER BY si.created_at DESC LIMIT 1;\n"
        )
        out = self.d.sql("files/SQLite/relay-local.db", sql).strip()
        if not out:
            return None
        parts = out.split("|")
        while len(parts) < 6:
            parts.append("")
        return {
            "occurred_at": parts[0] or None,
            "captured_at": parts[1] or None,
            "item_created_at": parts[2] or None,
            "classification_created_at": parts[3] or None,
            "category_slug": parts[4] or None,
            "classification_method": parts[5] or None,
        }

    def wait_sorted(self, title: str, timeout: float):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            last = self.lookup(title)
            if last and last["classification_created_at"] and last["category_slug"] == "delivery":
                return last, True
            time.sleep(0.25)
        return last, False

    def preconditions(self):
        self.d.sh(f"pm grant {PACKAGE} android.permission.POST_NOTIFICATIONS >/dev/null 2>&1")
        self.d.sh(f"pm grant {SENDER_PKG} android.permission.POST_NOTIFICATIONS >/dev/null 2>&1")
        install = self.d.sh_q(f"pm path {SENDER_PKG}")
        if "package:" not in install:
            raise RuntimeError("quiet-sender is not installed; run the wrapper seed")
        self.original_stay_on = self.d.sh_q("settings get global stay_on_while_plugged_in")
        self.original_exempt = self.battery_exempt()
        self.d.sh("settings put global stay_on_while_plugged_in 0 >/dev/null 2>&1")
        self.screen_on()
        self.battery_unplug()
        battery = self.battery_state()
        if not self.battery_unplugged(battery):
            raise RuntimeError(
                f"battery did not unplug before timing: {self.battery_power_summary(battery)}"
            )
        self.log(f"preconditions: stay_on_was={self.original_stay_on}; seed group verified waiting task")

    def restore(self):
        try:
            self.unforce_idle()
            self.set_bucket("active")
            if hasattr(self, "original_exempt"):
                self.set_battery_exempt(self.original_exempt)
            self.sender_clear()
            self.screen_on()
            if self.original_stay_on is not None:
                self.d.sh(
                    f"settings put global stay_on_while_plugged_in {self.original_stay_on} >/dev/null 2>&1"
                )
        except Exception as e:
            self.log(f"restore error: {type(e).__name__}: {e}")
        try:
            self.battery_reset()
        except Exception as e:
            self.log(f"battery reset error: {type(e).__name__}: {e}")

    def run_case(self, state: str, permission: str):
        case = f"{state}-{permission}"
        self.log(f"=== case {case}: state={state} permission={permission} ===")
        self.screen_on()
        self.unforce_idle()
        self.set_bucket("active")
        self.set_battery_exempt(permission == "on")
        self.screen_off()
        if state == "rare":
            for _ in range(3 if permission == "off" else 1):
                self.set_bucket("rare")
                time.sleep(0.4)
                if self.standby_bucket() == "40":
                    break
        elif state == "doze":
            self.set_bucket("active")
        else:
            self.set_bucket("active")
        if state == "doze":
            self.force_idle()
        battery = self.battery_state()
        state_info = {
            "permission": permission,
            "battery_exempt": self.battery_exempt(),
            "bucket": self.standby_bucket(),
            "doze": self.doze_state(),
            "screen": self.screen_state(),
            "battery_power_state": self.battery_power_summary(battery),
            "battery": battery,
        }
        self.log(f"case {case} state: {state_info}")
        if state_info["screen"] != "Asleep":
            raise RuntimeError(f"screen turned back on before case {case}: {state_info}")
        if (permission == "on") != state_info["battery_exempt"]:
            raise RuntimeError(f"battery exemption mismatch for {case}: {state_info}")
        if not self.battery_unplugged(battery):
            raise RuntimeError(f"battery is powered for {case}: {state_info['battery_power_state']}")
        if state == "doze" and "IDLE" not in state_info["doze"]:
            raise RuntimeError(f"Doze did not reach IDLE for {case}: {state_info}")
        if state != "doze" and "IDLE" in state_info["doze"]:
            raise RuntimeError(f"non-Doze case {case} stayed in Doze IDLE: {state_info}")
        self.records.append({"group": "case-start", "case": case, **state_info})
        rows = []
        for i in range(1, self.args.messages + 1):
            # Re-assert the environment before each arrival. Force-stop can reset the standby
            # bucket, so stop Relay first and then restore the bucket/Doze state.
            if self.screen_state() != "Asleep":
                self.screen_off()
            pid, top = self.stop_relay()
            if state == "doze" and "IDLE" not in self.doze_state():
                self.force_idle()
            if state == "rare":
                for _ in range(5 if permission == "off" else 1):
                    self.set_bucket("rare")
                    time.sleep(0.4)
                    if self.standby_bucket() == "40":
                        time.sleep(0.4)
                        if self.standby_bucket() == "40":
                            break
            bucket_before = self.standby_bucket()
            doze_before = self.doze_state()
            screen_before = self.screen_state()
            battery_before = self.battery_state()
            if not self.battery_unplugged(battery_before):
                raise RuntimeError(
                    f"battery became powered before {case} rep {i}: "
                    f"{self.battery_power_summary(battery_before)}"
                )
            self.sender_clear()
            nid = self.next_id()
            word = self.letters(self.seq)
            title = f"SORTWAKE timing {self.run_tag} {word}"
            text = f"SORTWAKE timing message {self.run_tag} {word}"
            post_wall = self.post(nid, title, text)
            meta, sorted_ok = self.wait_sorted(title, self.args.timeout)
            now_wall = int(time.time() * 1000)
            rec = {
                "group": "message",
                "case": case,
                "state": state,
                "permission": permission,
                "rep": i,
                "id": nid,
                "title": title,
                "post_wall_ms": post_wall,
                "sorted": sorted_ok,
                "classification": meta,
                "relay_pid_before": pid,
                "relay_top_before": top,
                "bucket_before_post": bucket_before,
                "doze_before_post": doze_before,
                "screen_before_post": screen_before,
                "bucket_now": self.standby_bucket(),
                "doze_now": self.doze_state(),
                "screen_now": self.screen_state(),
                "battery_power_state": self.battery_power_summary(battery_before),
                "battery": battery_before,
            }
            if meta and meta.get("classification_created_at"):
                sorted_ms = parse_iso_ms(meta["classification_created_at"])
                if sorted_ms is not None:
                    rec["arrival_to_sorted_ms"] = sorted_ms - post_wall
            for key, field in (
                ("arrival_to_captured_ms", "captured_at"),
                ("arrival_to_item_ms", "item_created_at"),
                ("arrival_to_occurred_ms", "occurred_at"),
            ):
                t = parse_iso_ms(meta.get(field, "")) if meta else None
                if t is not None:
                    rec[key] = t - post_wall
            rows.append(rec)
            self.records.append(rec)
            elapsed = rec.get("arrival_to_sorted_ms")
            self.log(
                f"{case} {i}/{self.args.messages}: sorted={sorted_ok} "
                f"arrival_to_sorted_ms={elapsed} "
                f"arrival_to_captured_ms={rec.get('arrival_to_captured_ms')} "
                f"category={meta.get('category_slug') if meta else None} "
                f"power={self.battery_power_summary(battery_before)} "
                f"relay_pid_before={pid!r} top_ok={'redsteadz.relay' not in top}"
            )
            if not sorted_ok:
                self.log(f"  timeout after {self.args.timeout}s; last={meta}")
            self.sender_clear()
            time.sleep(0.2)
        self.log(f"case {case} done")

    def write_outputs(self):
        out = {
            "started": datetime.now(timezone.utc).isoformat(),
            "serial": self.args.serial,
            "messages": self.args.messages,
            "timeout_s": self.args.timeout,
            "records": self.records,
        }
        (self.out / "results.json").write_text(json.dumps(out, indent=2) + "\n")
        lines = [
            "# Screen-off arrival to sorted timing (Relay closed)",
            "",
            f"Device: {self.args.serial}. Messages per case: {self.args.messages}. "
            f"Per-message wait timeout: {self.args.timeout} s. "
            "SORTWAKE deterministic text rule -> Deliveries. Arrival is quiet-sender's pre-notify "
            "wallMs; sorted is classifications.created_at for that unique title. "
            "Battery unplugged for the whole run (`dumpsys battery unplug`) and reset afterwards; "
            "power state is logged for every message in results.json.",
            "",
        ]
        cases = []
        for rec in self.records:
            if rec.get("group") == "case-start":
                cases.append(rec["case"])
        for case in cases:
            rows = [r for r in self.records if r.get("group") == "message" and r.get("case") == case]
            start = next(r for r in self.records if r.get("group") == "case-start" and r["case"] == case)
            vals = [r["arrival_to_sorted_ms"] for r in rows if r.get("arrival_to_sorted_ms") is not None]
            timeouts = [r for r in rows if not r.get("sorted")]
            lines.append(f"## {case}")
            lines.append("")
            lines.append(
                f"- Setup: permission={start.get('permission')} exempt={start.get('battery_exempt')} "
                f"bucket={start.get('bucket')!r} doze={start.get('doze')!r} screen={start.get('screen')} "
                f"power={start.get('battery_power_state')}"
            )
            if vals:
                lines.append(
                    f"- Sorted {len(vals)}/{len(rows)}: min={min(vals)} ms median={statistics.median(vals)} ms "
                    f"mean={sum(vals)/len(vals):.1f} ms worst={max(vals)} ms"
                )
            else:
                lines.append(f"- Sorted 0/{len(rows)}")
            if timeouts:
                lines.append(
                    f"- Timeouts {len(timeouts)}/{len(rows)} (> {self.args.timeout} s): "
                    + ", ".join(f"rep {r['rep']}" for r in timeouts)
                )
            lines.append("")
        (self.out / "SUMMARY.md").write_text("\n".join(lines) + "\n")


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--serial", default=DEFAULT_SERIAL)
    p.add_argument("--out", required=True)
    p.add_argument("--messages", type=int, default=20)
    p.add_argument("--timeout", type=float, default=90)
    p.add_argument("--states", default="normal,doze,rare")
    p.add_argument("--permissions", default="off,on")
    args = p.parse_args(argv)
    timing = Timing(args)
    try:
        timing.preconditions()
        for permission in [x.strip() for x in args.permissions.split(",") if x.strip()]:
            for state in [x.strip() for x in args.states.split(",") if x.strip()]:
                timing.run_case(state, permission)
    finally:
        timing.restore()
        timing.write_outputs()
        timing.log_file.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
