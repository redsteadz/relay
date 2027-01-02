#!/usr/bin/env python3
"""Drive synthetic inbox cases on the Android emulator and record evidence.

The wrapper scripts/emulator/inbox-check.sh starts the emulator and Metro, installs the APK and
the notification fixture, then calls this script. Every check below is synthetic and uses the
real notification listener, the real encrypted capture archive and the real inbox UI.

Run from a checkout whose JavaScript Metro serves. Output goes to --out: checks.log, RESULT and,
on a failure or a startup miss, a screenshot, UI tree, filtered logcat, full logcat, crash buffer
and activity exit-info. Any new Relay crash entry seen in the crash buffer is logged as CRASH.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

SERIAL = os.environ.get("RELAY_ANDROID_SERIAL", "emulator-5554")
PACKAGE = os.environ.get("RELAY_APP_PACKAGE", "com.redsteadz.relay")
FIXTURE_PACKAGE = os.environ.get("RELAY_FIXTURE_PACKAGE", "com.redsteadz.notificationfixture")
TENANT = os.environ.get(
    "RELAY_SYNTHETIC_TENANT", "relay-synthetic-local-development-notification-capture"
)
METRO_PORT = os.environ.get("RELAY_METRO_PORT", "8088")
FIXTURE_LABEL = "Relay Notification Fixture"
KARACHI = timezone(timedelta(hours=5))
SECOND_PROFILE = "relay-synthetic-second-profile"
SECOND_PROFILE_ARCHIVE_ID = "orion-second-profile-archive"
DARK_BENTO = {
    "canvas": "#05131C",
    "surface": "#0C222E",
    "surfaceSoft": "#163543",
    "ink": "#F0FBF9",
    "muted": "#A9C9D1",
    "blue": "#8FD8FF",
    "blueInk": "#042033",
}
OLD_DARK_BENTO = ("#10333B", "#18444D", "#245A64", "#C2E4E2")
LIGHT_BENTO_CANVAS = "#ECF9F4"
NATIVE_CAPTURE_TABLES = (
    "capture_archive",
    "capture_queue",
    "capture_content",
    "silence_outcome",
    "silence_outcome_history",
)
LOCAL_STORE_TABLES = (
    "source_facts",
    "relay_events",
    "classifications",
    "source_items",
    "categories",
    "filter_rules",
    "hidden_inbox_events",
    "hidden_archive_items",
    "archive_placeholder_sync",
    "ai_disclosures",
)


def local_pkt(year: int, month: int, day: int, hour: int, minute: int, second: int = 0) -> int:
    return int(datetime(year, month, day, hour, minute, second, tzinfo=KARACHI).timestamp())


def _xml_block(xml: str, name: str) -> str:
    match = re.search(r'<set name="' + re.escape(name) + r'">(.*?)</set>', xml, re.S)
    return match.group(1) if match else ""


def parse_bounds(node: ET.Element) -> tuple[int, int, int, int] | None:
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.attrib.get("bounds", ""))
    if not match:
        return None
    return tuple(int(value) for value in match.groups())  # type: ignore[return-value]


class CheckFailure(Exception):
    pass


class InboxRunner:
    def __init__(self, out_dir: Path, device_sh: Path, bundled: bool = False) -> None:
        self.out = out_dir
        self.device_sh = device_sh
        self.bundled = bundled
        self.lines: list[str] = []
        self.failures: list[str] = []
        self.current_group = "setup"
        self.crashes: list[str] = []
        self._screen_size: tuple[int, int] | None = None
        self.out.mkdir(parents=True, exist_ok=True)

    # ---- process and adb helpers -------------------------------------------------------------
    def adb(self, *args: str, timeout: int = 90, stdin: str | None = None) -> str:
        result = subprocess.run(
            ["adb", "-s", SERIAL, *args],
            input=stdin,
            text=True,
            capture_output=True,
            timeout=timeout,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"adb {' '.join(args[:2])} failed ({result.returncode}): "
                f"{result.stderr.strip() or result.stdout.strip()}"
            )
        return result.stdout

    def adb_quiet(self, *args: str, timeout: int = 90) -> str:
        try:
            return self.adb(*args, timeout=timeout)
        except Exception:
            return ""

    def shell(self, command: str, timeout: int = 90) -> str:
        return self.adb("shell", command, timeout=timeout)

    def crash_buffer(self) -> str:
        return self.adb_quiet("logcat", "-d", "-b", "crash", "-v", "threadtime", timeout=60)

    def relay_crash_count(self, crash_buffer: str | None = None) -> int:
        text = self.crash_buffer() if crash_buffer is None else crash_buffer
        return text.count("Process: com.redsteadz.relay")

    def activity_exit_info(self) -> str:
        return self.adb_quiet("shell", f"dumpsys activity exit-info {PACKAGE}", timeout=60)

    def app_sql(self, db_path: str, sql: str) -> str:
        result = subprocess.run(
            ["adb", "-s", SERIAL, "shell", f"run-as {PACKAGE} sqlite3 {db_path}"],
            input=sql,
            text=True,
            capture_output=True,
            timeout=45,
        )
        if result.returncode != 0:
            # Release-signed local-only builds are not debuggable, so run-as is unavailable.
            # Never open the live app database as root: sqlite creates missing files root-owned
            # and can leave journal files the app cannot use. Copy the database and its sidecars
            # to a scratch directory and read the copy instead.
            absolute = db_path if db_path.startswith("/") else f"/data/data/{PACKAGE}/{db_path}"
            exists = self.adb_quiet("shell", f"test -f '{absolute}' && echo yes", timeout=20).strip()
            if exists != "yes":
                return ""
            # Build the copy command explicitly to keep shell quoting simple.
            command = (
                "rm -rf /data/local/tmp/orion-db-query && "
                "mkdir -p /data/local/tmp/orion-db-query && "
                f"cp '{absolute}' /data/local/tmp/orion-db-query/db"
            )
            for suffix in ("-wal", "-shm", "-journal"):
                command += (
                    f"; if [ -f '{absolute}{suffix}' ]; then "
                    f"cp '{absolute}{suffix}' '/data/local/tmp/orion-db-query/db{suffix}'; fi"
                )
            command += (
                "; rc=0; sqlite3 /data/local/tmp/orion-db-query/db || rc=$?; "
                "rm -rf /data/local/tmp/orion-db-query; exit $rc"
            )
            result = subprocess.run(
                ["adb", "-s", SERIAL, "shell", command],
                input=sql,
                text=True,
                capture_output=True,
                timeout=45,
            )
        if result.returncode != 0:
            raise CheckFailure(
                f"sqlite3 {db_path} failed: {result.stderr.strip() or result.stdout.strip()}"
            )
        return result.stdout.replace("\r", "")

    def write_app_sql(self, db_path: str, sql: str) -> None:
        """Apply synthetic seeding SQL to an app database while the app is stopped.

        Release-style local-only builds are not debuggable, so the live database is never opened by
        root sqlite3. Copy the database and its sidecars to scratch, modify the copy, take a clean
        backup and move that back with the app's original owner, mode and SELinux label.
        """
        absolute = db_path if db_path.startswith("/") else f"/data/data/{PACKAGE}/{db_path}"
        meta = self.shell(f"stat -c '%u %g %a %C' '{absolute}'").strip().split()
        if len(meta) < 4:
            raise CheckFailure(f"could not stat {absolute}: {meta}")
        uid, gid, mode = meta[0], meta[1], meta[2]
        context = " ".join(meta[3:])
        scratch = "/data/local/tmp/orion-db-write"
        setup = (
            f"rm -rf {scratch} && mkdir -p {scratch} && cp '{absolute}' {scratch}/db"
            + "".join(
                f" && if [ -f '{absolute}{suffix}' ]; then cp '{absolute}{suffix}' '{scratch}/db{suffix}'; fi"
                for suffix in ("-wal", "-shm", "-journal")
            )
        )
        script = sql.rstrip() + (
            f"\nPRAGMA wal_checkpoint(TRUNCATE);\n.backup '{scratch}/db.clean'\n"
        )
        result = subprocess.run(
            ["adb", "-s", SERIAL, "shell", f"{setup} && sqlite3 {scratch}/db"],
            input=script,
            text=True,
            capture_output=True,
            timeout=60,
        )
        if result.returncode != 0:
            self.adb_quiet("shell", f"rm -rf {scratch}")
            raise CheckFailure(
                f"sqlite3 seed {db_path} failed: {result.stderr.strip() or result.stdout.strip()}"
            )
        keep_context = (
            f"chcon '{context}' '{absolute}' 2>/dev/null || restorecon '{absolute}'"
            if context and "?" not in context and "not found" not in context
            else f"restorecon '{absolute}'"
        )
        restore = (
            f"rm -f '{absolute}-wal' '{absolute}-shm' '{absolute}-journal' "
            f"&& cp '{scratch}/db.clean' '{absolute}' "
            f"&& chown {uid}:{gid} '{absolute}' && chmod {mode} '{absolute}' "
            f"&& ( {keep_context} ) && rm -rf {scratch}"
        )
        restored = subprocess.run(
            ["adb", "-s", SERIAL, "shell", restore],
            text=True,
            capture_output=True,
            timeout=60,
        )
        if restored.returncode != 0:
            raise CheckFailure(f"could not restore {db_path}: {restored.stderr.strip()}")
        cleaned = self.adb_quiet("shell", f"ls -laZ '{absolute}' 2>&1").strip()
        if cleaned.startswith("-") and "root" in cleaned.split()[2]:
            raise CheckFailure(f"{db_path} is still root-owned: {cleaned}")

    def table_counts(self, db_path: str, tables: tuple[str, ...]) -> dict[str, int]:
        selects = " UNION ALL ".join(
            f"SELECT '{table}', COUNT(*) FROM {table}" for table in tables
        )
        counts: dict[str, int] = {}
        for line in self.app_sql(db_path, selects + ";\n").splitlines():
            parts = line.split("|")
            if len(parts) == 2 and parts[0] in tables:
                counts[parts[0]] = int(parts[1])
        return counts

    def sanitized_prefs(self) -> str:
        return self.adb_quiet(
            "shell",
            f"cat /data/data/{PACKAGE}/shared_prefs/relay-notification-capture.xml 2>&1",
        ).strip()

    def device(self, *args: str, timeout: int = 90) -> str:
        result = subprocess.run(
            ["bash", str(self.device_sh), *args],
            text=True,
            capture_output=True,
            timeout=timeout,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"device.sh {' '.join(args)} failed: {result.stderr.strip() or result.stdout.strip()}"
            )
        return result.stdout

    def log(self, line: str) -> None:
        self.lines.append(line)
        with (self.out / "checks.log").open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
        print(line, flush=True)

    def pass_check(self, name: str, detail: str) -> None:
        self.log(f"PASS {name}: {detail}")

    def fail_check(self, name: str, detail: str) -> None:
        self.failures.append(f"{name}: {detail}")
        self.log(f"FAIL {name}: {detail}")

    def require(self, condition: bool, name: str, detail: str) -> None:
        if condition:
            self.pass_check(name, detail)
        else:
            raise CheckFailure(f"{name}: {detail}")

    def check(self, condition: bool, name: str, detail: str) -> None:
        if condition:
            self.pass_check(name, detail)
        else:
            self.fail_check(name, detail)

    # ---- evidence ----------------------------------------------------------------------------
    def snapshot(self, name: str, *, include_full_logcat: bool = False) -> Path:
        directory = self.out / "evidence" / self.current_group
        (directory / "screenshots").mkdir(parents=True, exist_ok=True)
        (directory / "ui").mkdir(parents=True, exist_ok=True)
        (directory / "logs").mkdir(parents=True, exist_ok=True)
        png = directory / "screenshots" / f"{name}.png"
        with png.open("wb") as handle:
            result = subprocess.run(
                ["adb", "-s", SERIAL, "exec-out", "screencap", "-p"],
                stdout=handle,
                stderr=subprocess.DEVNULL,
                timeout=60,
            )
            if result.returncode != 0:
                pass
        xml = self.dump_xml()
        (directory / "ui" / f"{name}.xml").write_text(xml, encoding="utf-8")
        filtered = self.adb_quiet(
            "logcat", "-d", "-v", "threadtime", "RelayNotificationCapture:V",
            "ReactNativeJS:V", "ReactNative:V", "AndroidRuntime:V", "*:S",
        )
        (directory / "logs" / f"{name}-filtered.log").write_text(filtered, encoding="utf-8")
        (directory / "logs" / f"{name}-crash-buffer.log").write_text(
            self.crash_buffer(), encoding="utf-8"
        )
        (directory / "logs" / f"{name}-activity-exit-info.txt").write_text(
            self.activity_exit_info(), encoding="utf-8"
        )
        prefs_dir = f"/data/data/{PACKAGE}/shared_prefs"
        (directory / "logs" / f"{name}-capture-prefs.txt").write_text(
            self.adb_quiet("shell", f"ls -laZ '{prefs_dir}' 2>&1; cat '{prefs_dir}/relay-notification-capture.xml' 2>&1"),
            encoding="utf-8",
        )
        (directory / "logs" / f"{name}-capture-listener.txt").write_text(
            self.adb_quiet("shell", "settings get secure enabled_notification_listeners 2>&1")
            + "\n"
            + self.adb_quiet("shell", f"dumpsys activity services {PACKAGE} 2>&1 | grep -A3 RelayNotificationListenerService | head -40")
            + "\n"
            + self.adb_quiet("shell", "dumpsys notification --noredact 2>&1 | grep -aE 'notificationfixture|RelayNotificationListenerService' | head -30"),
            encoding="utf-8",
        )
        if include_full_logcat:
            full_path = directory / "logs" / f"{name}-full.log"
            try:
                with full_path.open("wb") as handle:
                    subprocess.run(
                        ["adb", "-s", SERIAL, "logcat", "-d", "-v", "threadtime"],
                        stdout=handle,
                        stderr=subprocess.DEVNULL,
                        timeout=120,
                    )
            except Exception:
                pass
        return directory

    def keep_databases(self, name: str) -> list[str]:
        """Copy both app databases and their sidecars into group evidence on failure."""
        directory = self.out / "evidence" / self.current_group / "databases" / name
        directory.mkdir(parents=True, exist_ok=True)
        saved: list[str] = []
        for db_path, label in (
            ("databases/relay-capture.db", "relay-capture.db"),
            ("files/SQLite/relay-local.db", "relay-local.db"),
        ):
            absolute = f"/data/data/{PACKAGE}/{db_path}"
            for suffix in ("", "-wal", "-shm", "-journal"):
                target = directory / f"{label}{suffix}"
                data: bytes | None = None
                for cat_cmd in (
                    f"cat '{absolute}{suffix}'",
                    f"run-as {PACKAGE} cat {db_path}{suffix}",
                ):
                    try:
                        result = subprocess.run(
                            ["adb", "-s", SERIAL, "exec-out", cat_cmd],
                            capture_output=True,
                            timeout=60,
                        )
                    except Exception:
                        continue
                    if result.returncode == 0 and result.stdout:
                        data = result.stdout
                        break
                if data:
                    target.write_bytes(data)
                    saved.append(str(target))
        (directory / "README.txt").write_text(
            f"Copied from /data/data/{PACKAGE}/databases/relay-capture.db* and "
            f"files/SQLite/relay-local.db* with adb exec-out after the failure.\n",
            encoding="utf-8",
        )
        self.log(
            f"kept databases for {self.current_group}: {[Path(path).name for path in saved]}"
        )
        return saved

    @staticmethod
    def _rgb(color: str) -> tuple[int, int, int]:
        return (int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16))

    def screenshot_counts(
        self, name: str, *, box: tuple[int, int, int, int] | None = None
    ) -> tuple[dict[tuple[int, int, int], int], tuple[int, int]]:
        path = self.out / "evidence" / self.current_group / "screenshots" / f"{name}.png"
        try:
            from PIL import Image
        except ImportError as error:  # pragma: no cover - Pillow is in the QA environment
            raise CheckFailure("Pillow is required for screenshot colour checks") from error
        image = Image.open(path).convert("RGB")
        if box is not None:
            image = image.crop(box)
        counts: dict[tuple[int, int, int], int] = {}
        for count, color in image.getcolors(maxcolors=image.width * image.height) or []:
            counts[color] = count
        return counts, image.size

    def color_pixels(
        self,
        counts: dict[tuple[int, int, int], int],
        color: str,
    ) -> int:
        return counts.get(self._rgb(color), 0)

    def dark_palette_checks(
        self,
        name: str,
        prefix: str,
        *,
        tab_bar: bool = False,
        accent: bool = True,
        soft: bool = False,
    ) -> None:
        check_fn = self.check if soft else self.require
        counts, (width, height) = self.screenshot_counts(name)
        canvas = self.color_pixels(counts, DARK_BENTO["canvas"])
        surface = self.color_pixels(counts, DARK_BENTO["surface"])
        ink = self.color_pixels(counts, DARK_BENTO["ink"])
        muted = self.color_pixels(counts, DARK_BENTO["muted"])
        blue = self.color_pixels(counts, DARK_BENTO["blue"])
        old = sum(self.color_pixels(counts, color) for color in OLD_DARK_BENTO)
        check_fn(
            canvas > 50000,
            f"dark {prefix} canvas",
            f"{name}: {canvas}px of {DARK_BENTO['canvas']} canvas",
        )
        check_fn(
            surface > 5000,
            f"dark {prefix} cards",
            f"{name}: {surface}px of {DARK_BENTO['surface']} card surface",
        )
        check_fn(
            ink > 100 and muted > 100,
            f"dark {prefix} text",
            f"{name}: ink {ink}px, muted {muted}px",
        )
        if accent:
            check_fn(
                blue > 50,
                f"dark {prefix} accent",
                f"{name}: {blue}px of {DARK_BENTO['blue']} accent",
            )
        check_fn(
            old == 0,
            f"dark {prefix} old palette gone",
            f"{name}: none of the old dark palette values remain ({old}px)",
        )
        if tab_bar:
            region = (0, height - 220, width, height)
            bar_counts, _ = self.screenshot_counts(name, box=region)
            bar_canvas = self.color_pixels(bar_counts, DARK_BENTO["canvas"])
            bar_blue = self.color_pixels(bar_counts, DARK_BENTO["blue"])
            bar_muted = self.color_pixels(bar_counts, DARK_BENTO["muted"])
            bar_old = sum(self.color_pixels(bar_counts, color) for color in OLD_DARK_BENTO)
            check_fn(
                bar_canvas > 40000,
                f"dark {prefix} tab bar",
                f"{name}: tab bar has {bar_canvas}px of {DARK_BENTO['canvas']}",
            )
            check_fn(
                bar_blue > 300,
                f"dark {prefix} tab indicator",
                f"{name}: selected tab pill has {bar_blue}px of {DARK_BENTO['blue']}",
            )
            check_fn(
                bar_muted > 100,
                f"dark {prefix} tab labels",
                f"{name}: inactive tab labels/icons have {bar_muted}px of {DARK_BENTO['muted']}",
            )
            check_fn(
                bar_old == 0,
                f"dark {prefix} tab old palette gone",
                f"{name}: no old dark palette pixels in the tab bar",
            )

    def light_palette_checks(self, name: str, prefix: str, *, soft: bool = False) -> None:
        check_fn = self.check if soft else self.require
        counts, _ = self.screenshot_counts(name)
        canvas = self.color_pixels(counts, LIGHT_BENTO_CANVAS)
        surface = self.color_pixels(counts, "#FFFFFF")
        dark_canvas = self.color_pixels(counts, DARK_BENTO["canvas"])
        check_fn(
            canvas > 50000 and surface > 5000,
            f"light {prefix} palette",
            f"{name}: light canvas {canvas}px, surface {surface}px",
        )
        check_fn(
            dark_canvas == 0,
            f"light {prefix} no dark canvas",
            f"{name}: no {DARK_BENTO['canvas']} pixels in light mode",
        )

    def record_new_crashes(self, name: str, baseline: str) -> None:
        current = self.crash_buffer()
        if current == baseline:
            return
        new = current[len(baseline):] if baseline and current.startswith(baseline) else current
        if "redsteadz.relay" not in new and "com.redsteadz.relay" not in new:
            return
        directory = self.out / "evidence" / name / "logs"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "crash-buffer.log").write_text(current, encoding="utf-8")
        (directory / "activity-exit-info.txt").write_text(
            self.activity_exit_info(), encoding="utf-8"
        )
        signal = next((line for line in new.splitlines() if "Fatal signal" in line), "")
        detail = signal.strip() or "new crash buffer entry names com.redsteadz.relay"
        self.crashes.append(f"{name}: {detail}")
        self.log(f"CRASH {name}: {detail}")

    # ---- UI ----------------------------------------------------------------------------------
    def dump_xml(self) -> str:
        for _ in range(4):
            self.adb_quiet("shell", "uiautomator dump /sdcard/relay-emulator-ui.xml", timeout=45)
            xml = self.adb_quiet("exec-out", "cat /sdcard/relay-emulator-ui.xml", timeout=45)
            self.adb_quiet("shell", "rm -f /sdcard/relay-emulator-ui.xml")
            if xml.strip().startswith("<?xml"):
                return xml
            time.sleep(0.6)
        return ""

    @staticmethod
    def nodes(xml: str) -> list[ET.Element]:
        if not xml.strip():
            return []
        try:
            root = ET.fromstring(xml)
        except ET.ParseError:
            return []
        return list(root.iter("node"))

    def texts(self, xml: str) -> list[str]:
        found: list[str] = []
        for node in self.nodes(xml):
            for attr in ("text", "content-desc"):
                value = node.attrib.get(attr, "")
                if value:
                    found.append(value)
        return found

    def find_node(
        self,
        xml: str,
        *,
        text: str | None = None,
        desc: str | None = None,
        contains: str | None = None,
        bottom_only: bool = False,
    ) -> ET.Element | None:
        for node in self.nodes(xml):
            bounds = parse_bounds(node)
            if bounds is None:
                continue
            if bottom_only and bounds[1] < 1900:
                continue
            if text is not None and node.attrib.get("text") != text:
                continue
            if desc is not None and node.attrib.get("content-desc") != desc:
                continue
            if contains is not None and contains not in (
                node.attrib.get("text", "") + "\n" + node.attrib.get("content-desc", "")
            ):
                continue
            return node
        return None

    def tap_node(self, node: ET.Element) -> None:
        bounds = parse_bounds(node)
        if bounds is None:
            raise CheckFailure("node has no bounds")
        x = (bounds[0] + bounds[2]) // 2
        y = (bounds[1] + bounds[3]) // 2
        self.shell(f"input tap {x} {y}")
        time.sleep(0.7)

    def tap_desc(self, desc: str, xml: str | None = None, *, contains: bool = False) -> bool:
        xml = xml if xml is not None else self.dump_xml()
        node = self.find_node(xml, desc=None if contains else desc, contains=desc if contains else None)
        if node is None:
            # Fall back to a node whose content-desc equals desc only (contains can hit rows too).
            for candidate in self.nodes(xml):
                if candidate.attrib.get("content-desc") == desc:
                    node = candidate
                    break
        if node is None:
            return False
        self.tap_node(node)
        return True

    def tap_text(self, text: str, xml: str | None = None, *, bottom_only: bool = False) -> bool:
        xml = xml if xml is not None else self.dump_xml()
        node = self.find_node(xml, text=text, bottom_only=bottom_only)
        if node is None and bottom_only:
            node = self.find_node(xml, desc=text, bottom_only=True)
        if node is None:
            return False
        self.tap_node(node)
        return True

    def tap_tab(self, label: str) -> bool:
        xml = self.dump_xml()
        node = self.find_node(xml, desc=label, bottom_only=True)
        if node is None:
            node = self.find_node(xml, text=label, bottom_only=True)
        if node is None:
            return False
        self.tap_node(node)
        return True

    def tap_inbox_list(self, label: str) -> bool:
        xml = self.dump_xml()
        node = self.find_node(xml, desc=label)
        if node is None:
            node = self.find_node(xml, text=label)
        if node is None:
            return False
        self.tap_node(node)
        return True

    def swipe(self, direction: str, duration: int = 800) -> None:
        # Short, slow swipes overlap the previous viewport so no row is skipped by fling inertia.
        if direction == "up":  # reveal older content lower in the list
            self.shell(f"input swipe 540 1650 540 1150 {duration}")
        elif direction == "down":  # return toward the top
            self.shell(f"input swipe 540 1150 540 1650 {duration}")
        elif direction == "sheet_up":
            self.shell(f"input swipe 540 1750 540 1250 {duration}")
        elif direction == "sheet_down":
            self.shell(f"input swipe 540 1250 540 1750 {duration}")
        time.sleep(0.7)

    def dismiss_keyboard(self) -> None:
        state = self.adb_quiet("shell", "dumpsys input_method 2>/dev/null | grep -m1 'mInputShown'")
        if "mInputShown=true" in state:
            self.shell("input keyevent 4")
            time.sleep(0.6)

    def wait_until(self, predicate, timeout: float, interval: float = 0.7, overlay: bool = True):
        deadline = time.time() + timeout
        last_xml = ""
        while time.time() < deadline:
            last_xml = self.dump_xml()
            if overlay and self.handle_dev_overlay(last_xml):
                time.sleep(0.7)
                continue
            if "Get started" in last_xml:
                self.tap_text("Get started", last_xml)
                time.sleep(0.8)
                continue
            result = predicate(last_xml)
            if result:
                return result
            time.sleep(interval)
        return None

    def handle_dev_overlay(self, xml: str) -> bool:
        if "This is the developer menu" in xml and self.find_node(xml, text="Continue") is not None:
            self.tap_text("Continue", xml)
            return True
        if "Open React Native dev menu" in xml or "Toggle performance monitor" in xml:
            if self.find_node(xml, desc="Close") is not None:
                self.tap_desc("Close", xml)
                return True
        if "DEVELOPMENT SERVERS" in xml and "Relay" in xml:
            self.launch_dev_url()
            return True
        return False

    # ---- clock, capture database -------------------------------------------------------------
    def set_clock(self, epoch: int) -> None:
        self.shell("settings put global auto_time 0")
        self.shell(f"date -u -s @{epoch}")
        time.sleep(0.3)

    def set_timezone(self) -> None:
        self.shell("setprop persist.sys.timezone Asia/Karachi")
        self.shell("cmd alarm set-timezone Asia/Karachi")
        time.sleep(0.4)
        output = self.shell("date")
        if "PKT" not in output and "+05" not in output:
            raise CheckFailure(f"timezone did not become Asia/Karachi: {output.strip()}")
        self.pass_check("timezone", "device timezone is Asia/Karachi (PKT +05)")

    def db_rows(self) -> list[dict[str, str]]:
        sql = (
            "SELECT envelope_id, tenant_id, source_kind, captured_at, completeness, "
            "group_summary, COALESCE(repeat_key, ''), byte_count FROM capture_archive "
            "ORDER BY captured_at, rowid;\n"
        )
        rows: list[dict[str, str]] = []
        for line in self.app_sql("databases/relay-capture.db", sql).splitlines():
            parts = line.split("|")
            if len(parts) != 8:
                continue
            rows.append(
                {
                    "id": parts[0],
                    "tenant": parts[1],
                    "kind": parts[2],
                    "captured_at": parts[3],
                    "completeness": parts[4],
                    "group_summary": parts[5],
                    "repeat_key": parts[6],
                    "byte_count": parts[7],
                }
            )
        return rows

    def new_ids(self, before: set[str]) -> list[dict[str, str]]:
        return [row for row in self.db_rows() if row["id"] not in before]

    def archive_item_info(self, archive_ids: list[str]) -> dict[str, dict[str, list[str]]]:
        """Map archive row ids to source app ids and subjects (notification titles)."""
        if not archive_ids:
            return {}
        quoted = ",".join("'" + archive_id.replace("'", "''") + "'" for archive_id in archive_ids)
        out = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT archive_id || '|' || COALESCE(application_id, '') || '|' || "
            f"COALESCE(subject, '') FROM source_items WHERE archive_id IN ({quoted});\n",
        )
        info: dict[str, dict[str, list[str]]] = {}
        for line in out.splitlines():
            parts = line.split("|", 2)
            if len(parts) != 3:
                continue
            archive_id, app, subject = parts
            entry = info.setdefault(archive_id, {"apps": [], "titles": []})
            if app and app not in entry["apps"]:
                entry["apps"].append(app)
            if subject and subject not in entry["titles"]:
                entry["titles"].append(subject)
        return info

    def archive_row_sources(self, archive_ids: list[str]) -> str:
        """Describe archive rows by source app for all-app delete/rebind failure details."""
        if not archive_ids:
            return "[]"
        quoted = ",".join("'" + row_id.replace("'", "''") + "'" for row_id in archive_ids)
        out = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT archive_id || '|' || COALESCE(application_id, '?') || '|' || "
            "COALESCE(subject, '') FROM source_items "
            f"WHERE archive_id IN ({quoted});\n",
        )
        rows = [line.strip() for line in out.splitlines() if line.strip()]
        return "[" + ", ".join(rows) + "]" if rows else f"[{len(archive_ids)} row(s), not derived]"

    def new_ids_for_app(self, before: set[str], package: str) -> list[dict[str, str]]:
        """New archive rows whose source_items row names the given package."""
        new = self.new_ids(before)
        if not new:
            return []
        quoted = ",".join("'" + row["id"] + "'" for row in new)
        apps = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT archive_id FROM source_items WHERE archive_id IN ({quoted}) "
            f"AND application_id = '{package}';\n",
        )
        matched = {line.strip() for line in apps.splitlines() if line.strip()}
        return [row for row in new if row["id"] in matched]

    def post(
        self,
        *,
        ident: int,
        text: str | None = None,
        big_text: str | None = None,
        title: str | None = None,
        conversation: str | None = None,
        sender: str | None = None,
        no_title: bool = False,
        no_text: bool = False,
        clear_after: bool = True,
    ) -> list[dict[str, str]]:
        before = {row["id"] for row in self.db_rows()}
        args = ["notify", "--id", str(ident)]
        if no_title:
            args.append("--no-title")
        else:
            args += ["--title", title if title is not None else "Fixture notification"]
        if no_text:
            args.append("--no-text")
        elif text is not None:
            args += ["--text", text]
        if big_text is not None:
            args += ["--big-text", big_text]
        if conversation is not None:
            args += ["--conversation", conversation]
        if sender is not None:
            args += ["--sender", sender]
        created: list[dict[str, str]] = []
        for attempt in range(3):
            # A listener service can still be rebinding just after launch; a missed post does not
            # replay, so clear and post the same synthetic notification again when nothing arrives.
            # Leave the app time to archive before querying: each root read copies the database and
            # its sidecars to scratch, which is deliberately spaced out to keep the emulator calm.
            self.device(*args)
            deadline = time.time() + 10
            while time.time() < deadline:
                time.sleep(1.5)
                created = self.new_ids_for_app(before, FIXTURE_PACKAGE)
                if created:
                    break
            if created:
                break
            self.device("clear-notifications", timeout=30)
            time.sleep(1.5 + attempt * 1.0)
        if not created:
            raise CheckFailure(f"notification {ident} was not archived")
        if clear_after:
            self.device("clear-notifications", timeout=30)
        return created

    # ---- app lifecycle -----------------------------------------------------------------------
    def wake_screen(self) -> None:
        self.adb_quiet("shell", "settings put system screen_off_timeout 2147483647")
        self.adb_quiet("shell", "settings put global stay_on_while_plugged_in 7")
        self.adb_quiet("shell", "svc power stayon true")
        self.adb_quiet("shell", "input keyevent KEYCODE_WAKEUP")
        time.sleep(0.5)
        self.adb_quiet("shell", "wm dismiss-keyguard")
        time.sleep(0.5)

    def launch_dev_url(self) -> None:
        self.adb_quiet("reverse", f"tcp:{METRO_PORT}", f"tcp:{METRO_PORT}")
        self.wake_screen()
        self.last_launch = ""
        try:
            self.last_launch = self.adb(
                "shell",
                "am start -a android.intent.action.VIEW "
                f"-d 'exp+relay://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A{METRO_PORT}' "
                f"'{PACKAGE}'",
                timeout=30,
            ).strip()
        except Exception as error:  # noqa: BLE001 - include adb launch failure in evidence
            self.last_launch = f"launch error: {error!r}"

    def launch_direct(self) -> None:
        """Start a bundled release-style APK without Metro or the development-client URL."""
        self.wake_screen()
        self.last_launch = ""
        try:
            self.last_launch = self.adb(
                "shell",
                "am start -W -n "
                f"{PACKAGE}/com.redsteadz.relay.MainActivity",
                timeout=45,
            ).strip()
        except Exception as error:  # noqa: BLE001 - include adb launch failure in evidence
            self.last_launch = f"launch error: {error!r}"

    def wait_inbox_ready(self, timeout: float = 60) -> str:
        def ready(xml: str):
            return xml if ("Search the inbox" in xml and "All" in xml) else None

        xml = self.wait_until(ready, timeout)
        if not xml:
            self.snapshot("startup-miss-inbox", include_full_logcat=True)
            raise CheckFailure("Inbox did not open (screenshot, UI tree and logs saved)")
        return xml

    def _finish_launch_to_inbox(self) -> None:
        def first_screen(xml: str):
            if "Get started" in xml:
                return "onboarding"
            if "Set up Relay" in xml:
                return "setup"
            if "Today" in xml and "Inbox" in xml:
                return "tabs"
            if "Search the inbox" in xml:
                return "inbox"
            return None

        state = self.wait_until(first_screen, 75)
        if state is None:
            self.snapshot("startup-miss-first-screen", include_full_logcat=True)
            raise CheckFailure(
                "app did not show onboarding or the tab shell (evidence saved); "
                f"last launch output: {self.last_launch!r}"
            )
        if state == "onboarding":
            xml = self.dump_xml()
            if not self.tap_text("Get started", xml):
                self.snapshot("startup-miss-get-started", include_full_logcat=True)
                raise CheckFailure("could not tap Get started")
            state = self.wait_until(lambda x: "setup" if "Set up Relay" in x else None, 30)
            if not state:
                self.snapshot("startup-miss-setup", include_full_logcat=True)
                raise CheckFailure("onboarding did not reach Set up Relay")
        if state == "setup":
            xml = self.dump_xml()
            if not self.tap_text("Continue", xml):
                self.snapshot("startup-miss-continue", include_full_logcat=True)
                raise CheckFailure("could not tap Continue")
            if not self.wait_until(lambda x: "Today" in x and "Inbox" in x, 45):
                self.snapshot("startup-miss-tabs", include_full_logcat=True)
                raise CheckFailure("onboarding did not reach the tab shell")
        if "Search the inbox" not in self.dump_xml():
            if not self.tap_tab("Inbox"):
                self.snapshot("startup-miss-inbox-tab", include_full_logcat=True)
                raise CheckFailure("could not open the Inbox tab")
        self.wait_inbox_ready(45)

    def launch_to_inbox(self, fresh: bool = False) -> None:
        if fresh:
            self.adb_quiet("shell", f"am force-stop {PACKAGE}")
            self.adb_quiet("shell", f"pm clear {PACKAGE}")
            self.shell(f"pm grant {PACKAGE} android.permission.POST_NOTIFICATIONS")
            self.device("listener", "grant")
            if self.bundled:
                # First boot creates the app's own shared_prefs directory and database, then
                # onboarding completes. Seed capture prefs after that first boot and relaunch,
                # matching a real device where settings are saved by the app after installation.
                self.launch_direct()
                self._finish_launch_to_inbox()
                self.adb_quiet("shell", f"am force-stop {PACKAGE}")
                self.device("seed-capture", FIXTURE_PACKAGE)
                time.sleep(0.5)
            else:
                self.device("seed-capture", FIXTURE_PACKAGE)
                time.sleep(0.5)
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        if fresh:
            # The listener service can rebind once more while the first screen settles.
            time.sleep(2.5)

    def relaunch_inbox(self) -> None:
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()

    def wait_for_inbox_text(self, needle: str, timeout: float = 12) -> str | None:
        return self.wait_until(lambda xml: xml if needle in xml else None, timeout, overlay=False)

    def row_descs(self, xml: str) -> list[str]:
        descs: list[str] = []
        for node in self.nodes(xml):
            desc = node.attrib.get("content-desc", "")
            if not desc:
                continue
            if (
                desc.startswith(FIXTURE_LABEL + ".")
                or desc.startswith("Unknown app.")
                or desc.startswith("com.")
            ) and node.attrib.get("class", "").endswith("Button"):
                descs.append(desc)
        return descs

    def copy_descs(self, xml: str) -> list[str]:
        # Copy rows inside the repeat sheet use the same spoken row label as inbox rows, but a
        # copy is presented singly (no "N copies." segment). The modal's window is on top.
        descs: list[str] = []
        for node in self.nodes(xml):
            desc = node.attrib.get("content-desc", "")
            if not node.attrib.get("class", "").endswith("Button"):
                continue
            if not (desc.startswith(FIXTURE_LABEL + ".") or desc.startswith("Unknown app.")):
                continue
            if " copies." in desc or " copies," in desc:
                continue
            if desc not in descs:
                descs.append(desc)
        return descs

    def find_desc_by_scrolling(self, desc: str, max_swipes: int = 45):
        self.relaunch_inbox()
        for _ in range(max_swipes + 1):
            xml = self.dump_xml()
            node = self.find_node(xml, desc=desc)
            if node is not None:
                return node, xml
            self.swipe("up")
        return None, self.dump_xml()

    def open_copies_sheet(self, count_desc: str, expected_count: int, scroll: bool = False):
        """Tap a count control and wait for its sheet header with the exact copy count."""
        for attempt in range(2):
            if scroll and attempt == 0:
                node, _ = self.find_desc_by_scrolling(count_desc)
            else:
                xml = self.dump_xml()
                node = self.find_node(xml, desc=count_desc)
            if node is None:
                return None
            self.tap_node(node)
            time.sleep(0.8)
            sheet = self.wait_until(
                lambda x: x
                if "Close copies" in x
                and f"{expected_count} copies, newest first" in x
                else None,
                8,
                overlay=False,
            )
            if sheet is not None:
                return sheet
            current = self.dump_xml()
            if "Close copies" in current:
                return current
        return self.dump_xml()

    def collect_rows(self, max_swipes: int = 35) -> list[str]:
        """Collect distinct inbox row accessibility labels from top to bottom."""
        self.relaunch_inbox()
        seen: list[str] = []
        for _ in range(max_swipes):
            xml = self.dump_xml()
            for desc in self.row_descs(xml):
                if desc not in seen:
                    seen.append(desc)
            if "No older messages" in xml and len(seen) >= len(set(seen)):
                # keep swiping only while new rows show up; footer means list end in viewport
                pass
            self.swipe("up")
            xml_after = self.dump_xml()
            new_descs = [d for d in self.row_descs(xml_after) if d not in seen]
            if not new_descs and "No older messages" in xml_after:
                break
        return seen

    def tap_show_more(self) -> bool:
        xml = self.dump_xml()
        node = self.find_node(xml, desc="Show more")
        if node is None:
            return False
        self.tap_node(node)
        return True

    def message_bounds(self, xml: str, prefix: str) -> tuple[int, int, int, int] | None:
        for node in self.nodes(xml):
            if node.attrib.get("class", "").endswith("TextView"):
                text = node.attrib.get("text", "")
                if text.startswith(prefix):
                    return parse_bounds(node)
        return None

    # ---- group lifecycle ---------------------------------------------------------------------
    def start_group(self, name: str, clock_epoch: int) -> None:
        self.current_group = name
        self.log(f"=== group {name} ===")
        self.set_timezone()
        self.set_clock(clock_epoch)
        self.wake_screen()
        self.launch_to_inbox(fresh=True)

    def run_group(self, name: str, function) -> None:
        baseline = self.crash_buffer()
        try:
            function()
        except CheckFailure as error:
            self.failures.append(f"{name}: {error}")
            self.log(f"FAIL {name}: {error}")
            if name == "coldwake-burst":
                self.keep_databases("failure-coldwake-burst")
            self.snapshot(f"failure-{name}", include_full_logcat=True)
        except Exception as error:  # noqa: BLE001 - record any harness crash with evidence
            self.failures.append(f"{name}: harness error: {error!r}")
            self.log(f"FAIL {name}: harness error: {error!r}")
            if name == "coldwake-burst":
                self.keep_databases("failure-coldwake-burst-harness")
            self.snapshot(f"failure-{name}-harness", include_full_logcat=True)
        finally:
            self.record_new_crashes(name, baseline)

    # ---- groups ------------------------------------------------------------------------------
    def group_titles(self) -> None:
        # TC-16 on 29 December (isolated day) so its weekend-trip body does not collide with TC-04.
        self.start_group("titles", local_pkt(2026, 12, 29, 8, 0))
        tc16_ids: list[str] = []
        variants = [
            (501, "Weekend Trip (3 messages)", "Linus"),
            (502, "Weekend Trip (4 messages)", "Grace Hopper"),
            (503, "Weekend Trip (1 message)", "Linus"),
            (504, "Weekend Trip", "Linus"),
        ]
        for ident, conversation, sender in variants:
            created = self.post(
                ident=ident,
                conversation=conversation,
                sender=sender,
                title="Weekend Trip",
                text="Bringing snacks",
            )
            tc16_ids += [row["id"] for row in created]
        created = self.post(
            ident=505,
            conversation="Weekend Trip (3 people)",
            sender="Linus",
            title="Weekend Trip",
            text="Bringing snacks",
        )
        tc16_people_id = created[-1]["id"]
        created = self.post(
            ident=506,
            conversation="(3 messages)",
            sender="Grace Hopper",
            title="Weekend Trip",
            text="Count stripped fallback",
        )
        tc16_onlycount_id = created[-1]["id"]
        rows = {row["id"]: row for row in self.db_rows()}
        keys = {rows[row_id]["repeat_key"] for row_id in tc16_ids}
        self.require(
            len(keys) == 1 and all(rows[row_id]["repeat_key"] for row_id in tc16_ids),
            "TC-16 stripped group keys",
            f"4 variants share one repeat_key across {len(tc16_ids)} rows",
        )
        self.require(
            rows[tc16_people_id]["repeat_key"] not in keys,
            "TC-16 other group stays separate",
            "(3 people) has a different key",
        )

        # Move to 30 December for the rest of the titles group.
        self.set_clock(local_pkt(2026, 12, 30, 9, 0))
        self.post(
            ident=101,
            conversation="Ada Lovelace",
            sender="Ada Lovelace",
            title="Dinner?",
            text="Are we still on for 7? I booked the window table.",
        )
        self.post(
            ident=102,
            sender="Grace Hopper",
            title="Lunch",
            text="See you at noon in the cafe.",
        )
        self.post(
            ident=103,
            title="Parcel arrives today",
            text="Between 2 and 4 PM.",
        )
        self.post(
            ident=104,
            conversation="Weekend Trip",
            sender="Linus",
            title="Weekend Trip",
            text="Bringing snacks",
        )
        self.post(
            ident=105,
            conversation="Weekend Trip",
            sender="Grace Hopper",
            title="Weekend Trip",
            text="I have the map",
        )
        self.post(ident=106, no_title=True, text="Your parcel is at the door.")
        self.post(ident=107, sender="You", title="Ada Lovelace", text="Own reply body")
        self.post(ident=108, no_title=True, sender="You", text="Own reply without headline")
        self.post(
            ident=109,
            conversation="Weekend Trip",
            sender="You",
            title="Weekend Trip",
            text="Own reply in group",
        )
        self.post(ident=110, no_title=True, no_text=True)
        self.post(ident=117, title="Parcel arrives today", no_text=True)

        all_rows = self.collect_rows()
        joined = "\n".join(all_rows)
        by_desc = {desc: desc for desc in all_rows}

        def has(substring: str) -> bool:
            return any(substring in desc for desc in all_rows)

        self.require(
            has(f"{FIXTURE_LABEL}. Ada Lovelace. Are we still on for 7? I booked the window table."),
            "TC-01 direct title",
            "row title is Ada Lovelace with the full message",
        )
        self.require(
            not any(desc.startswith(f"{FIXTURE_LABEL}. Dinner?") for desc in all_rows),
            "TC-01 app/headline not title",
            "Dinner? is not used as the row heading",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Grace Hopper. See you at noon in the cafe."),
            "TC-02 sender beats headline",
            "row title is Grace Hopper, not Lunch",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Parcel arrives today. Between 2 and 4 PM."),
            "TC-03 headline fallback",
            "Parcel arrives today is the title and the body is kept",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Weekend Trip. Linus. Bringing snacks.")
            and has(f"{FIXTURE_LABEL}. Weekend Trip. Grace Hopper. I have the map."),
            "TC-04 group chat title and author",
            "both rows title Weekend Trip and name their author separately",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Your parcel is at the door."),
            "TC-06 no title fallback",
            "title falls back to the app name with the body visible",
        )
        self.require(
            not any("com.redsteadz.notificationfixture" in desc for desc in all_rows),
            "TC-06 package id hidden",
            "no row shows the raw package id",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Ada Lovelace. Own reply body.")
            and not any("You. Own reply" in desc or "You wrote" in desc for desc in all_rows),
            "TC-15 own reply headline",
            "own reply titled by headline Ada Lovelace and You is not an author",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Own reply without headline."),
            "TC-15 own reply no headline",
            "own reply without headline falls back to app name, not You",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Weekend Trip. Own reply in group."),
            "TC-15 own reply in group",
            "group keeps Weekend Trip heading",
        )
        tc16_desc = [
            desc
            for desc in all_rows
            if "Weekend Trip" in desc and "Bringing snacks" in desc and "4 copies" in desc
        ]
        self.require(
            bool(tc16_desc),
            "TC-16 grouped variants",
            "four (N messages) variants appear as one 4 copies row titled Weekend Trip",
        )
        self.require(
            any("Weekend Trip (3 people)" in desc for desc in all_rows),
            "TC-16 non-count suffix kept",
            "Weekend Trip (3 people) keeps its title",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. Grace Hopper. Count stripped fallback."),
            "TC-16 bare count fallback",
            "(3 messages) alone falls back to sender Grace Hopper",
        )
        self.require(
            any("Parcel arrives today" in desc and "1 copy" not in desc for desc in all_rows),
            "TC-17 headline visible",
            "headline-only row is present",
        )
        parcel_only = [
            desc
            for desc in all_rows
            if "Parcel arrives today" in desc and "Between 2 and 4 PM" not in desc
        ]
        self.require(
            len(parcel_only) == 1,
            "TC-17 headline-only row",
            "one headline-only row exists",
        )
        self.require(
            parcel_only[0].count("Parcel arrives today") == 1,
            "TC-17 headline once",
            "headline appears once in the row accessibility label",
        )
        self.require(
            has(f"{FIXTURE_LABEL}. No text saved."),
            "TC-06 empty notification",
            "no-title/no-text capture shows the saved-message fallback without crashing",
        )
        self.snapshot("titles-all-collected")

        # TC-16 group copy sheet count.
        sheet = self.open_copies_sheet("4 copies, show copies", 4, scroll=True)
        if sheet is not None:
            self.require(
                "4 copies, newest first" in sheet,
                "TC-16 sheet count",
                "tapping 4 copies lists 4 copies",
            )
            self.tap_desc("Close copies", sheet)
        else:
            self.require(False, "TC-16 sheet count", "4 copies control not found after scrolling")

        # Detail screen opens for a row and keeps the full message (redesign is pending).
        needle = (
            f"{FIXTURE_LABEL}. Ada Lovelace. Are we still on for 7? I booked the window table."
        )
        self.relaunch_inbox()
        row = None
        for _ in range(24):
            xml = self.dump_xml()
            row = self.find_node(xml, contains=needle)
            if row is not None:
                break
            self.swipe("up")
        if row is not None:
            self.tap_node(row)
            detail = self.wait_until(
                lambda x: x
                if "Remove from inbox" in x
                and "Are we still on for 7? I booked the window table." in x
                else None,
                12,
                overlay=False,
            )
            self.require(
                detail is not None,
                "detail opens",
                "tapping the Ada row opens the message screen with the full body",
            )
            self.snapshot("detail-ada")
            self.shell("input keyevent 4")
            time.sleep(1.2)
        else:
            self.require(False, "detail opens", "Ada row not found while scrolling the inbox")

    def group_longtext(self) -> None:
        self.start_group("longtext", local_pkt(2026, 12, 30, 11, 0))
        # TC-07 : 600-character message + a short neighbour.
        long_600 = (
            "This is a long sentence that keeps wrapping onto more lines so the two-line clamp "
            "has something to cut. "
        ) * 6
        self.post(ident=601, sender="Grace Hopper", title="Lunch", text="Short neighbour message")
        self.post(ident=602, conversation="Ada Lovelace", sender="Ada Lovelace", title="Dinner?", text=long_600)
        xml = self.wait_for_inbox_text("Show more", 12)
        if xml is None:
            self.relaunch_inbox()
            xml = self.dump_xml()
        self.require(xml is not None and "Show more" in xml, "TC-07 clamp control", "long row shows Show more")
        before = self.message_bounds(xml or "", "This is a long sentence that keeps wrapping")
        self.require(before is not None, "TC-07 message node", "long message text is present")
        if before is not None:
            self.require(before[3] - before[1] < 220, "TC-07 two-line height", f"collapsed message height {before[3]-before[1]}px")
        self.require(self.tap_show_more(), "TC-07 expand tap", "Show more is tappable")
        expanded_xml = self.wait_for_inbox_text("Show less", 8) or self.dump_xml()
        after = self.message_bounds(expanded_xml, "This is a long sentence that keeps wrapping")
        self.require(
            "Show less" in expanded_xml and after is not None and before is not None and after[3] - after[1] > before[3] - before[1] + 100,
            "TC-07 expands in place",
            f"height {before[3]-before[1] if before else '?'}px -> {after[3]-after[1] if after else '?'}px with Show less",
        )
        # collapse again
        node = self.find_node(expanded_xml, desc="Show less")
        if node is not None:
            self.tap_node(node)
        collapsed_xml = self.wait_for_inbox_text("Show more", 8) or self.dump_xml()
        self.require("Show more" in collapsed_xml, "TC-07 collapses", "row returns to Show more")
        self.require("Short neighbour message" in collapsed_xml, "TC-07 neighbour usable", "neighbour row remains visible")

        # TC-08 very long text, newlines and an unbroken token.
        token = "A" * 500
        body_10k = (
            "First paragraph starts the long message.\n\n"
            + ("Second paragraph with emoji 😀 and words. " * 180)
            + "\n\n"
            + token
            + " trailing end ✅"
        )
        created = self.post(ident=611, conversation="Ada Lovelace", sender="Ada Lovelace", title="Long update", text=body_10k)
        row = next(r for r in self.db_rows() if r["id"] == created[-1]["id"])
        self.require(
            int(row["byte_count"]) > len(body_10k.encode("utf-8")),
            "TC-08 10k stored whole",
            f"archive byte_count {row['byte_count']} exceeds body bytes {len(body_10k.encode('utf-8'))}",
        )
        self.relaunch_inbox()
        xml10 = self.dump_xml()
        self.require("Show more" in xml10, "TC-08 10k clamps", "10,000-character message has Show more")
        before10 = self.message_bounds(xml10, "First paragraph starts the long message.")
        if self.tap_show_more():
            expanded = self.wait_until(
                lambda x: x
                if (
                    (bounds := self.message_bounds(x, "First paragraph starts the long message."))
                    and before10
                    and bounds[3] - bounds[1] > before10[3] - before10[1] + 500
                )
                else None,
                10,
                overlay=False,
            ) or self.dump_xml()
            after10 = self.message_bounds(expanded, "First paragraph starts the long message.")
            self.require(
                before10 is not None
                and after10 is not None
                and after10[3] - after10[1] > before10[3] - before10[1] + 500,
                "TC-08 10k expands",
                f"height {before10[3]-before10[1] if before10 else '?'}px -> {after10[3]-after10[1] if after10 else '?'}px",
            )
            self.check(
                "trailing end ✅" in expanded,
                "TC-08 10k reaches end",
                "expanded message shows the final text and emoji after the 10,000-character body",
            )
        else:
            self.require(False, "TC-08 10k expand", "Show more not found")
        # collapse before next row
        node = self.find_node(self.dump_xml(), desc="Show less")
        if node is not None:
            self.tap_node(node)

        tail_40k = " tail-40k-end"
        body_40k = "B" * (40000 - len(tail_40k)) + tail_40k
        created = self.post(ident=612, sender="Grace Hopper", title="Long update", text=body_40k)
        row = next(r for r in self.db_rows() if r["id"] == created[-1]["id"])
        self.require(
            int(row["byte_count"]) > len(body_40k),
            "TC-08 40k stored whole",
            f"archive byte_count {row['byte_count']} exceeds {len(body_40k)} body bytes",
        )
        self.relaunch_inbox()
        xml40 = self.dump_xml()
        self.require("Show more" in xml40, "TC-08 40k clamps", "40,000-character unbroken message has Show more")
        before40 = self.message_bounds(xml40, "B" * 60)
        if self.tap_show_more():
            expanded40 = self.wait_until(
                lambda x: x
                if (
                    (bounds := self.message_bounds(x, "B" * 60))
                    and before40
                    and bounds[3] - bounds[1] > before40[3] - before40[1] + 500
                )
                else None,
                10,
                overlay=False,
            ) or self.dump_xml()
            after40 = self.message_bounds(expanded40, "B" * 60)
            self.require(
                before40 is not None
                and after40 is not None
                and after40[3] - after40[1] > before40[3] - before40[1] + 500,
                "TC-08 40k expands",
                f"height {before40[3]-before40[1] if before40 else '?'}px -> {after40[3]-after40[1] if after40 else '?'}px",
            )
            self.check(
                "tail-40k-end" in expanded40,
                "TC-08 40k reaches end",
                "expanded message shows the final text after the 40,000-character body",
            )
        else:
            self.require(False, "TC-08 40k expand", "Show more not found")

        newlines = "\n" * 300 + "end"
        self.post(ident=613, sender="Linus", title="Long update", text=newlines)
        self.relaunch_inbox()
        xmlnl = self.dump_xml()
        self.require("Show more" in xmlnl, "TC-08 newlines clamp", "300-newline message clamps with Show more")
        if self.tap_show_more():
            time.sleep(2)
            expandednl = self.dump_xml()
            self.require("end" in expandednl, "TC-08 newlines end", "expanded newline message reaches end")
        else:
            self.require(False, "TC-08 newlines expand", "Show more not found")

        # TC-09 same first lines, different later text -> two rows, no grouping.
        shared = "Prefix " * 20
        body_a = shared + ("alpha " * 70) + ("common " * 30) + "ending alpha"
        body_b = shared + ("alpha " * 70) + ("common " * 30) + "ending beta"
        created_a = self.post(ident=621, conversation="Ada Lovelace", sender="Ada Lovelace", title="Long update", text=body_a)
        created_b = self.post(ident=622, conversation="Ada Lovelace", sender="Ada Lovelace", title="Long update", text=body_b)
        keys = {
            row["id"]: row["repeat_key"]
            for row in self.db_rows()
            if row["id"] in {created_a[-1]["id"], created_b[-1]["id"]}
        }
        self.require(len(set(keys.values())) == 2, "TC-09 near-identical keys", "different later text gives different repeat keys")
        # Collapse rows first so both TC-09 rows show near the top; they are the newest captures.
        node = self.find_node(self.dump_xml(), desc="Show less")
        if node is not None:
            self.tap_node(node)
            node = self.find_node(self.dump_xml(), desc="Show less")
            if node is not None:
                self.tap_node(node)
        self.relaunch_inbox()
        xml09 = self.dump_xml()
        self.require(
            "ending alpha" in xml09 and "ending beta" in xml09 and "2 copies" not in xml09,
            "TC-09 separate rows",
            "near-identical long messages stay separate rows without a count",
        )

        # TC-14 twelve identical long messages group by full text and expand cleanly.
        self.set_clock(local_pkt(2026, 12, 31, 9, 0))
        long_ids: list[str] = []
        for index in range(12):
            created = self.post(
                ident=650 + index,
                conversation="Ada Lovelace",
                sender="Ada Lovelace",
                title="Long repeat",
                text=body_10k,
            )
            long_ids.append(created[-1]["id"])
        near_body = body_10k[:500] + "X" + body_10k[501:]
        near_created = self.post(
            ident=662,
            conversation="Ada Lovelace",
            sender="Ada Lovelace",
            title="Long repeat",
            text=near_body,
        )
        rows_now = {row["id"]: row for row in self.db_rows()}
        group_keys = {rows_now[row_id]["repeat_key"] for row_id in long_ids}
        self.require(
            len(group_keys) == 1 and "" not in group_keys,
            "TC-14 long repeats share key",
            "twelve 10,000-character copies share one repeat key",
        )
        self.require(
            rows_now[near_created[-1]["id"]]["repeat_key"] not in group_keys,
            "TC-14 near-identical separate key",
            "the character-500 difference gets a different key",
        )
        self.relaunch_inbox()
        xml14 = self.dump_xml()
        self.require(
            "12 copies" in xml14
            and "Ada Lovelace" in xml14
            and "First paragraph" in xml14
            and "Show more" in xml14,
            "TC-14 grouped long row",
            "twelve long copies show as one clamped 12 copies row with Show more",
        )
        sheet14 = self.open_copies_sheet("12 copies, show copies", 12)
        if sheet14 is not None:
            self.require(
                "12 copies, newest first" in sheet14,
                "TC-14 copy sheet",
                "the long repeat sheet lists all 12 copies",
            )
            self.tap_desc("Close copies", sheet14)
        else:
            self.require(False, "TC-14 copy sheet", "12 copies control not available for long repeats")
        self.snapshot("longtext-final")

    def group_repeats(self) -> None:
        self.start_group("repeats", local_pkt(2026, 12, 30, 10, 0))
        repeat_ids: list[str] = []
        for index in range(12):
            self.set_clock(local_pkt(2026, 12, 30, 10, index))
            created = self.post(
                ident=700 + index,
                conversation="Ada Lovelace",
                sender="Ada Lovelace",
                title="Dinner?",
                text="Are we still on for 7? I booked the window table.",
            )
            repeat_ids += [row["id"] for row in created]
        rows_by_id = {row["id"]: row for row in self.db_rows()}
        keys = {rows_by_id[row_id]["repeat_key"] for row_id in repeat_ids}
        self.require(
            len(keys) == 1 and "" not in keys,
            "TC-10 archive copies grouped by key",
            f"{len(repeat_ids)} stored rows share one repeat key",
        )
        self.require(
            all(rows_by_id[row_id]["completeness"] == "complete" for row_id in repeat_ids),
            "TC-10 all copies complete",
            "all 12 archive rows remain complete",
        )

        # Add the other rows for search/filter coverage on the same day.
        self.set_clock(local_pkt(2026, 12, 30, 13, 0))
        self.post(ident=730, title="Parcel update", text="Parcel is out for delivery")
        self.set_clock(local_pkt(2026, 12, 30, 14, 0))
        self.post(ident=731, sender="Grace Hopper", title="Lunch", text="Different Grace text")
        self.post(
            ident=732,
            conversation="Weekend Trip",
            sender="Linus",
            title="Weekend Trip",
            text="On my way",
        )
        self.post(
            ident=733,
            conversation="Weekend Trip",
            sender="Grace Hopper",
            title="Weekend Trip",
            text="On my way",
        )

        self.relaunch_inbox()
        xml = self.dump_xml()
        self.require("12 copies" in xml, "TC-10 twelve visible", "Inbox shows a 12 copies row")
        self.require("Ada Lovelace" in xml and "Are we still on for 7?" in xml, "TC-10 title/message", "row keeps Ada Lovelace title and message")
        self.require("2 copies" in xml and "Grace Hopper and Linus" in xml, "TC-05/TC-18 mixed authors", "two-member group names both authors and shows 2 copies")
        self.snapshot("repeats-inbox")

        # TC-10 copy sheet has exactly 12 copies, newest first, including copies beyond 10.
        count12 = self.find_node(xml, desc="12 copies, show copies")
        self.require(count12 is not None, "TC-10 count control", "12 copies control is present")
        if count12 is not None:
            sheet = self.open_copies_sheet("12 copies, show copies", 12) or self.dump_xml()
            self.require("12 copies, newest first" in sheet, "TC-10 sheet header", "sheet says 12 copies, newest first")
            copies_seen: list[str] = []
            for _ in range(8):
                current = self.dump_xml()
                for desc in self.copy_descs(current):
                    if desc not in copies_seen:
                        copies_seen.append(desc)
                # Stop once the oldest time (10:00) has been seen in a copy row.
                if any("10:00" in desc for desc in copies_seen):
                    break
                self.swipe("sheet_up")
            times = []
            for desc in copies_seen:
                match = re.search(r"\b(10:\d\d)\b", desc)
                if match:
                    times.append(match.group(1))
            self.require(
                len(times) >= 12 and len(set(times)) == 12 and times[0] == "10:11" and "10:00" in times,
                "TC-10 sheet lists 12 newest first",
                f"seen {len(times)} unique copy times, first={times[0] if times else '?'} last={times[-1] if times else '?'}",
            )
            self.tap_desc("Close copies")

        # TC-10 thirteenth arrival while the app is open updates the row in place.
        self.set_clock(local_pkt(2026, 12, 30, 10, 12))
        self.post(
            ident=712,
            conversation="Ada Lovelace",
            sender="Ada Lovelace",
            title="Dinner?",
            text="Are we still on for 7? I booked the window table.",
        )
        updated = self.wait_until(
            lambda x: x if "13 copies" in x else None,
            12,
            overlay=False,
        )
        if updated is None:
            updated = self.dump_xml()
        self.require("13 copies" in updated, "TC-10 thirteenth in place", "open Inbox updates 12 -> 13 copies without a duplicate row")
        self.require("12 copies" not in updated, "TC-10 no stale count", "old 12 copies label is gone")
        rows_after = [
            row
            for row in self.db_rows()
            if row["id"] in set(repeat_ids) | {r["id"] for r in self.db_rows() if row["repeat_key"] == next(iter(keys))}
        ]
        all_rows = self.db_rows()
        ada_rows = [row for row in all_rows if row["repeat_key"] == next(iter(keys))]
        self.require(len(ada_rows) == 13, "TC-10 archive 13 rows", f"archive still has {len(ada_rows)} separate Ada rows")

        # Search / copies consistency (TC-18 and TC-13).
        self.search("Linus")
        linus_xml = self.wait_for_inbox_text("2 copies", 8) or self.dump_xml()
        self.require(
            "Weekend Trip" in linus_xml and "2 copies" in linus_xml and "Grace Hopper" in linus_xml and "Linus" in linus_xml,
            "TC-18 search Linus",
            "searching Linus returns the Weekend Trip 2 copies row naming both authors",
        )
        self.require("Ada Lovelace" not in linus_xml, "TC-18 search narrows", "searching Linus excludes the Ada group")
        sheet2 = self.open_copies_sheet("2 copies, show copies", 2)
        if sheet2 is not None:
            self.require(
                "2 copies, newest first" in sheet2 and "Grace Hopper" in sheet2 and "Linus" in sheet2,
                "TC-18 Linus sheet count",
                "copy sheet shows 2 copies with Grace Hopper and Linus",
            )
            self.tap_desc("Close copies", sheet2)
        else:
            self.require(False, "TC-18 Linus sheet count", "2 copies control missing under Linus search")

        self.clear_search()
        self.search("Grace")
        grace_xml = self.wait_for_inbox_text("2 copies", 8) or self.dump_xml()
        self.require(
            "Weekend Trip" in grace_xml and "2 copies" in grace_xml and "Different Grace text" in grace_xml,
            "TC-18 search Grace",
            "searching Grace returns the 2 copies group and the separate Grace row",
        )
        self.clear_search()
        self.search("Parcel")
        parcel_xml = self.wait_for_inbox_text("Parcel is out for delivery", 8) or self.dump_xml()
        self.require(
            "Parcel update" in parcel_xml and "Ada Lovelace" not in parcel_xml,
            "TC-13 search Parcel",
            "searching Parcel returns only the parcel row",
        )
        self.clear_search()
        self.search("Dinner")
        dinner_xml = self.wait_for_inbox_text("13 copies", 8) or self.dump_xml()
        self.require("13 copies" in dinner_xml and "Ada Lovelace" in dinner_xml, "TC-13 search Dinner", "searching Dinner returns the 13 copies group")
        self.clear_search()
        restored = self.dump_xml()
        self.require("13 copies" in restored and "Parcel is out for delivery" in restored, "TC-13 clear search", "clearing search restores all rows")

        # Date Today filter keeps the today group count exact.
        self.apply_filter(date_label="Today")
        filtered = self.dump_xml()
        self.require("13 copies" in filtered and "Parcel is out for delivery" in filtered, "TC-13 Today filter", "Today keeps the 13 copies group and today rows")
        self.clear_filters()
        self.snapshot("repeats-final")

    def group_midnight(self) -> None:
        self.start_group("midnight", local_pkt(2026, 12, 29, 23, 55))
        times = [
            (23, 55, 0), (23, 55, 30), (23, 56, 0), (23, 56, 30), (23, 57, 0),
            (23, 57, 30), (23, 58, 0), (23, 58, 30), (23, 59, 0), (23, 59, 30),
            (23, 59, 59),
        ]
        ids: list[str] = []
        for index, (hour, minute, second) in enumerate(times):
            self.set_clock(local_pkt(2026, 12, 29, hour, minute, second))
            created = self.post(
                ident=800 + index,
                conversation="Ada Lovelace",
                sender="Ada Lovelace",
                title="Midnight?",
                text="Same body across midnight",
            )
            ids += [row["id"] for row in created]
        self.set_clock(local_pkt(2026, 12, 30, 0, 0, 0))
        created = self.post(
            ident=811,
            conversation="Ada Lovelace",
            sender="Ada Lovelace",
            title="Midnight?",
            text="Same body across midnight",
        )
        ids += [row["id"] for row in created]
        rows_by_id = {row["id"]: row for row in self.db_rows()}
        keys = {rows_by_id[row_id]["repeat_key"] for row_id in ids}
        self.require(len(keys) == 1 and len(ids) == 12, "TC-11 archive 12 rows", "12 rows exist with one repeat key across local midnight")
        # Set the inbox's clock to 00:05 on the new day.
        self.set_clock(local_pkt(2026, 12, 30, 0, 5, 0))
        self.relaunch_inbox()
        xml = self.dump_xml()
        self.require("11 copies" in xml, "TC-11 11 copies row", "29 December row shows 11 copies")
        self.require("12 copies" not in xml, "TC-11 not one x12", "never one 12 copies row")
        rows = self.collect_rows()
        self.require(any("11 copies" in row for row in rows), "TC-11 split rows", "collecting all rows finds the 11 copies row")
        self.require(
            any("Same body across midnight" in row and "11 copies" not in row and "00:00" in row for row in rows),
            "TC-11 1 copy row", "30 December row shows a single 00:00 copy",
        )
        # Tap 11 copies and ensure it lists exactly 11 copies.
        sheet = self.open_copies_sheet("11 copies, show copies", 11, scroll=True)
        if sheet is not None:
            self.require("11 copies, newest first" in sheet, "TC-11 sheet 11", "tapping 11 copies lists 11 copies")
            self.require("00:00" not in sheet, "TC-11 sheet own day", "the 11 copies sheet contains only 29 December copies")
            self.tap_desc("Close copies", sheet)
        else:
            self.require(False, "TC-11 sheet 11", "11 copies control not visible")
        # Today filter returns only the new-day single copy.
        self.apply_filter(date_label="Today")
        today_xml = self.dump_xml()
        self.require("11 copies" not in today_xml and "Same body across midnight" in today_xml, "TC-11 Today filter", "Today returns only the 30 December copy")
        self.clear_filters()

    def group_page(self) -> None:
        self.start_group("page", local_pkt(2026, 12, 30, 11, 0))
        group_ids: list[str] = []
        for index in range(12):
            created = self.post(
                ident=900 + index,
                conversation="Ada Lovelace",
                sender="Ada Lovelace",
                title="Dinner?",
                text="Table for two at 7",
            )
            group_ids += [row["id"] for row in created]
        self.set_clock(local_pkt(2026, 12, 30, 12, 0))
        for index in range(41):
            self.post(
                ident=950 + index,
                title=f"Parcel update {index + 1:02d}",
                text=f"Unique parcel body {index + 1:02d}",
            )
        all_rows = self.collect_rows(max_swipes=30)
        ada_rows = [desc for desc in all_rows if "Ada Lovelace" in desc]
        self.require(
            len(ada_rows) == 1 and "12 copies" in ada_rows[0],
            "TC-12 page boundary count",
            f"one Ada row across pages with 12 copies (found {len(ada_rows)} Ada rows)",
        )
        self.require(
            not any("3 copies" in desc for desc in all_rows),
            "TC-12 no duplicate group row",
            "no second 3 copies row appears on page 2",
        )
        parcel_rows = [desc for desc in all_rows if "Unique parcel body" in desc]
        self.require(len(parcel_rows) == 41, "TC-12 41 unique rows", f"all 41 unique parcel rows loaded (found {len(parcel_rows)})")
        self.require(len(all_rows) == 42, "TC-12 distinct rows", f"42 distinct rows total (found {len(all_rows)})")
        # Search Dinner keeps the x12 group.
        self.search("Dinner")
        dinner_xml = self.wait_for_inbox_text("12 copies", 8) or self.dump_xml()
        self.require("12 copies" in dinner_xml and "Parcel update" not in dinner_xml, "TC-12 search group", "search Dinner returns the 12 copies row only")
        self.clear_search()
        # Sheet lists 12 copies (search Dinner narrows the row without changing its count).
        self.search("Dinner")
        self.wait_for_inbox_text("12 copies", 8)
        sheet = self.open_copies_sheet("12 copies, show copies", 12)
        if sheet is not None:
            self.require("12 copies, newest first" in sheet, "TC-12 sheet 12", "tapping x12 lists all 12 copies")
            self.tap_desc("Close copies", sheet)
        else:
            self.require(False, "TC-12 sheet 12", "12 copies control not found under Dinner search")
        self.clear_search()
        self.snapshot("page-final")

    def group_mixed_tags(self) -> None:
        self.start_group("mixedtags", local_pkt(2026, 12, 30, 14, 0))
        ids: list[str] = []
        body = "Dinner due 2026-12-31, table for two at 7"
        for index in range(12):
            self.set_clock(local_pkt(2026, 12, 30, 14, index, 0))
            created = self.post(
                ident=1100 + index,
                conversation="Weekend Trip",
                sender="Ada Lovelace",
                title="Dinner plans",
                text=body,
            )
            ids += [row["id"] for row in created]
        self.require(
            len(ids) == 12,
            "TC-13 mixed-tag captures",
            "12 identical captures archived for mixed Quiet and Needs you checks",
        )

        # Open once and let the real on-device derivation write the due date from message text.
        self.relaunch_inbox()
        quoted = ",".join(f"'{row_id}'" for row_id in ids)
        id_set = set(ids)
        derived_due: set[str] = set()
        deadline = time.time() + 25
        while time.time() < deadline:
            output = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT source_item_id || '|' || COALESCE(due_at, '') FROM relay_events "
                f"WHERE source_item_id IN ({quoted});\n",
            )
            derived_due = {
                line.split("|", 1)[0]
                for line in output.splitlines()
                if "|" in line and line.split("|", 1)[1]
            }
            if len(derived_due & id_set) == len(ids):
                break
            time.sleep(0.7)
        self.require(
            len(derived_due & id_set) == len(ids),
            "TC-13 derived Needs you dates",
            f"{len(derived_due & id_set)} of 12 captures got a derived due date from message text",
        )

        # Mark one copy quiet by recording the same quiet history row a matching rule writes.
        rows_by_id = {row["id"]: row for row in self.db_rows()}
        quiet_id = ids[9]
        tenant = rows_by_id[quiet_id]["tenant"]
        decided_ms = local_pkt(2026, 12, 30, 14, 9) * 1000
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.app_sql(
            "databases/relay-capture.db",
            "INSERT OR REPLACE INTO silence_outcome_history "
            "(tenant_id, envelope_id, application_id, filter_rule_id, decision, decided_at) "
            f"VALUES ('{tenant}', '{quiet_id}', '{FIXTURE_PACKAGE}', "
            f"'synthetic-mixed-tag', 'dismissed', {decided_ms});\n",
        )
        self.relaunch_inbox()
        xml = self.dump_xml()
        rows = self.row_descs(xml)
        self.require(
            any("12 copies" in desc and "Needs you" in desc and "Quiet" not in desc for desc in rows),
            "TC-13 mixed tags in All",
            "All keeps the 12 copies row with Needs you and no Quiet tag when one copy is quiet",
        )
        self.require(
            any("12 copies" in desc and "Due" in desc for desc in rows),
            "TC-13 Needs you due reason",
            "the grouped row shows the derived due reason from the message text",
        )
        sheet = self.open_copies_sheet("12 copies, show copies", 12)
        if sheet is not None:
            copies = self.copy_descs(sheet)
            quiet_copies = [desc for desc in copies if "Quiet" in desc]
            needs_copies = [desc for desc in copies if "Needs you" in desc]
            self.require(
                "12 copies, newest first" in sheet,
                "TC-13 sheet count",
                "tapping the grouped row lists 12 copies",
            )
            self.require(
                len(quiet_copies) == 1,
                "TC-13 sheet quiet copy",
                f"visible copy list marks exactly one quiet copy (found {len(quiet_copies)})",
            )
            self.require(
                len(copies) > 0 and len(needs_copies) == len(copies),
                "TC-13 sheet needs copies",
                f"visible copies carry Needs you ({len(needs_copies)} of {len(copies)})",
            )
            self.tap_desc("Close copies", sheet)
        else:
            self.require(False, "TC-13 sheet count", "12 copies control not found")

        self.require(self.tap_inbox_list("Quiet"), "TC-13 Quiet tab", "Quiet list control is available")
        quiet_xml = self.wait_until(
            lambda x: x
            if "12 copies" not in x and "Dinner due 2026-12-31" in x
            else None,
            8,
            overlay=False,
        ) or self.dump_xml()
        quiet_rows = self.row_descs(quiet_xml)
        self.require(
            len(quiet_rows) == 1
            and "Quiet" in quiet_rows[0]
            and "12 copies" not in quiet_rows[0]
            and "Dinner due 2026-12-31" in quiet_rows[0],
            "TC-13 Quiet list x1",
            "Quiet lists only the single quiet copy without a 12 copies count",
        )
        self.require(self.tap_inbox_list("Needs you"), "TC-13 Needs you tab", "Needs you list control is available")
        needs_xml = self.wait_for_inbox_text("12 copies", 8) or self.dump_xml()
        needs_rows = self.row_descs(needs_xml)
        self.require(
            any("12 copies" in desc and "Needs you" in desc for desc in needs_rows),
            "TC-13 Needs you list x12",
            "Needs you lists the full 12 copies group",
        )
        self.snapshot("mixedtags-final")

    def group_unknown(self) -> None:
        self.start_group("unknown", local_pkt(2026, 12, 30, 9, 0))
        self.post(ident=1001, no_title=True, no_text=True)
        self.adb_quiet("uninstall", FIXTURE_PACKAGE)
        self.relaunch_inbox()
        xml = self.dump_xml()
        rows = self.row_descs(xml)
        self.require(
            any(desc.startswith("Unknown app.") and "No text saved" in desc for desc in rows),
            "TC-06 unknown app fallback",
            "uninstalled fixture row shows Unknown app and saved-message fallback",
        )
        self.require(
            FIXTURE_PACKAGE not in xml,
            "TC-06 unknown app hides package",
            "raw package id is not shown when the app label is gone",
        )
        self.snapshot("unknown-app")
        # Reinstall fixture for any later use.
        fixture_apk = Path.home() / ".bloks/relay-emulator/apks/notification-fixture.apk"
        self.adb_quiet("install", "-r", str(fixture_apk))

    # ---- message screen helpers ---------------------------------------------------------------
    def screen_size(self) -> tuple[int, int]:
        if self._screen_size is None:
            output = self.adb_quiet("shell", "wm size")
            match = re.search(r"(\d+)x(\d+)", output)
            self._screen_size = (int(match.group(1)), int(match.group(2))) if match else (1080, 2400)
        return self._screen_size

    def find_visible(
        self,
        xml: str,
        *,
        text: str | None = None,
        desc: str | None = None,
        contains: str | None = None,
    ) -> ET.Element | None:
        width, height = self.screen_size()
        for node in self.nodes(xml):
            bounds = parse_bounds(node)
            if bounds is None:
                continue
            # Keep targets above the bottom gesture/navigation inset; a control clipped exactly at
            # the viewport edge is not fully visible yet and still needs scrolling into view.
            if bounds[0] < 0 or bounds[1] < 0 or bounds[2] > width + 1 or bounds[3] > height - 64:
                continue
            if bounds[3] <= bounds[1]:
                continue
            if text is not None and node.attrib.get("text") != text:
                continue
            if desc is not None and node.attrib.get("content-desc") != desc:
                continue
            if contains is not None and contains not in (
                node.attrib.get("text", "") + "\n" + node.attrib.get("content-desc", "")
            ):
                continue
            return node
        return None

    def find_visible_label(self, xml: str, label: str) -> ET.Element | None:
        node = self.find_visible(xml, desc=label)
        if node is None:
            node = self.find_visible(xml, text=label)
        return node

    def scroll_detail_to(
        self,
        *,
        text: str | None = None,
        desc: str | None = None,
        contains: str | None = None,
        label: str | None = None,
        max_swipes: int = 80,
    ) -> tuple[str, ET.Element | None]:
        xml = self.dump_xml()
        for _ in range(max_swipes + 1):
            if label is not None:
                node = self.find_visible_label(xml, label)
            else:
                node = self.find_visible(xml, text=text, desc=desc, contains=contains)
            if node is not None:
                return xml, node
            self.shell("input swipe 540 1950 540 350 220")
            time.sleep(0.55)
            xml = self.dump_xml()
        return xml, None

    def scroll_button_fully_visible(self, desc: str, max_swipes: int = 40) -> tuple[str, ET.Element | None]:
        width, height = self.screen_size()
        xml = self.dump_xml()
        for _ in range(max_swipes + 1):
            node = self.find_node(xml, desc=desc)
            bounds = parse_bounds(node) if node is not None else None
            if (
                node is not None
                and bounds is not None
                and bounds[0] >= 0
                and bounds[1] >= 0
                and bounds[2] <= width + 1
                and bounds[3] <= height - 64
            ):
                return xml, node
            self.shell("input swipe 540 1950 540 350 220")
            time.sleep(0.55)
            xml = self.dump_xml()
        return xml, None

    def open_message_detail(self, needle: str, timeout: float = 15) -> str:
        xml = self.dump_xml()
        row = self.find_node(xml, contains=needle)
        if row is None:
            self.relaunch_inbox()
            for _ in range(20):
                xml = self.dump_xml()
                row = self.find_node(xml, contains=needle)
                if row is not None:
                    break
                self.swipe("up")
        if row is None:
            raise CheckFailure(f"message row not found in inbox: {needle}")
        self.tap_node(row)

        def loaded(candidate: str):
            # Long messages push the bottom controls out of the rendered tree until scrolled, so
            # opening only requires the frame and the message body.
            if "Go back" in candidate and "Message" in candidate and needle in candidate:
                return candidate
            return None

        detail = self.wait_until(loaded, timeout, overlay=False)
        if detail is None:
            self.snapshot(f"detail-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure(f"message screen did not open for {needle!r}")
        return detail

    def foreground_contains(self, package: str, needle: str, timeout: float = 10) -> str | None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            activity = self.adb_quiet("shell", "dumpsys activity activities")
            resumed = [
                line.strip()
                for line in activity.splitlines()
                if "ResumedActivity" in line and package in line
            ]
            xml = self.dump_xml() if resumed else ""
            if resumed and needle in xml:
                return resumed[0]
            if not resumed:
                window = self.adb_quiet("shell", "dumpsys window")
                focused = [
                    line.strip()
                    for line in window.splitlines()
                    if ("mCurrentFocus" in line or "mFocusedApp" in line) and package in line
                ]
                if focused:
                    xml = self.dump_xml()
                    if needle in xml:
                        return focused[0]
            time.sleep(0.5)
        return None

    def message_text_node(self, xml: str, prefix: str) -> ET.Element | None:
        for node in self.nodes(xml):
            if node.attrib.get("class", "").endswith("TextView") and node.attrib.get("text", "").startswith(prefix):
                return node
        return None

    def back_to_inbox(self) -> None:
        xml = self.dump_xml()
        if not self.tap_desc("Go back", xml):
            self.shell("input keyevent 4")
        if not self.wait_until(
            lambda candidate: candidate if "Search the inbox" in candidate else None,
            12,
            overlay=False,
        ):
            self.snapshot(f"back-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("could not return to the inbox")

    def open_settings(self) -> str:
        if not self.tap_tab("Settings"):
            raise CheckFailure("Settings tab not found")
        xml = self.wait_until(
            lambda candidate: candidate
            if "Settings" in candidate
            and (
                ("Notification access" in candidate and "Apps" in candidate)
                or ("Appearance" in candidate and "Model on this phone" in candidate)
            )
            else None,
            15,
            overlay=False,
        )
        if xml is None:
            self.snapshot(f"settings-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("Settings screen did not open")
        return xml

    def resumed_package(self) -> str:
        out = self.adb_quiet(
            "shell",
            "dumpsys activity activities 2>/dev/null "
            "| grep -m1 -E 'mResumedActivity|topResumedActivity|ResumedActivity'",
        )
        match = re.search(r"u\d+ ([A-Za-z0-9_.]+)/", out)
        if match is None:
            match = re.search(r" ([A-Za-z0-9_.]+)/[.]", out)
        return match.group(1) if match else ""

    def battery_exempt(self) -> bool:
        out = self.adb_quiet(
            "shell",
            "dumpsys deviceidle whitelist 2>/dev/null | grep -c com.redsteadz.relay",
        ).strip()
        try:
            return int(out) > 0
        except ValueError:
            return "com.redsteadz.relay" in out

    def set_battery_exempt(self, enabled: bool) -> None:
        sign = "+" if enabled else "-"
        self.adb_quiet("shell", f"dumpsys deviceidle whitelist {sign}com.redsteadz.relay")
        time.sleep(0.5)

    def open_new_settings(self, timeout: float = 15) -> str:
        """Settings on a build with the capture rows (cc6a730 and later)."""
        if not self.tap_tab("Settings"):
            raise CheckFailure("Settings tab not found")
        xml = self.wait_until(
            lambda candidate: candidate
            if "Notification access" in candidate
            and "Run in background" in candidate
            and "Apps" in candidate
            and "Notification access, Checking" not in candidate
            else None,
            timeout,
            overlay=False,
        )
        if xml is None:
            self.snapshot(f"new-settings-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("new Settings capture rows did not appear")
        return xml

    def find_node_prefix(
        self, xml: str, prefix: str, *, class_suffix: str | None = None
    ) -> ET.Element | None:
        for node in self.nodes(xml):
            if parse_bounds(node) is None:
                continue
            if class_suffix is not None and not node.attrib.get("class", "").endswith(class_suffix):
                continue
            if node.attrib.get("content-desc", "").startswith(prefix) or node.attrib.get(
                "text", ""
            ).startswith(prefix):
                return node
        return None

    def capture_rows_present(self, xml: str) -> bool:
        return (
            "Notification access" in xml
            and "Run in background" in xml
            and self.find_node_prefix(xml, "Apps, ") is not None
        )

    def open_apps_screen(self, timeout: float = 15) -> str:
        screen = self.open_new_settings(timeout)
        row = None
        for node in self.nodes(screen):
            if node.attrib.get("content-desc", "").startswith("Apps, "):
                row = node
                break
        if row is None:
            self.snapshot(f"apps-row-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("Settings Apps row not found")
        self.tap_node(row)
        apps = self.wait_until(
            lambda candidate: candidate
            if "Search apps" in candidate and "Apps" in candidate and "Back" in candidate
            else None,
            timeout,
            overlay=False,
        )
        if apps is None:
            self.snapshot(f"apps-screen-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("Apps screen did not open from Settings")
        return apps

    def search_apps_screen(self, query: str) -> str:
        xml = self.dump_xml()
        search = self.find_node(xml, desc="Search apps")
        if search is None:
            search = next(
                (n for n in self.nodes(xml) if n.attrib.get("class", "").endswith("EditText")),
                None,
            )
        if search is None:
            self.snapshot(f"apps-search-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("Search apps field not found")
        self.tap_node(search)
        time.sleep(0.4)
        self.shell("input keyevent 123")
        self.shell("for i in $(seq 1 60); do input keyevent 67; done")
        time.sleep(0.3)
        self.shell("input text " + query.replace(" ", "%s"))
        time.sleep(1.0)
        self.dismiss_keyboard()
        time.sleep(0.3)
        return self.dump_xml()

    def wait_disabled_prefs(self, package: str, should_be_off: bool, timeout: float = 12) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            disabled = self.disabled_packages_from_prefs()
            if (package in disabled) == should_be_off:
                return True
            time.sleep(0.5)
        return False

    def toggle_app_via_apps_screen(
        self, package: str, label: str, query: str, enabled: bool
    ) -> str:
        """Turn one app on/off in Settings > Apps (new path) and return to Settings."""
        self.open_apps_screen()
        screen = self.search_apps_screen(query)
        switch = None
        for node in self.nodes(screen):
            if not node.attrib.get("class", "").endswith("Switch"):
                continue
            combined = f"{node.attrib.get('text', '')} {node.attrib.get('content-desc', '')}"
            if label in combined or package in combined:
                switch = node
                break
        if switch is None:
            self.snapshot(f"apps-switch-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure(f"switch for {label!r} not found in Apps screen")
        self.tap_node(switch)
        if not self.wait_disabled_prefs(package, not enabled):
            self.snapshot(f"apps-toggle-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure(f"Apps screen did not save {label!r} enabled={enabled}")
        time.sleep(0.7)
        if not self.tap_desc("Back"):
            self.shell("input keyevent 4")
        back = self.wait_until(
            lambda candidate: candidate
            if "Notification access" in candidate and "Run in background" in candidate else None,
            12,
            overlay=False,
        )
        if back is None:
            self.snapshot(f"apps-back-settings-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("did not return to Settings from Apps")
        return back

    def wait_text_with_scroll(self, needle: str, timeout: float = 12) -> str:
        deadline = time.time() + timeout
        while time.time() < deadline:
            xml = self.dump_xml()
            if needle in xml:
                return xml
            self.shell("input swipe 540 600 540 1700 300")
            time.sleep(0.45)
            xml = self.dump_xml()
            if needle in xml:
                return xml
            self.shell("input swipe 540 1700 540 600 300")
            time.sleep(0.45)
        return self.dump_xml()

    def seed_second_profile(self, captured_ms: int, captured_iso: str) -> None:
        self.write_app_sql(
            "databases/relay-capture.db",
            f"""
INSERT OR REPLACE INTO capture_archive
  (tenant_id, envelope_id, source_kind, captured_at, byte_count, completeness,
   group_key, group_summary, repeat_key)
VALUES
  ('{SECOND_PROFILE}', '{SECOND_PROFILE_ARCHIVE_ID}', 'notification', {captured_ms}, 0,
   'derived-only', NULL, 0, NULL);
""",
        )
        self.write_app_sql(
            "files/SQLite/relay-local.db",
            f"""
INSERT OR REPLACE INTO source_items
  (tenant_id, id, source, application_id, sender, subject, occurred_at, captured_at,
   processed_at, raw_expires_at, attributes, content_fingerprint, created_at, profile_id,
   archive_id)
VALUES
  ('{SECOND_PROFILE}', '{SECOND_PROFILE_ARCHIVE_ID}', 'notification', '{FIXTURE_PACKAGE}',
   'Second Profile', 'Second profile saved message', '{captured_iso}', '{captured_iso}',
   NULL, NULL, '{{}}', NULL, '{captured_iso}', '{SECOND_PROFILE}',
   '{SECOND_PROFILE_ARCHIVE_ID}');
""",
        )

    def inbox_tab_icon_check(self, name: str) -> tuple[bool, str]:
        """Check the Inbox tab icon exists in the UI tree and is visibly drawn on screen."""
        directory = self.out / "evidence" / self.current_group
        (directory / "screenshots").mkdir(parents=True, exist_ok=True)
        (directory / "ui").mkdir(parents=True, exist_ok=True)
        png = directory / "screenshots" / f"{name}.png"
        with png.open("wb") as handle:
            subprocess.run(
                ["adb", "-s", SERIAL, "exec-out", "screencap", "-p"],
                stdout=handle,
                stderr=subprocess.DEVNULL,
                timeout=60,
            )
        xml = self.dump_xml()
        (directory / "ui" / f"{name}.xml").write_text(xml, encoding="utf-8")
        tab_bounds = None
        for node in self.nodes(xml):
            if node.attrib.get("content-desc") != "Inbox":
                continue
            bounds = parse_bounds(node)
            if bounds is not None and bounds[1] >= 1900:
                tab_bounds = bounds
                break
        if tab_bounds is None:
            return False, "Inbox tab missing from the UI tree"
        icon_bounds = None
        for node in self.nodes(xml):
            node_class = node.attrib.get("class", "")
            if "SvgView" not in node_class and "ImageView" not in node_class:
                continue
            bounds = parse_bounds(node)
            if bounds is None:
                continue
            if (
                bounds[0] >= tab_bounds[0]
                and bounds[2] <= tab_bounds[2]
                and bounds[1] >= tab_bounds[1]
                and bounds[3] <= tab_bounds[3]
                and bounds[2] > bounds[0]
                and bounds[3] > bounds[1]
            ):
                if icon_bounds is None or (
                    (bounds[2] - bounds[0]) * (bounds[3] - bounds[1])
                    > (icon_bounds[2] - icon_bounds[0]) * (icon_bounds[3] - icon_bounds[1])
                ):
                    icon_bounds = bounds
        if icon_bounds is None:
            return False, "Inbox tab has no icon view in the UI tree"
        try:
            from PIL import Image
        except ImportError as error:  # pragma: no cover - Pillow is in the QA environment
            raise CheckFailure("Pillow is required for screenshot colour checks") from error
        image = Image.open(png).convert("RGB")
        background_counts: dict[tuple[int, int, int], int] = {}
        for y in range(tab_bounds[1], tab_bounds[3]):
            for x in range(tab_bounds[0], tab_bounds[2]):
                pixel = image.getpixel((x, y))
                background_counts[pixel] = background_counts.get(pixel, 0) + 1
        background = max(background_counts, key=background_counts.get)
        drawn = 0
        total = 0
        for y in range(icon_bounds[1], icon_bounds[3]):
            for x in range(icon_bounds[0], icon_bounds[2]):
                pixel = image.getpixel((x, y))
                total += 1
                if max(
                    abs(pixel[0] - background[0]),
                    abs(pixel[1] - background[1]),
                    abs(pixel[2] - background[2]),
                ) > 24:
                    drawn += 1
        detail = f"Inbox tab icon drawn: {drawn}/{total} px at {icon_bounds}"
        return drawn >= 200, detail

    def group_tab_probe(self) -> None:
        """Repeat the two-row immediate Settings tap probe and count crashes."""
        trials = int(os.environ.get("RELAY_TAB_PROBE_TRIALS", "10"))
        self.set_timezone()
        self.wake_screen()
        results: list[tuple[int, str, str]] = []
        for trial in range(1, trials + 1):
            self.current_group = f"tab-probe-{trial}"
            self.set_clock(local_pkt(2027, 1, 1, 11, trial))
            before_buffer = self.crash_buffer()
            before_count = self.relay_crash_count(before_buffer)
            outcome = "pass"
            detail = ""
            try:
                self.launch_to_inbox(fresh=True)
                self.post(ident=2100, conversation="Probe One", sender="Probe One", title="Probe One", text="Probe row one.")
                self.post(ident=2101, conversation="Probe Two", sender="Probe Two", title="Probe Two", text="Probe row two.")
                self.relaunch_inbox()
                rows = self.wait_until(
                    lambda candidate: candidate
                    if "Probe One" in candidate and "Probe Two" in candidate
                    else None,
                    15,
                    overlay=False,
                )
                if rows is None:
                    outcome = "miss"
                    detail = "rows did not appear within 15s"
                else:
                    settings_node = None
                    for node in self.nodes(rows):
                        label = node.attrib.get("text", "") or node.attrib.get("content-desc", "")
                        bounds = parse_bounds(node)
                        if label == "Settings" and bounds is not None and bounds[1] >= 1900 and bounds[3] > bounds[1]:
                            settings_node = node
                            break
                    if settings_node is None:
                        settings_node = self.find_node(rows, desc="Settings", bottom_only=True)
                    if settings_node is None:
                        outcome = "miss"
                        detail = "Settings tab not found in the rows XML"
                    else:
                        self.tap_node(settings_node)
                        deadline = time.time() + 11
                        while time.time() < deadline:
                            current_buffer = self.crash_buffer()
                            if self.relay_crash_count(current_buffer) > before_count:
                                outcome = "crash"
                                # The crash buffer is cumulative, so the newest crash is the
                                # last matching line, not the first one from an earlier trial.
                                detail = next(
                                    (
                                        line.strip()
                                        for line in reversed(current_buffer.splitlines())
                                        if "FATAL EXCEPTION" in line
                                        or "Unable to find viewState" in line
                                    ),
                                    "Relay crash buffer entry",
                                )
                                evidence = self.out / "evidence" / self.current_group / "logs"
                                evidence.mkdir(parents=True, exist_ok=True)
                                (evidence / "crash-buffer.log").write_text(
                                    current_buffer, encoding="utf-8"
                                )
                                (evidence / "activity-exit-info.txt").write_text(
                                    self.activity_exit_info(), encoding="utf-8"
                                )
                                break
                            time.sleep(1.0)
                        if outcome == "pass":
                            xml = self.dump_xml()
                            activity = self.adb_quiet("shell", "dumpsys activity activities | grep -m1 ResumedActivity")
                            alive = self.adb_quiet("shell", "pidof com.redsteadz.relay").strip()
                            if (
                                bool(alive)
                                and "com.redsteadz.relay" in activity
                                and "Appearance" in xml
                                and "Storage" in xml
                            ):
                                icon_ok, icon_detail = self.inbox_tab_icon_check(
                                    f"trial-{trial}-settings"
                                )
                                if icon_ok:
                                    outcome = "pass"
                                    detail = f"Settings opened without a crash; {icon_detail}"
                                    self.log(f"PASS tab-probe-{trial} inbox icon: {icon_detail}")
                                else:
                                    outcome = "missing-icon"
                                    detail = icon_detail
                                    self.log(f"FAIL tab-probe-{trial} inbox icon: {icon_detail}")
                            else:
                                outcome = "miss"
                                detail = (
                                    f"Relay alive={bool(alive)} activity={activity.strip()!r} "
                                    f"Settings screen markers present={"Appearance" in xml and "Storage" in xml}"
                                )
            except Exception as error:  # noqa: BLE001 - one trial's harness issue must not stop the probe
                outcome = "error"
                detail = repr(error)
                self.snapshot(f"trial-{trial}-error", include_full_logcat=True)
            self.log(f"TABPROBE {trial}/{trials}: {outcome}: {detail}")
            results.append((trial, outcome, detail))
        self.current_group = "tab-probe"
        crashes = sum(1 for _, outcome, _ in results if outcome == "crash")
        missing_icons = sum(1 for _, outcome, _ in results if outcome == "missing-icon")
        misses = sum(1 for _, outcome, _ in results if outcome in ("miss", "error"))
        passes = sum(1 for _, outcome, _ in results if outcome == "pass")
        summary = (
            f"TABPROBE SUMMARY: trials={trials} crashes={crashes} missing_icons={missing_icons} "
            f"misses={misses} passes={passes}\n"
            + "\n".join(f"{trial}\t{outcome}\t{detail}" for trial, outcome, detail in results)
            + "\n"
        )
        (self.out / "probe-summary.txt").write_text(summary, encoding="utf-8")
        self.log(
            f"TABPROBE SUMMARY: trials={trials} crashes={crashes} missing_icons={missing_icons} "
            f"misses={misses} passes={passes}"
        )
        self.require(
            crashes == 0 and missing_icons == 0 and misses == 0 and passes == trials,
            "tab probe",
            f"{crashes} crash(es), {missing_icons} missing icon(s), {misses} miss(es), "
            f"{passes}/{trials} clean Settings opens with visible Inbox icon",
        )

    # ---- phone update: seed old build, then check the upgraded install ------------------------
    def resume_session(self, name: str, clock_epoch: int) -> None:
        """Start a group on data the previous install or group already saved (never pm clear)."""
        self.current_group = name
        self.log(f"=== group {name} ===")
        self.set_timezone()
        self.set_clock(clock_epoch)
        self.wake_screen()
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()

    def open_today(self) -> str:
        if not self.tap_tab("Today"):
            raise CheckFailure("Today tab not found")
        xml = self.wait_until(
            lambda candidate: candidate
            if "captured" in candidate and "filed" in candidate and "Top sources" in candidate
            else None,
            15,
            overlay=False,
        )
        if xml is None:
            self.snapshot(f"today-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("Today screen did not open")
        return xml

    @staticmethod
    def today_tile_counts(xml: str) -> tuple[int | None, int | None, int | None]:
        captured = needs = filed = None
        for element in ET.fromstring(xml).iter("node"):
            desc = element.attrib.get("content-desc", "")
            match = re.fullmatch(r"(\d+) messages? captured today", desc)
            if match:
                captured = int(match.group(1))
                continue
            match = re.fullmatch(r"(\d+) messages? needs? you", desc)
            if match:
                needs = int(match.group(1))
                continue
            match = re.fullmatch(r"(\d+) filed today", desc)
            if match:
                filed = int(match.group(1))
        return captured, needs, filed

    def wait_today_counts(
        self, name: str, captured: int, needs: int, filed: int
    ) -> str:
        deadline = time.time() + 20
        last = ""
        counts: tuple[int | None, int | None, int | None] = (None, None, None)
        while time.time() < deadline:
            last = self.dump_xml()
            counts = self.today_tile_counts(last)
            if counts == (captured, needs, filed):
                break
            time.sleep(0.8)
        self.require(
            counts == (captured, needs, filed),
            name,
            f"Today shows captured/needs you/filed {counts} (expected {captured}/{needs}/{filed})",
        )
        return last

    def group_today_probe(self) -> None:
        """Repeat fresh Inbox-to-Today launches on saved data, keeping the full log for each.

        Expects the seeded five-message store from update-seed, after the new APK is installed
        over the old one. A trial only passes when Today shows the real counts and source card
        and the full app log contains no database.archive_* error; a crash, the retry screen,
        wrong numbers, a missing screen or any archive read error in the log all fail the probe.
        """
        trials = int(os.environ.get("RELAY_TODAY_PROBE_TRIALS", "40"))
        self.current_group = "today-probe"
        self.log("=== group today-probe ===")
        self.set_timezone()
        self.wake_screen()
        evidence = self.out / "evidence" / "today-probe"
        evidence.mkdir(parents=True, exist_ok=True)
        seed_state: dict[str, object] = {}
        seed_path = self.out / "seed-state.json"
        if seed_path.exists():
            seed_state = json.loads(seed_path.read_text(encoding="utf-8"))
        configured_counts = seed_state.get("today_counts", [5, 1, 4])
        if isinstance(configured_counts, dict):
            expected_counts = (
                int(configured_counts.get("captured", 5)),
                int(configured_counts.get("needs", 1)),
                int(configured_counts.get("filed", 4)),
            )
        else:
            values = list(configured_counts)  # type: ignore[arg-type]
            expected_counts = (int(values[0]), int(values[1]), int(values[2]))
        expected_source = str(
            seed_state.get("source_card", f"{FIXTURE_LABEL}, 5 today, needs you")
        )
        strict_db = os.environ.get("RELAY_TODAY_PROBE_STRICT_DB", "") == "1"
        results: list[tuple[int, str, str]] = []
        database_events: list[str] = []
        database_trials: list[int] = []
        retry_notes: list[str] = []
        for trial in range(1, trials + 1):
            self.current_group = f"today-probe-{trial}"
            self.set_clock(local_pkt(2027, 1, 1, 12, trial))
            self.adb_quiet("shell", f"am force-stop {PACKAGE}")
            self.adb_quiet("logcat", "-c")
            self.adb_quiet("logcat", "-b", "crash", "-c")
            time.sleep(0.6)
            before_count = self.relay_crash_count()
            outcome = "pass"
            detail = ""
            xml = ""
            full = ""
            try:
                self.launch_direct()
                self._finish_launch_to_inbox()
            except CheckFailure as error:
                outcome = "miss"
                detail = f"launch to Inbox failed: {error}"
                xml = self.dump_xml()
            if outcome == "pass":
                if not self.tap_tab("Today"):
                    outcome = "miss"
                    detail = "Today tab not found"
                else:
                    deadline = time.time() + 15
                    last_counts: tuple[int | None, int | None, int | None] = (None, None, None)
                    settled = False
                    crashed = False
                    while time.time() < deadline:
                        xml = self.dump_xml()
                        crash_text = self.crash_buffer()
                        if self.relay_crash_count(crash_text) > before_count:
                            crashed = True
                            crash_line = next(
                                (
                                    line.strip()
                                    for line in reversed(crash_text.splitlines())
                                    if "FATAL EXCEPTION" in line
                                    or "Unable to find viewState" in line
                                ),
                                "Relay crash buffer entry",
                            )
                            detail = crash_line
                            (evidence / f"trial-{trial}-crash.log").write_text(
                                crash_text, encoding="utf-8"
                            )
                            (evidence / f"trial-{trial}-activity-exit-info.txt").write_text(
                                self.activity_exit_info(), encoding="utf-8"
                            )
                            break
                        if "Couldn't open today." in xml or "Try again" in xml:
                            outcome = "error"
                            break
                        last_counts = self.today_tile_counts(xml)
                        if (
                            last_counts == expected_counts
                            and "Top sources" in xml
                            and expected_source in xml
                        ):
                            detail = (
                                f"Today shows captured/needs you/filed {last_counts[0]}/"
                                f"{last_counts[1]}/{last_counts[2]} and old source card"
                            )
                            settled = True
                            break
                        time.sleep(0.7)
                    if crashed:
                        outcome = "crash"
                    elif outcome == "error":
                        pass
                    elif settled:
                        outcome = "pass"
                    elif "Couldn't open today." in xml or "Try again" in xml:
                        outcome = "error"
                    elif last_counts != (None, None, None):
                        outcome = "wrong-numbers"
                        detail = (
                            f"Today shows {last_counts} without expected 5/1/4 and "
                            "old source card"
                        )
                    else:
                        outcome = "miss"
                        detail = "Today content did not appear within 15s"
            if outcome == "error":
                try:
                    png = evidence / f"trial-{trial}-error.png"
                    with png.open("wb") as handle:
                        subprocess.run(
                            ["adb", "-s", SERIAL, "exec-out", "screencap", "-p"],
                            stdout=handle,
                            stderr=subprocess.DEVNULL,
                            timeout=60,
                        )
                except Exception:
                    pass
            time.sleep(1.2)
            full = self.full_logcat()
            (evidence / f"trial-{trial}-full.log").write_text(full, encoding="utf-8")
            (evidence / f"trial-{trial}-ui.xml").write_text(xml or self.dump_xml(), encoding="utf-8")
            db_lines = [line for line in full.splitlines() if "database." in line]
            events = sorted(
                set(re.findall(r'"event":"(database\.[^"]+)"', "\n".join(db_lines)))
            )
            archive_events = [event for event in events if event.startswith("database.archive_")]
            if db_lines:
                (evidence / f"trial-{trial}-database-lines.txt").write_text(
                    "\n".join(db_lines) + "\n", encoding="utf-8"
                )
                database_trials.append(trial)
            database_events.extend(events)
            if outcome == "error" or archive_events:
                # On any archive error or Try again screen, tap Try again once before closing
                # the app and keep the log, UI tree and screen after the tap. A hit still fails.
                pre_retry_xml = self.dump_xml()
                retry_tapped = self.tap_text("Try again", pre_retry_xml) or self.tap_desc(
                    "Try again", pre_retry_xml
                )
                recovered = False
                retry_xml = pre_retry_xml
                if retry_tapped:
                    deadline = time.time() + 15
                    while time.time() < deadline:
                        retry_xml = self.dump_xml()
                        counts = self.today_tile_counts(retry_xml)
                        if (
                            counts == expected_counts
                            and "Top sources" in retry_xml
                            and expected_source in retry_xml
                        ):
                            recovered = True
                            break
                        time.sleep(0.7)
                try:
                    png = evidence / f"trial-{trial}-after-retry.png"
                    with png.open("wb") as handle:
                        subprocess.run(
                            ["adb", "-s", SERIAL, "exec-out", "screencap", "-p"],
                            stdout=handle,
                            stderr=subprocess.DEVNULL,
                            timeout=60,
                        )
                except Exception:
                    pass
                full_after = self.full_logcat()
                (evidence / f"trial-{trial}-after-retry-full.log").write_text(
                    full_after, encoding="utf-8"
                )
                (evidence / f"trial-{trial}-after-retry-ui.xml").write_text(
                    retry_xml, encoding="utf-8"
                )
                retry_word = (
                    "recovered"
                    if recovered
                    else ("did not recover" if retry_tapped else "not found")
                )
                retry_notes.append(f"{trial}: tapped={retry_tapped} outcome={retry_word}")
                if outcome == "error":
                    outcome = "error-recovered" if recovered else "error-stuck"
                    detail = (
                        "Today showed Couldn't open today; database events: "
                        + (", ".join(events) if events else "(none found)")
                        + f"; Try again {retry_word}"
                    )
                elif outcome == "pass":
                    outcome = "archive-error"
                    detail = (
                        "Today showed real counts but the full log had archive read error(s): "
                        + ", ".join(archive_events)
                        + f"; Try again {retry_word}"
                    )
            elif outcome == "pass":
                alive = self.adb_quiet("shell", f"pidof {PACKAGE}").strip()
                if not alive:
                    outcome = "dead-after-open"
                    detail = "Today showed numbers but the Relay process exited"
            self.log(f"TODAYPROBE {trial}/{trials}: {outcome}: {detail}")
            results.append((trial, outcome, detail))
        self.current_group = "today-probe"
        passes = sum(1 for _, outcome, _ in results if outcome == "pass")
        crashes = sum(1 for _, outcome, _ in results if outcome == "crash")
        errors = sum(
            1 for _, outcome, _ in results if outcome in ("error", "error-recovered", "error-stuck")
        )
        recovered = sum(1 for _, outcome, _ in results if outcome == "error-recovered")
        misses = sum(
            1
            for _, outcome, _ in results
            if outcome in ("miss", "wrong-numbers", "dead-after-open")
        )
        archive_errors = sum(1 for _, outcome, _ in results if outcome == "archive-error")
        db_trial_count = len(database_trials)
        summary = (
            f"TODAYPROBE SUMMARY: trials={trials} passes={passes} crashes={crashes} "
            f"errors={errors} recovered_after_retry={recovered} archive_errors={archive_errors} "
            f"misses={misses} trials_with_database_lines={db_trial_count} strict_db={strict_db}\n"
            + "\n".join(f"{trial}\t{outcome}\t{detail}" for trial, outcome, detail in results)
            + "\n"
            + "database events: "
            + (", ".join(sorted(set(database_events))) if database_events else "none")
            + "\n"
            + "database line trials: "
            + (", ".join(str(trial) for trial in database_trials) if database_trials else "none")
            + "\n"
            + "retries: "
            + ("; ".join(retry_notes) if retry_notes else "none")
            + "\n"
        )
        (self.out / "today-probe-summary.txt").write_text(summary, encoding="utf-8")
        self.log(summary.splitlines()[0])
        self.require(
            passes == trials
            and crashes == 0
            and errors == 0
            and archive_errors == 0
            and misses == 0
            and (not strict_db or (db_trial_count == 0 and not database_events)),
            "today probe",
            f"{passes}/{trials} passes with real counts, {crashes} crash(es), {errors} error screen(s), "
            f"{archive_errors} archive log error(s), {misses} miss(es), "
            f"{db_trial_count} trial(s) with database.* lines"
            + (" (strict zero database.* required)" if strict_db else ""),
        )

    def full_logcat(self) -> str:
        return self.adb_quiet("logcat", "-d", "-v", "threadtime", timeout=120)

    def group_downgrade_check(self) -> None:
        """Open the previous build over the upgraded data and check every saved message opens."""
        self.current_group = "downgrade-check"
        self.log("=== group downgrade-check ===")
        self.set_timezone()
        self.set_clock(local_pkt(2027, 1, 2, 11, 0))
        self.wake_screen()
        version_before = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        archive_before = self.app_sql(
            "databases/relay-capture.db", "SELECT COUNT(*) FROM capture_archive;\n"
        ).strip()
        source_before = self.app_sql(
            "files/SQLite/relay-local.db", "SELECT COUNT(*) FROM source_items;\n"
        ).strip()
        self.log(
            f"DOWNGRADE before launch: schema v{version_before}, "
            f"{archive_before} archive rows, {source_before} source rows"
        )
        evidence = self.out / "evidence" / "downgrade-check"
        evidence.mkdir(parents=True, exist_ok=True)
        baseline_crashes = self.relay_crash_count()
        ledger_path = self.out / "message-ledger.json"
        ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else {}
        ledger_texts = [text for text in ledger.get("message_texts", []) if isinstance(text, str)]
        seed_state = {}
        seed_path = self.out / "seed-state.json"
        if seed_path.exists():
            seed_state = json.loads(seed_path.read_text(encoding="utf-8"))
        required_texts: list[str] = []
        for needle in [
            "3 copies",
            "Old message saved before the update.",
            "Dinner due 2027-01-02",
            "Rule filed parcel update.",
        ] + ledger_texts:
            if needle not in required_texts:
                required_texts.append(needle)
        for attempt in (1, 2):
            self.adb_quiet("shell", f"am force-stop {PACKAGE}")
            self.launch_direct() if self.bundled else self.launch_dev_url()
            self._finish_launch_to_inbox()
            inbox = self.wait_until(
                lambda candidate: candidate
                if "Search the inbox" in candidate and "All" in candidate
                else None,
                15,
                overlay=False,
            )
            self.require(
                inbox is not None,
                f"downgrade opens saved Inbox attempt {attempt}",
                "the previous build opens to Inbox on the saved data",
            )
            if attempt == 1 and inbox is not None:
                chunks = [inbox]
                seen: set[str] = set()
                for _ in range(16):
                    current = self.dump_xml()
                    chunks.append(current)
                    for desc in self.row_descs(current):
                        seen.add(desc)
                    self.swipe("up")
                    after = self.dump_xml()
                    if "No older messages" in after and all(
                        desc in seen for desc in self.row_descs(after)
                    ):
                        chunks.append(after)
                        break
                collected = "\n".join(chunks)
                missing = [needle for needle in required_texts if needle not in collected]
                self.require(
                    not missing,
                    "downgrade keeps every saved message visible",
                    f"Inbox shows {len(required_texts) - len(missing)}/{len(required_texts)} "
                    f"expected messages" + (f"; missing: {missing[:6]!r}" if missing else ""),
                )
                for index, needle in enumerate(ledger_texts, start=1):
                    self.require(
                        needle in collected,
                        f"downgrade shows gate message {index}",
                        f"Inbox shows {needle!r} after rollback",
                    )
        self.pass_check(
            "downgrade opens twice",
            "the previous build opened to saved messages on two fresh launches",
        )
        version_after = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        archive_after = self.app_sql(
            "databases/relay-capture.db", "SELECT COUNT(*) FROM capture_archive;\n"
        ).strip()
        source_after = self.app_sql(
            "files/SQLite/relay-local.db", "SELECT COUNT(*) FROM source_items;\n"
        ).strip()
        self.require(
            version_after == version_before,
            "downgrade keeps schema",
            f"local store stayed at schema v{version_after} (was v{version_before})",
        )
        self.require(
            archive_after == archive_before and source_after == source_before,
            "downgrade keeps saved rows",
            f"archive {archive_after}/{archive_before}, source_items {source_after}/{source_before}",
        )
        if ledger.get("archive_ids"):
            ledger_ids = ledger["archive_ids"]
            quoted = ",".join(f"'{row_id}'" for row_id in ledger_ids)
            ledger_archive = self.app_sql(
                "databases/relay-capture.db",
                f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
            ).strip()
            ledger_source = self.app_sql(
                "files/SQLite/relay-local.db",
                f"SELECT COUNT(*) FROM source_items WHERE archive_id IN ({quoted});\n",
            ).strip()
            self.require(
                ledger_archive == str(len(ledger_ids)) and ledger_source == str(len(ledger_ids)),
                "downgrade keeps category gate messages",
                f"ledger archive {ledger_archive}/{len(ledger_ids)}, "
                f"source_items {ledger_source}/{len(ledger_ids)}",
            )
        if seed_state.get("archive_ids"):
            ids = seed_state.get("archive_ids", [])
            quoted = ",".join(f"'{row_id}'" for row_id in ids)
            seed_archive = self.app_sql(
                "databases/relay-capture.db",
                f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
            ).strip()
            seed_source = self.app_sql(
                "files/SQLite/relay-local.db",
                f"SELECT COUNT(*) FROM source_items WHERE archive_id IN ({quoted});\n",
            ).strip()
            self.require(
                seed_archive == str(len(ids)) and seed_source == str(len(ids)),
                "downgrade keeps original seed rows",
                f"seed archive {seed_archive}/{len(ids)}, source_items {seed_source}/{len(ids)}",
            )
        if seed_state.get("category_rows"):
            current_categories = set(
                line.strip()
                for line in self.app_sql(
                    "files/SQLite/relay-local.db",
                    "SELECT id || '|' || slug || '|' || name || '|' || is_system || '|' || "
                    "COALESCE(sort_order, 'NULL') || '|' || COALESCE(description, '') || '|' || "
                    "COALESCE(archived_at, 'NULL') FROM categories WHERE tenant_id = '" + TENANT + "';\n",
                ).splitlines()
                if line.strip()
            )
            missing_categories = [
                row for row in seed_state["category_rows"] if row not in current_categories
            ]
            self.require(
                not missing_categories,
                "downgrade keeps seed categories",
                f"all {len(seed_state['category_rows'])} seeded category rows remain after rollback"
                + (f"; missing: {missing_categories[:2]!r}" if missing_categories else ""),
            )
        if seed_state.get("rule_rows"):
            current_rules = set(
                line.strip()
                for line in self.app_sql(
                    "files/SQLite/relay-local.db",
                    "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
                    "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
                    "WHERE tenant_id = '" + TENANT + "';\n",
                ).splitlines()
                if line.strip()
            )
            missing_rules = [row for row in seed_state["rule_rows"] if row not in current_rules]
            self.require(
                not missing_rules,
                "downgrade keeps seed rules",
                f"all {len(seed_state['rule_rows'])} seeded rule revision row(s) remain after rollback"
                + (f"; missing: {missing_rules[:2]!r}" if missing_rules else ""),
            )
        rule_name = ledger.get("rule_name", "TripsArchiveRule")
        rule_count = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT COUNT(*) FROM filter_rules WHERE tenant_id = '" + TENANT + "' AND name = '"
            + rule_name + "';\n",
        ).strip()
        self.require(
            int(rule_count or "0") >= 1,
            "downgrade keeps renamed rule",
            f"filter_rules still has {rule_count} {rule_name} row(s) after rollback",
        )
        active_category = ledger.get("active_category", "Bills Updated")
        category_count = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT COUNT(*) FROM categories WHERE tenant_id = '" + TENANT + "' AND name = '"
            + active_category + "';\n",
        ).strip()
        self.require(
            category_count == "1",
            "downgrade keeps active custom category",
            f"category {active_category} still exists after rollback",
        )
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs and 'name="paused" value="false"' in prefs,
            "downgrade keeps saved app choice",
            "saved notification app and active capture survive the rollback",
        )
        full = self.full_logcat()
        (evidence / "downgrade-full.log").write_text(full, encoding="utf-8")
        db_lines = [line for line in full.splitlines() if "database." in line]
        events = sorted(
            set(re.findall(r'"event":"(database\.[^"]+)"', "\n".join(db_lines)))
        )
        if db_lines:
            (evidence / "downgrade-database-lines.txt").write_text(
                "\n".join(db_lines) + "\n", encoding="utf-8"
            )
        self.log(
            "DOWNGRADE database events: " + (", ".join(events) if events else "none")
        )
        self.require(
            self.relay_crash_count() <= baseline_crashes,
            "downgrade no new crash",
            "no new Relay crash appeared while opening the previous build",
        )
        self.snapshot("downgrade-inbox", include_full_logcat=True)

    def group_update_seed(self) -> None:
        """Seed aa9315a with saved messages and capture app choices before the update."""
        self.start_group("update-seed", local_pkt(2027, 1, 1, 11, 0))
        version = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        self.require(version == "4", "seed old schema v4", f"local store schema version {version}")
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs and 'name="paused" value="false"' in prefs,
            "seed saved app choice",
            "old build saved the fixture app and capture is active before seeding",
        )
        ids: list[str] = []
        for index in range(3):
            self.set_clock(local_pkt(2027, 1, 1, 11, 1 + index))
            created = self.post(
                ident=1500 + index,
                conversation="Repeat Before Update",
                sender="Repeat Before Update",
                title="Repeat before update",
                text="Repeated old message before update.",
            )
            ids += [row["id"] for row in created]
        self.set_clock(local_pkt(2027, 1, 1, 11, 4))
        ids += [
            row["id"]
            for row in self.post(
                ident=1510,
                sender="Old Sender",
                title="Saved before update",
                text="Old message saved before the update.",
            )
        ]
        self.set_clock(local_pkt(2027, 1, 1, 11, 5))
        ids += [
            row["id"]
            for row in self.post(
                ident=1511,
                sender="Old Sender",
                title="Old dated plan",
                text="Dinner due 2027-01-02, table for two at 7",
            )
        ]
        self.relaunch_inbox()
        quoted = ",".join(f"'{row_id}'" for row_id in ids)
        deadline = time.time() + 30
        derived = 0
        while time.time() < deadline:
            output = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COUNT(DISTINCT source_item_id) FROM ("
                "SELECT source_item_id FROM relay_events WHERE source_item_id IN "
                f"({quoted}) UNION SELECT source_item_id FROM source_facts "
                f"WHERE source_item_id IN ({quoted}));\n",
            ).strip()
            derived = int(output or "0")
            if derived == len(ids):
                break
            time.sleep(0.8)
        self.require(
            derived == len(ids),
            "seed old messages derived",
            f"{derived} of {len(ids)} old captures have derived rows before updating",
        )
        inbox = self.dump_xml()
        self.require(
            "3 copies" in inbox
            and "Old message saved before the update." in inbox
            and "Dinner due 2027-01-02" in inbox,
            "seed old messages visible",
            "old Inbox shows the repeat group and both single messages before updating",
        )
        state = {
            "archive_ids": sorted(ids),
            "archive_count": len(ids),
            "source_item_count": len(ids),
        }
        (self.out / "seed-state.json").write_text(json.dumps(state), encoding="utf-8")
        self.snapshot("update-seed-inbox")

    def group_phone_update(self) -> None:
        """Check the efc81ff update preserves old data, then Today counts repeats and oversize."""
        state_path = self.out / "seed-state.json"
        if not state_path.exists():
            raise CheckFailure("seed-state.json missing; run the update-seed group on aa9315a first")
        state = json.loads(state_path.read_text(encoding="utf-8"))
        old_ids = state["archive_ids"]
        self.resume_session("phone-update", local_pkt(2027, 1, 1, 11, 30))
        version = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        self.require(version == "8", "update schema v8", f"local store schema version after update is {version}")
        tables = set(
            self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT name FROM sqlite_master WHERE type='table';\n",
            ).splitlines()
        )
        expected_tables = {"filing_marks", "filing_pending", "semantic_decisions", "local_imports"}
        self.require(
            expected_tables.issubset(tables),
            "update new tables present",
            f"new tables {sorted(expected_tables & tables)} present",
        )
        quoted = ",".join(f"'{row_id}'" for row_id in old_ids)
        archive_present = self.app_sql(
            "databases/relay-capture.db",
            f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
        ).strip()
        source_present = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT COUNT(*) FROM source_items WHERE archive_id IN ({quoted});\n",
        ).strip()
        self.require(
            archive_present == str(len(old_ids)) and source_present == str(len(old_ids)),
            "update old rows preserved",
            f"after update {archive_present}/{len(old_ids)} archive rows and "
            f"{source_present}/{len(old_ids)} local source rows remain",
        )
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs and 'name="paused" value="false"' in prefs,
            "update saved app choice kept",
            "saved notification app and active capture survive the update",
        )
        self.open_today()
        today = self.wait_today_counts("update Today old counts", 5, 1, 4)
        self.require(
            f"{FIXTURE_LABEL}, 5 today, needs you" in today,
            "update Today old source count",
            f"Today source card shows {FIXTURE_LABEL} with 5 messages and needs you",
        )
        self.snapshot("update-today-before-oversize")
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found")
        inbox = self.wait_until(
            lambda candidate: candidate
            if "3 copies" in candidate
            and "Old message saved before the update." in candidate
            and "Dinner due 2027-01-02" in candidate
            else None,
            12,
            overlay=False,
        )
        if inbox is None:
            self.snapshot("update-inbox-miss", include_full_logcat=True)
            raise CheckFailure("old messages did not appear in Inbox after the update")
        self.require(
            True,
            "update old inbox messages visible",
            "Inbox shows the repeat group and both old messages after the update",
        )
        # Oversized message: capture normally, then make its archived size exceed the read limit.
        self.set_clock(local_pkt(2027, 1, 1, 11, 45))
        created = self.post(
            ident=1520,
            sender="Old Sender",
            title="Oversized after update",
            text="This saved message is too large to read on the phone.",
        )
        oversized_id = created[0]["id"]
        deadline = time.time() + 20
        local_present = False
        while time.time() < deadline:
            count = self.app_sql(
                "files/SQLite/relay-local.db",
                f"SELECT COUNT(*) FROM source_items WHERE archive_id = '{oversized_id}';\n",
            ).strip()
            if count == "1":
                local_present = True
                break
            time.sleep(0.8)
        self.require(
            local_present,
            "oversize candidate derived",
            "new message has a local row before its archived size is raised",
        )
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        time.sleep(0.5)
        self.write_app_sql(
            "databases/relay-capture.db",
            f"UPDATE capture_archive SET byte_count = 1600000 WHERE envelope_id = '{oversized_id}';\n",
        )
        self.set_clock(local_pkt(2027, 1, 1, 11, 50))
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        self.open_today()
        today = self.wait_today_counts("update Today repeat and oversized counts", 6, 1, 4)
        self.require(
            f"{FIXTURE_LABEL}, 6 today, needs you" in today,
            "update Today source counts repeat and oversized",
            f"Today source card counts all 6 messages ({FIXTURE_LABEL})",
        )
        self.snapshot("update-today-after-oversize")
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found")
        inbox = self.wait_until(
            lambda candidate: candidate
            if "Saved, too large to display." in candidate and "Too large" in candidate
            else None,
            12,
            overlay=False,
        )
        self.require(
            inbox is not None,
            "update oversized row Too large",
            "Inbox shows the oversized message with its Too large tag",
        )
        self.snapshot("update-inbox-oversize")

    def find_switch(self, xml: str, label: str) -> ET.Element | None:
        for node in self.nodes(xml):
            combined = f"{node.attrib.get('text', '')} {node.attrib.get('content-desc', '')}"
            if node.attrib.get("class", "").endswith("Switch") and label in combined:
                return node
        return None

    def apps_count_desc(self, xml: str) -> str:
        for node in self.nodes(xml):
            desc = node.attrib.get("content-desc", "")
            if desc.startswith("Apps, "):
                return desc
        return ""

    def open_notification_source(self) -> str:
        settings = self.open_settings()
        if self.capture_rows_present(settings):
            return settings
        if not self.tap_tab("Sources"):
            raise CheckFailure("Sources tab not found")
        sources = self.wait_until(
            lambda candidate: candidate if "Android notifications" in candidate else None,
            12,
            overlay=False,
        )
        if sources is None:
            self.snapshot("sources-miss", include_full_logcat=True)
            raise CheckFailure("Sources did not show Android notifications")
        row = None
        for node in self.nodes(sources):
            if node.attrib.get("content-desc", "").startswith("Android notifications."):
                row = node
                break
        if row is None:
            row = self.find_node(sources, contains="Android notifications")
        if row is None:
            raise CheckFailure("Android notifications row not found")
        self.tap_node(row)
        screen = self.wait_until(
            lambda candidate: candidate if "Manage apps" in candidate and "Capture" in candidate else None,
            12,
            overlay=False,
        )
        if screen is None:
            self.snapshot("notification-source-miss", include_full_logcat=True)
            raise CheckFailure("Android notifications source screen did not open")
        return screen

    def select_app_in_manage_apps(self, package: str, label: str) -> None:
        selector = self.wait_until(
            lambda candidate: candidate if "Search apps" in candidate and "Save apps" in candidate else None,
            12,
            overlay=False,
        )
        if selector is None:
            self.snapshot("manage-apps-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps screen did not open")
        search_field = None
        for node in self.nodes(selector):
            if node.attrib.get("class", "").endswith("EditText"):
                search_field = node
                break
        if search_field is None:
            search_field = self.find_node(selector, desc="Search apps")
        if search_field is None:
            raise CheckFailure("Search apps field not found in Manage apps")
        self.tap_node(search_field)
        time.sleep(0.4)
        self.shell(f"input text {package}")
        time.sleep(1.2)
        selector = self.dump_xml()
        row = None
        for node in self.nodes(selector):
            desc = node.attrib.get("content-desc", "")
            if package in desc or label in desc:
                row = node
                if node.attrib.get("class", "").endswith("Button"):
                    break
        if row is None:
            self.snapshot("manage-app-row-miss", include_full_logcat=True)
            raise CheckFailure(f"app row not found for {package}")
        self.tap_node(row)
        time.sleep(0.8)
        self.dismiss_keyboard()
        selector = self.dump_xml()
        if "Save apps" not in selector:
            self.snapshot("manage-apps-closed-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps screen closed while dismissing the keyboard")
        if not self.tap_text("Save apps", selector):
            self.snapshot("save-apps-miss", include_full_logcat=True)
            raise CheckFailure("Save apps button not found")

    def group_saving_notice(self) -> None:
        """Saving apps while paused shows the notice; resuming capture clears it."""
        self.resume_session("saving-notice", local_pkt(2027, 1, 1, 12, 0))
        screen = self.open_notification_source()
        self.snapshot("saving-notice-active")
        switch = self.find_switch(screen, "Capturing")
        self.require(switch is not None, "saving notice pause switch", "capture switch reads Capturing")
        if switch is not None:
            self.tap_node(switch)
        deadline = time.time() + 15
        paused = False
        while time.time() < deadline:
            if 'name="paused" value="true"' in self.sanitized_prefs():
                paused = True
                break
            time.sleep(0.7)
        self.require(paused, "saving notice capture paused", "capture preferences show paused=true")
        screen = self.wait_until(
            lambda candidate: candidate
            if "Paused" in candidate and "Manage apps" in candidate
            else None,
            10,
            overlay=False,
        )
        if screen is None:
            self.snapshot("saving-notice-paused-miss", include_full_logcat=True)
            raise CheckFailure("notification screen did not show Paused after pausing")
        if not self.tap_text("Manage apps", screen):
            raise CheckFailure("Manage apps button not found")
        # Add a second app so Save apps is enabled while paused.
        self.select_app_in_manage_apps("com.android.settings", "Settings")
        notice = "Apps saved. Saving is still paused. Turn on the switch below and confirm consent to start saving."
        with_notice = self.wait_until(
            lambda candidate: candidate
            if "Android notifications" in candidate
            and "Save apps" not in candidate
            and "Search apps" not in candidate
            and notice in candidate
            else None,
            15,
            overlay=False,
        )
        if with_notice is None:
            self.snapshot("saving-notice-missing", include_full_logcat=True)
            raise CheckFailure("saving-paused notice did not appear after Save apps")
        self.require(
            notice in with_notice,
            "saving notice shown",
            f"screen says {notice!r} after saving apps while paused",
        )
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs
            and "com.android.settings" in prefs
            and 'name="paused" value="true"' in prefs,
            "saving notice apps saved while paused",
            "saved apps include fixture and Settings; capture stays paused",
        )
        self.snapshot("saving-notice-visible")
        switch = self.find_switch(with_notice, "Paused")
        self.require(switch is not None, "saving notice resume switch", "Paused switch is shown below the notice")
        if switch is not None:
            self.tap_node(switch)
        consent = self.wait_until(
            lambda candidate: candidate
            if "Authorize Android notifications" in candidate and "Resume capture" in candidate
            else None,
            10,
            overlay=False,
        )
        if consent is None:
            self.snapshot("saving-notice-consent-miss", include_full_logcat=True)
            raise CheckFailure("consent dialog did not open from the Paused switch")
        checkbox = None
        for node in self.nodes(consent):
            desc = node.attrib.get("content-desc", "")
            if "I understand what Android notifications" in desc:
                checkbox = node
                if node.attrib.get("class", "").endswith(("Button", "CheckBox")):
                    break
        if checkbox is None:
            checkbox = self.find_node(consent, contains="I understand what Android notifications")
        self.require(checkbox is not None, "saving notice consent checkbox", "consent checkbox is shown")
        if checkbox is not None:
            self.tap_node(checkbox)
        time.sleep(0.8)
        dialog = self.dump_xml()
        if not self.tap_text("Resume capture", dialog):
            self.snapshot("saving-notice-resume-miss", include_full_logcat=True)
            raise CheckFailure("Resume capture button not found after consent")
        resumed = self.wait_until(
            lambda candidate: candidate
            if "Notification capture resumed." in candidate or "Status: Active" in candidate
            else None,
            12,
            overlay=False,
        )
        if resumed is None:
            self.snapshot("saving-notice-resume-failed", include_full_logcat=True)
            raise CheckFailure("capture did not resume after confirming consent")
        self.require(
            notice not in resumed,
            "saving notice cleared after resume",
            "the saving-paused notice disappears once capture resumes",
        )
        prefs = self.sanitized_prefs()
        self.require(
            'name="paused" value="false"' in prefs and FIXTURE_PACKAGE in prefs,
            "saving notice capture active",
            "capture preferences show paused=false with fixture app saved",
        )
        self.snapshot("saving-notice-cleared")

    def group_filing_rules(self) -> None:
        """Save a local rule, post a matching message, and check deterministic filing."""
        self.resume_session("filing-rules", local_pkt(2027, 1, 1, 13, 0))
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found")
        rules_screen = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate else None,
            12,
            overlay=False,
        )
        if rules_screen is None:
            self.snapshot("rules-screen-miss", include_full_logcat=True)
            raise CheckFailure("Rules screen did not open")
        if not self.tap_text("New rule", rules_screen):
            raise CheckFailure("New rule button not found")
        editor = self.wait_until(
            lambda candidate: candidate
            if "What it is called" in candidate and "V1 · NEW SERIES" in candidate
            else None,
            12,
            overlay=False,
        )
        if editor is None:
            self.snapshot("rule-editor-miss", include_full_logcat=True)
            raise CheckFailure("Rule editor did not open")
        edits = [node for node in self.nodes(editor) if node.attrib.get("class", "").endswith("EditText")]
        self.require(len(edits) >= 2, "rule editor fields", f"found {len(edits)} rule editor inputs")
        if len(edits) < 2:
            return
        self.tap_node(edits[0])
        time.sleep(0.4)
        self.shell("input text ProbeRule")
        time.sleep(0.5)
        self.tap_node(edits[1])
        time.sleep(0.4)
        intent = "sent by Probe Sender"
        self.shell(f"input text {intent.replace(' ', '%s')}")
        time.sleep(1.2)
        self.dismiss_keyboard()
        editor = self.dump_xml()
        self.require(
            "ProbeRule" in editor and "Probe Sender" in editor,
            "rule editor compiled plan",
            "editor shows the rule name and the compiled sender predicate for Probe Sender",
        )
        category_node = None
        xml, category_node = self.scroll_detail_to(label="Deliveries", max_swipes=12)
        if category_node is None:
            category_node = self.find_node(xml, contains="Deliveries")
        self.require(category_node is not None, "rule category Deliveries", "Deliveries category button is shown")
        if category_node is not None:
            self.tap_node(category_node)
            time.sleep(0.5)
        xml, save_node = self.scroll_detail_to(label="Save v1", max_swipes=12)
        if save_node is None:
            save_node = self.find_node(xml, desc="Save v1")
        if save_node is None and not self.tap_text("Save v1", xml):
            self.snapshot("rule-save-miss", include_full_logcat=True)
            raise CheckFailure("Save v1 button not found")
        elif save_node is not None:
            self.tap_node(save_node)
        saved = self.wait_until(
            lambda candidate: candidate
            if "ProbeRule" in candidate and "Rules" in candidate and "Save v1" not in candidate
            else None,
            15,
            overlay=False,
        )
        if saved is None:
            self.snapshot("rule-save-result-miss", include_full_logcat=True)
            raise CheckFailure("Rules list did not show the saved ProbeRule")
        self.require("ProbeRule" in saved, "rule saved in list", "Rules screen lists ProbeRule")
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT id || '|' || enabled || '|' || COALESCE(category_id, '') || '|' || plan "
            "FROM filter_rules WHERE tenant_id = '" + TENANT + "' AND name = 'ProbeRule' "
            "ORDER BY version DESC LIMIT 1;\n",
        ).strip()
        parts = rule_row.split("|", 3)
        self.require(
            len(parts) == 4 and parts[1] == "1" and "Probe Sender" in parts[3],
            "rule stored active",
            f"stored rule row: {rule_row[:200]!r}",
        )
        rule_id = parts[0] if parts else ""
        self.snapshot("rule-saved")
        self.set_clock(local_pkt(2027, 1, 1, 13, 5))
        created = self.post(
            ident=1530,
            sender="Probe Sender",
            title="Rule test package",
            text="Rule filed parcel update.",
        )
        filed_id = created[0]["id"]
        self.relaunch_inbox()
        deadline = time.time() + 30
        classification = ""
        while time.time() < deadline:
            classification = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COALESCE(c.filter_rule_id, '') || '|' || COALESCE(cat.slug, '') || '|' || "
                "COALESCE(c.origin, '') FROM classifications c LEFT JOIN categories cat "
                "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{filed_id}' AND c.superseded_at IS NULL;\n",
            ).strip()
            if classification:
                break
            time.sleep(0.8)
        self.require(
            classification == f"{rule_id}|delivery|device",
            "rule files matching message",
            f"classification for the matching message: {classification!r} (rule {rule_id!r})",
        )
        inbox = self.dump_xml()
        filed_row = next(
            (desc for desc in self.row_descs(inbox) if "Rule filed parcel update." in desc),
            "",
        )
        self.require(
            "Deliveries" in filed_row,
            "inbox row shows Deliveries",
            f"filed inbox row: {filed_row[:300]!r}",
        )
        self.snapshot("rule-filed-inbox")
        self.open_today()
        today = self.wait_today_counts("rule filing Today counts", 7, 1, 5)
        self.require(
            f"{FIXTURE_LABEL}, 7 today, needs you" in today,
            "rule filing Today source count",
            f"Today source card counts the newly filed message ({FIXTURE_LABEL})",
        )
        self.snapshot("rule-filed-today")

    def group_category_seed(self) -> None:
        """Seed 819784a with messages and a saved rule filing before the update."""
        self.start_group("category-seed", local_pkt(2027, 1, 1, 11, 0))
        version = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        self.require(version == "8", "seed old schema v8", f"local store schema version {version}")
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs and 'name="paused" value="false"' in prefs,
            "seed saved app choice",
            "old build saved the fixture app and capture is active before seeding",
        )
        ids: list[str] = []
        for index in range(3):
            self.set_clock(local_pkt(2027, 1, 1, 11, 1 + index))
            created = self.post(
                ident=1500 + index,
                conversation="Repeat Before Update",
                sender="Repeat Before Update",
                title="Repeat before update",
                text="Repeated old message before update.",
            )
            ids += [row["id"] for row in created]
        self.set_clock(local_pkt(2027, 1, 1, 11, 4))
        ids += [
            row["id"]
            for row in self.post(
                ident=1510,
                sender="Old Sender",
                title="Saved before update",
                text="Old message saved before the update.",
            )
        ]
        self.set_clock(local_pkt(2027, 1, 1, 11, 5))
        ids += [
            row["id"]
            for row in self.post(
                ident=1511,
                sender="Old Sender",
                title="Old dated plan",
                text="Dinner due 2027-01-02, table for two at 7",
            )
        ]
        self.relaunch_inbox()
        quoted = ",".join(f"'{row_id}'" for row_id in ids)
        deadline = time.time() + 30
        derived = 0
        while time.time() < deadline:
            output = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COUNT(DISTINCT source_item_id) FROM ("
                "SELECT source_item_id FROM relay_events WHERE source_item_id IN "
                f"({quoted}) UNION SELECT source_item_id FROM source_facts "
                f"WHERE source_item_id IN ({quoted}));\n",
            ).strip()
            derived = int(output or "0")
            if derived == len(ids):
                break
            time.sleep(0.8)
        self.require(
            derived == len(ids),
            "seed old messages derived",
            f"{derived} of {len(ids)} old captures have derived rows before updating",
        )
        inbox = self.dump_xml()
        self.require(
            "3 copies" in inbox
            and "Old message saved before the update." in inbox
            and "Dinner due 2027-01-02" in inbox,
            "seed old messages visible",
            "old Inbox shows the repeat group and both single messages before updating",
        )
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found during seed")
        rules_screen = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate else None,
            12,
            overlay=False,
        )
        if rules_screen is None:
            self.snapshot("seed-rules-miss", include_full_logcat=True)
            raise CheckFailure("Rules screen did not open during seed")
        if not self.tap_text("New rule", rules_screen) and not self.tap_desc("New rule", rules_screen):
            raise CheckFailure("New rule button not found during seed")
        editor = self.wait_until(
            lambda candidate: candidate
            if "What it is called" in candidate and "V1 · NEW SERIES" in candidate
            else None,
            12,
            overlay=False,
        )
        if editor is None:
            self.snapshot("seed-rule-editor-miss", include_full_logcat=True)
            raise CheckFailure("Rule editor did not open during seed")
        edits = [node for node in self.nodes(editor) if node.attrib.get("class", "").endswith("EditText")]
        self.require(len(edits) >= 2, "seed rule editor fields", f"found {len(edits)} rule editor inputs")
        if len(edits) < 2:
            return
        self.tap_node(edits[0])
        time.sleep(0.4)
        self.shell("input text ProbeRule")
        time.sleep(0.5)
        self.tap_node(edits[1])
        time.sleep(0.4)
        self.shell("input text sent%sby%sProbe%sSender")
        time.sleep(1.2)
        self.dismiss_keyboard()
        editor = self.dump_xml()
        self.require(
            "ProbeRule" in editor and "Probe Sender" in editor,
            "seed rule compiled plan",
            "editor shows ProbeRule and the compiled sender predicate for Probe Sender",
        )
        xml, category_node = self.scroll_detail_to(label="Deliveries", max_swipes=14)
        if category_node is None:
            category_node = self.find_node(xml, contains="Deliveries")
        self.require(
            category_node is not None,
            "seed rule Deliveries target",
            "Deliveries category button is shown",
        )
        if category_node is not None:
            self.tap_node(category_node)
            time.sleep(0.5)
        xml, save_node = self.scroll_detail_to(label="Save v1", max_swipes=12)
        if save_node is None:
            save_node = self.find_node(xml, desc="Save v1")
        if save_node is not None:
            self.tap_node(save_node)
        elif not self.tap_text("Save v1", xml):
            self.snapshot("seed-rule-save-miss", include_full_logcat=True)
            raise CheckFailure("Save v1 button not found during seed")
        saved = self.wait_until(
            lambda candidate: candidate
            if "ProbeRule" in candidate and "Rules" in candidate and "Save v1" not in candidate
            else None,
            15,
            overlay=False,
        )
        if saved is None:
            self.snapshot("seed-rule-saved-miss", include_full_logcat=True)
        self.require(saved is not None, "seed rule saved", "Rules screen lists ProbeRule before the update")
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT fr.id || '|' || fr.enabled || '|' || fr.version || '|' || COALESCE(cat.slug, '') "
            "FROM filter_rules fr LEFT JOIN categories cat ON cat.tenant_id = fr.tenant_id "
            "AND cat.id = fr.category_id WHERE fr.tenant_id = '" + TENANT + "' AND fr.name = 'ProbeRule' "
            "ORDER BY fr.version DESC LIMIT 1;\n",
        ).strip()
        parts = rule_row.split("|")
        self.require(
            len(parts) == 4 and parts[1] == "1" and parts[3] == "delivery",
            "seed rule stored active",
            f"stored rule row: {rule_row!r}",
        )
        rule_id = parts[0] if parts else ""
        rule_version = parts[2] if len(parts) > 2 else ""
        self.set_clock(local_pkt(2027, 1, 1, 11, 6))
        created = self.post(
            ident=1530,
            sender="Probe Sender",
            title="Rule test package",
            text="Rule filed parcel update.",
        )
        filed_id = created[0]["id"]
        all_ids = ids + [filed_id]
        self.relaunch_inbox()
        deadline = time.time() + 30
        classification = ""
        while time.time() < deadline:
            classification = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COALESCE(c.filter_rule_id, '') || '|' || COALESCE(cat.slug, '') || '|' || "
                "COALESCE(c.origin, '') FROM classifications c LEFT JOIN categories cat "
                "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{filed_id}' AND c.superseded_at IS NULL;\n",
            ).strip()
            if classification.endswith("|delivery|device"):
                break
            time.sleep(0.8)
        self.require(
            classification.startswith(rule_id + "|") and classification.endswith("|delivery|device"),
            "seed rule files message",
            f"classification for the seeded rule match: {classification!r} (rule {rule_id!r})",
        )
        inbox = self.dump_xml()
        filed_row = next((desc for desc in self.row_descs(inbox) if "Rule filed parcel update." in desc), "")
        self.require(
            "Deliveries" in filed_row,
            "seed filed row shows Deliveries",
            f"filed inbox row: {filed_row[:300]!r}",
        )
        self.snapshot("category-seed-inbox")
        self.open_today()
        today = self.wait_today_counts("seed Today counts", 6, 1, 5)
        self.require(
            f"{FIXTURE_LABEL}, 6 today, needs you" in today,
            "seed Today source count",
            "Today source card counts the 6 seeded messages and old source card",
        )
        self.snapshot("category-seed-today")
        category_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || slug || '|' || name || '|' || is_system || '|' || "
                "COALESCE(sort_order, 'NULL') || '|' || COALESCE(description, '') || '|' || "
                "COALESCE(archived_at, 'NULL') FROM categories WHERE tenant_id = '" + TENANT + "';\n",
            ).splitlines()
            if line.strip()
        )
        self.require(
            len(category_rows) == 10,
            "seed categories stored",
            f"local store has {len(category_rows)} built-in category rows before update",
        )
        rule_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
                "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
                "WHERE tenant_id = '" + TENANT + "';\n",
            ).splitlines()
            if line.strip()
        )
        self.require(
            len(rule_rows) == 1,
            "seed rule rows stored",
            f"local store has {len(rule_rows)} rule revision row(s) before update",
        )
        state = {
            "archive_ids": sorted(all_ids),
            "archive_count": len(all_ids),
            "source_item_count": len(all_ids),
            "today_counts": [6, 1, 5],
            "source_card": f"{FIXTURE_LABEL}, 6 today, needs you",
            "filed_archive_id": filed_id,
            "filed_classification": classification,
            "rule_id": rule_id,
            "rule_name": "ProbeRule",
            "rule_version": rule_version,
            "schema_version": version,
            "category_rows": category_rows,
            "rule_rows": rule_rows,
            "seed_texts": [
                "Old message saved before the update.",
                "Dinner due 2027-01-02",
                "Rule filed parcel update.",
            ],
        }
        (self.out / "seed-state.json").write_text(json.dumps(state), encoding="utf-8")

    def group_category_update(self) -> None:
        """Check 9d8a63a over the 819784a seed keeps every message, filing and the saved rule."""
        state_path = self.out / "seed-state.json"
        if not state_path.exists():
            raise CheckFailure("seed-state.json missing; run category-seed on 819784a first")
        state = json.loads(state_path.read_text(encoding="utf-8"))
        old_ids = state["archive_ids"]
        self.resume_session("category-update", local_pkt(2027, 1, 1, 11, 30))
        version = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        self.require(
            version == state.get("schema_version", "8"),
            "update schema version kept",
            f"local store schema version after update is {version}",
        )
        tables = set(
            self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT name FROM sqlite_master WHERE type='table';\n",
            ).splitlines()
        )
        expected_tables = {"filing_marks", "filing_pending", "semantic_decisions", "local_imports"}
        self.require(
            expected_tables.issubset(tables),
            "update filing tables present",
            f"filing tables {sorted(expected_tables & tables)} present",
        )
        quoted = ",".join(f"'{row_id}'" for row_id in old_ids)
        archive_present = self.app_sql(
            "databases/relay-capture.db",
            f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
        ).strip()
        source_present = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT COUNT(*) FROM source_items WHERE archive_id IN ({quoted});\n",
        ).strip()
        self.require(
            archive_present == str(len(old_ids)) and source_present == str(len(old_ids)),
            "update old rows preserved",
            f"after update {archive_present}/{len(old_ids)} archive rows and "
            f"{source_present}/{len(old_ids)} local source rows remain",
        )
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs and 'name="paused" value="false"' in prefs,
            "update saved app choice kept",
            "saved notification app and active capture survive the update",
        )
        filed_id = state["filed_archive_id"]
        classification = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT COALESCE(c.filter_rule_id, '') || '|' || COALESCE(cat.slug, '') || '|' || "
            "COALESCE(c.origin, '') FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{filed_id}' AND c.superseded_at IS NULL;\n",
        ).strip()
        self.require(
            classification == state.get("filed_classification")
            and classification.endswith("|delivery|device"),
            "update filing kept",
            f"filed classification after update: {classification!r}",
        )
        rule_id = state.get("rule_id", "")
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT fr.id || '|' || fr.enabled || '|' || fr.name || '|' || COALESCE(cat.slug, '') || "
            "'|' || fr.version FROM filter_rules fr LEFT JOIN categories cat ON cat.tenant_id = fr.tenant_id "
            "AND cat.id = fr.category_id WHERE fr.tenant_id = '" + TENANT + "' AND fr.id = '"
            + rule_id + "' ORDER BY fr.version DESC LIMIT 1;\n",
        ).strip()
        self.require(
            rule_row
            == f"{rule_id}|1|{state.get('rule_name', 'ProbeRule')}|delivery|{state.get('rule_version', '1')}",
            "update saved rule kept",
            f"rule row after update: {rule_row!r}",
        )
        seeded_categories = state.get("category_rows", [])
        if seeded_categories:
            category_rows = sorted(
                line.strip()
                for line in self.app_sql(
                    "files/SQLite/relay-local.db",
                    "SELECT id || '|' || slug || '|' || name || '|' || is_system || '|' || "
                    "COALESCE(sort_order, 'NULL') || '|' || COALESCE(description, '') || '|' || "
                    "COALESCE(archived_at, 'NULL') FROM categories WHERE tenant_id = '" + TENANT + "';\n",
                ).splitlines()
                if line.strip()
            )
            self.require(
                category_rows == seeded_categories,
                "update categories kept",
                f"all {len(category_rows)} seeded category rows are unchanged after update",
            )
        seeded_rules = state.get("rule_rows", [])
        if seeded_rules:
            rule_rows = sorted(
                line.strip()
                for line in self.app_sql(
                    "files/SQLite/relay-local.db",
                    "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
                    "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
                    "WHERE tenant_id = '" + TENANT + "';\n",
                ).splitlines()
                if line.strip()
            )
            self.require(
                rule_rows == seeded_rules,
                "update rule rows kept",
                f"all {len(rule_rows)} seeded rule revision row(s) are byte-identical after update",
            )
        self.open_today()
        counts = state.get("today_counts", [6, 1, 5])
        today = self.wait_today_counts(
            "update Today counts", int(counts[0]), int(counts[1]), int(counts[2])
        )
        self.require(
            state.get("source_card", f"{FIXTURE_LABEL}, 6 today, needs you") in today,
            "update Today source card",
            "Today source card keeps the seeded count after the update",
        )
        self.snapshot("category-update-today")
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found after update")
        inbox = self.wait_until(
            lambda candidate: candidate
            if "3 copies" in candidate
            and "Old message saved before the update." in candidate
            and "Rule filed parcel update." in candidate
            else None,
            12,
            overlay=False,
        )
        if inbox is None:
            self.snapshot("category-update-inbox-miss", include_full_logcat=True)
        self.require(
            inbox is not None,
            "update old inbox messages visible",
            "Inbox shows the seeded repeat group, saved message and rule-filed message after update",
        )
        filed_row = next(
            (desc for desc in self.row_descs(inbox or "") if "Rule filed parcel update." in desc),
            "",
        )
        self.require(
            "Deliveries" in filed_row,
            "update inbox filed row still Deliveries",
            f"filed inbox row after update: {filed_row[:300]!r}",
        )
        self.snapshot("category-update-inbox")

    def group_category_screen(self) -> None:
        """Lagoon category management gate on the updated install with seeded data retained.

        Runs on the seeded 819784a upgrade: creates and edits custom categories, refuses a
        duplicate name, moves up and down with order held over relaunch, filters through a system
        category, files a message through a rule, archives keeping messages filed and hidden from
        Filter, sends a new archived-rule match to Unfiled, pauses, resumes and renames that rule,
        restores to saved order, deletes with the right message count, captures light, dark and
        200% font screens, and records every message for the rollback check.
        """
        self.resume_session("category-screen", local_pkt(2027, 1, 2, 10, 0))

        def tap_label(label: str, xml: str | None = None) -> bool:
            current = xml if xml is not None else self.dump_xml()
            return self.tap_text(label, current) or self.tap_desc(label, current)

        def db_scalar(sql: str) -> str:
            return self.app_sql("files/SQLite/relay-local.db", sql).strip()

        def custom_count() -> str:
            return db_scalar(
                "SELECT COUNT(*) FROM categories WHERE tenant_id = '" + TENANT + "' AND is_system = 0;\n"
            )

        def custom_order() -> str:
            return db_scalar(
                "SELECT group_concat(name || ':' || sort_order, ',') FROM ("
                "SELECT name, sort_order FROM categories WHERE tenant_id = '" + TENANT + "' "
                "AND is_system = 0 ORDER BY sort_order, name);\n"
            )

        def open_manage() -> str:
            if not self.tap_inbox_list("Categories"):
                raise CheckFailure("Inbox Categories list control not found")
            xml = self.wait_until(
                lambda candidate: candidate if "Manage categories" in candidate else None,
                12,
                overlay=False,
            )
            if xml is None:
                self.snapshot("inbox-categories-list-miss", include_full_logcat=True)
                raise CheckFailure("Inbox Categories list did not show Manage categories")
            if not tap_label("Manage categories", xml):
                raise CheckFailure("Manage categories button not found")
            xml = self.wait_until(
                lambda candidate: candidate
                if "Saved on this phone. No account needed." in candidate
                else None,
                12,
                overlay=False,
            )
            if xml is None:
                self.snapshot("categories-screen-miss", include_full_logcat=True)
                raise CheckFailure("Manage categories screen did not open")
            return xml

        def input_node(xml: str, desc: str, index: int) -> ET.Element | None:
            node = self.find_node(xml, desc=desc)
            if node is not None:
                return node
            edits = [
                item
                for item in self.nodes(xml)
                if item.attrib.get("class", "").endswith("EditText")
            ]
            return edits[index] if index < len(edits) else None

        def field_text(xml: str, desc: str, index: int) -> str:
            node = input_node(xml, desc, index)
            return "" if node is None else node.attrib.get("text", "")

        def type_into(desc: str, index: int, text: str, clear_chars: int = 0) -> None:
            xml = self.dump_xml()
            node = input_node(xml, desc, index)
            if node is None:
                self.snapshot("category-input-miss", include_full_logcat=True)
                raise CheckFailure(f"{desc} input not found on the category form")
            self.tap_node(node)
            time.sleep(0.3)
            if clear_chars > 0:
                self.shell("input keyevent 123")
                self.shell(f"for i in $(seq 1 {clear_chars}); do input keyevent 67; done")
                time.sleep(0.3)
            self.shell("input text " + text.replace(" ", "%s"))
            time.sleep(0.5)

        def scroll_desc(desc: str, max_swipes: int = 10) -> tuple[str, ET.Element | None]:
            if desc in self.dump_xml():
                current = self.dump_xml()
                return current, self.find_node(current, desc=desc)
            return self.scroll_detail_to(desc=desc, max_swipes=max_swipes)

        def scroll_desc_prefix(prefix: str, max_swipes: int = 14) -> tuple[str, ET.Element | None]:
            xml = self.dump_xml()
            for _ in range(max_swipes + 1):
                for node in self.nodes(xml):
                    if node.attrib.get("content-desc", "").startswith(prefix):
                        return xml, node
                self.shell("input swipe 540 1950 540 350 220")
                time.sleep(0.55)
                xml = self.dump_xml()
            return xml, None

        def open_filter() -> str:
            xml = self.dump_xml()
            node = next(
                (
                    item
                    for item in self.nodes(xml)
                    if item.attrib.get("content-desc", "") == "Filter"
                    or item.attrib.get("content-desc", "").startswith("Filter, ")
                ),
                None,
            )
            if node is None and not self.tap_desc("Filter", xml):
                raise CheckFailure("Filter button not found")
            elif node is not None:
                self.tap_node(node)
            sheet = self.wait_until(
                lambda candidate: candidate if "Close filter" in candidate else None,
                8,
                overlay=False,
            )
            if sheet is None:
                self.snapshot("filter-sheet-miss", include_full_logcat=True)
                raise CheckFailure("Filter sheet did not open")
            return sheet

        def close_filter() -> str:
            xml = self.dump_xml()
            if not self.tap_desc("Close filter", xml):
                raise CheckFailure("Close filter button not found")
            cleared = self.wait_until(
                lambda candidate: candidate if "Close filter" not in candidate else None,
                8,
                overlay=False,
            )
            return cleared or self.dump_xml()

        def tap_archived_row() -> str:
            xml, node = self.scroll_detail_to(label="Archived categories", max_swipes=12)
            if node is None:
                self.snapshot("archived-row-miss", include_full_logcat=True)
                raise CheckFailure("Archived categories row not found")
            self.tap_node(node)
            archived = self.wait_until(
                lambda candidate: candidate
                if "Restoring puts a category back in its saved order." in candidate
                else None,
                12,
                overlay=False,
            )
            if archived is None:
                self.snapshot("archived-screen-open-miss", include_full_logcat=True)
                raise CheckFailure("Archived categories screen did not open")
            return archived

        def tap_system_row() -> None:
            xml, node = self.scroll_detail_to(label="System categories", max_swipes=12)
            if node is None:
                self.snapshot("system-row-miss", include_full_logcat=True)
                raise CheckFailure("System categories row not found")
            self.tap_node(node)
            time.sleep(0.7)

        def scroll_rules_top() -> None:
            for _ in range(8):
                self.swipe("down")

        def find_rule_row(needle: str) -> tuple[str, ET.Element | None]:
            scroll_rules_top()
            return self.scroll_detail_to(contains=needle, max_swipes=14)

        def row_switch(xml: str, row: ET.Element) -> ET.Element | None:
            row_bounds = parse_bounds(row)
            if row_bounds is None:
                return None
            for node in self.nodes(xml):
                if not node.attrib.get("class", "").endswith("Switch"):
                    continue
                bounds = parse_bounds(node)
                if bounds is None:
                    continue
                cx = (bounds[0] + bounds[2]) // 2
                cy = (bounds[1] + bounds[3]) // 2
                if row_bounds[0] <= cx <= row_bounds[2] and row_bounds[1] <= cy <= row_bounds[3]:
                    return node
            return None

        def toggle_rule_switch(
            row_needle: str,
            dialog_title: str,
            dialog_detail: str | None,
            confirm_label: str,
            next_needle: str,
            expected_enabled: str,
            expected_version: str,
            expected_name: str,
            category_id: str,
            snapshot_name: str | None = None,
        ) -> str:
            xml, row = find_rule_row(row_needle)
            self.require(row is not None, f"rule row {row_needle}", f"Rules shows {row_needle}")
            switch = row_switch(xml, row) if row is not None else None
            self.require(switch is not None, f"rule switch {row_needle}", "row has a reachable switch")
            if switch is None:
                raise CheckFailure(f"switch not found in rule row {row_needle}")
            self.tap_node(switch)
            dialog = self.wait_until(
                lambda candidate: candidate if dialog_title in candidate else None,
                10,
                overlay=False,
            )
            if dialog is None:
                self.snapshot(f"{dialog_title.lower().replace(' ', '-')}-miss", include_full_logcat=True)
            self.require(dialog is not None, f"rule dialog {dialog_title}", f"switch opens {dialog_title}")
            if dialog_detail is not None:
                self.check(
                    dialog_detail in (dialog or ""),
                    f"rule dialog detail {dialog_title}",
                    f"dialog explains: {dialog_detail}",
                )
            if snapshot_name is not None:
                self.snapshot(snapshot_name)
            self.require(
                tap_label(confirm_label, dialog or self.dump_xml()),
                f"rule dialog confirm {confirm_label}",
                f"{confirm_label} tapped",
            )
            xml, row = find_rule_row(next_needle)
            self.require(row is not None, f"rule row after {confirm_label}", f"Rules shows {next_needle}")
            state = db_scalar(
                "SELECT version || '|' || enabled || '|' || name || '|' || COALESCE(category_id, 'NULL') "
                "FROM filter_rules WHERE tenant_id = '" + TENANT + "' AND series_id = '"
                + trips_rule_series + "' ORDER BY version DESC LIMIT 1;\n"
            )
            self.require(
                state
                == f"{expected_version}|{expected_enabled}|{expected_name}|{category_id}",
                f"rule stored after {confirm_label}",
                f"latest rule revision: {state!r}",
            )
            versions = db_scalar(
                "SELECT COUNT(*) FROM filter_rules WHERE tenant_id = '" + TENANT
                + "' AND series_id = '" + trips_rule_series + "';\n"
            )
            self.require(
                versions == expected_version,
                f"rule versions after {confirm_label}",
                f"{versions} revisions kept after saving version {expected_version}",
            )
            return xml

        def class_state(archive_id: str) -> tuple[str, str, str]:
            """Active classification as (row id, category slug or NULL, filter rule id), or NO_ROW."""
            raw = db_scalar(
                "SELECT COALESCE(("
                "SELECT c.id || '|' || COALESCE(cat.slug,'NULL') || '|' || COALESCE(c.filter_rule_id,'NULL') "
                "FROM classifications c LEFT JOIN categories cat "
                "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{archive_id}' AND c.superseded_at IS NULL LIMIT 1"
                "), 'NO_ROW');\n"
            )
            if not raw or raw == "NO_ROW":
                return ("NO_ROW", "NO_ROW", "NO_ROW")
            parts = raw.split("|")
            while len(parts) < 3:
                parts.append("NO_ROW")
            return (parts[0], parts[1], parts[2])

        def class_history_count(archive_id: str) -> str:
            return db_scalar(
                "SELECT COUNT(*) FROM classifications c "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{archive_id}';\n"
            )

        def latest_rule_id(series_id: str) -> str:
            return db_scalar(
                "SELECT id FROM filter_rules WHERE tenant_id = '" + TENANT
                + "' AND series_id = '" + series_id + "' ORDER BY version DESC LIMIT 1;\n"
            )

        def archived_card_check(stage: str, expected_count: str = "1 message") -> None:
            """From Rules: open Archived, check Trips card count, snapshot, then return to Rules."""
            if not self.tap_tab("Inbox"):
                raise CheckFailure(f"Inbox tab not found for archived check after {stage}")
            time.sleep(0.6)
            open_manage()
            tap_archived_row()
            screen = ""
            deadline = time.time() + 10
            while time.time() < deadline:
                screen = self.dump_xml()
                if "Trips" in screen and " message" in screen:
                    break
                time.sleep(0.7)
            self.snapshot(f"archived-after-{stage}")
            self.check(
                "Trips" in screen,
                f"archived screen lists Trips after {stage}",
                f"Archived lists Trips after {stage}",
            )
            self.check(
                expected_count in screen,
                f"archived Trips shows {expected_count} after {stage}",
                f"Archived card shows {expected_count} after {stage}",
            )
            self.check(
                "Restore" in screen and "Delete Trips" in screen,
                f"archived card actions after {stage}",
                f"Archived card keeps Restore and Delete Trips after {stage}",
            )
            if self.find_node(screen, desc="Go back") is not None:
                self.tap_desc("Go back", screen)
                time.sleep(0.6)
            back = self.wait_until(
                lambda candidate: candidate
                if "Saved on this phone. No account needed." in candidate
                else None,
                8,
                overlay=False,
            )
            back = back or self.dump_xml()
            if self.find_node(back, desc="Go back") is not None:
                self.tap_desc("Go back", back)
                time.sleep(0.6)
            if not self.tap_tab("Rules"):
                raise CheckFailure(f"Rules tab not found after archived check {stage}")
            rules = self.wait_until(
                lambda candidate: candidate if "New rule" in candidate else None,
                10,
                overlay=False,
            )
            if rules is None:
                raise CheckFailure(f"Rules screen did not reopen after archived check {stage}")

        def check_no_overflow(xml: str, name: str) -> None:
            width, _ = self.screen_size()
            clipped: list[str] = []
            for candidate in self.nodes(xml):
                bounds = parse_bounds(candidate)
                if bounds is None:
                    continue
                label = candidate.attrib.get("text", "") or candidate.attrib.get("content-desc", "")
                if label and (bounds[0] < 0 or bounds[2] > width + 1):
                    clipped.append(f"{label[:40]!r} {bounds}")
            self.check(
                not clipped,
                name,
                f"no labelled node exceeds the {width}px width" if not clipped else f"overflow: {clipped[:3]}",
            )

        # 1. Empty custom categories screen with the seeded messages still present.
        xml = open_manage()
        for needle, name in (
            ("Categories", "header"),
            ("Saved on this phone. No account needed.", "subtitle"),
            ("No categories yet", "empty title"),
            (
                "Make one for messages your rules file into. System categories still work.",
                "empty detail",
            ),
            ("10 built in · always available", "system subtitle"),
            ("No archived categories", "archived subtitle"),
            (
                "Categories are used by rules and the Filter menu as soon as you save them.",
                "footer note",
            ),
        ):
            self.require(needle in xml, f"categories empty {name}", f"screen shows {name}")
        self.require("New category" in xml, "categories new action", "New category action is shown")
        self.require(
            db_scalar(
                "SELECT COUNT(*) FROM categories WHERE tenant_id = '" + TENANT + "' AND is_system = 1;\n"
            )
            == "10",
            "categories ten built-in rows",
            "local store has the 10 built-in categories",
        )
        self.require(custom_count() == "0", "categories no custom rows", "no custom category yet")
        self.snapshot("categories-empty")

        # 2. System categories disclosure, and opening Deliveries filters the Inbox.
        tap_system_row()
        self.pass_check("system categories row", "System categories row taps")
        names = (
            "Transactions",
            "Tasks",
            "Events",
            "Reminders",
            "Deliveries",
            "Travel",
            "Security",
            "Communication",
            "Promotions",
            "Other",
        )
        seen: set[str] = set()
        for _ in range(14):
            current = self.dump_xml()
            for name in names:
                if name in seen:
                    continue
                if any(
                    node.attrib.get("content-desc", "").startswith(name + ". ")
                    for node in self.nodes(current)
                ):
                    seen.add(name)
            if len(seen) == len(names):
                break
            self.swipe("up")
        self.require(
            len(seen) == len(names),
            "system categories expanded",
            f"expanded disclosure shows {len(seen)} of 10 built-in categories",
        )
        for _ in range(10):
            self.swipe("down")
        time.sleep(0.4)
        xml, deliveries = scroll_desc_prefix("Deliveries. ", max_swipes=14)
        self.require(deliveries is not None, "system category row", "Deliveries row is shown under System categories")
        if deliveries is not None:
            desc = deliveries.attrib.get("content-desc", "")
            self.require(
                "1 message" in desc,
                "system category row count",
                f"Deliveries row shows the seeded filed message count: {desc!r}",
            )
            self.tap_node(deliveries)
        filtered = self.wait_until(
            lambda candidate: candidate
            if "Search the inbox" in candidate and "Remove Deliveries filter" in candidate
            else None,
            10,
            overlay=False,
        )
        if filtered is None:
            self.snapshot("system-category-filter-miss", include_full_logcat=True)
        self.require(
            filtered is not None,
            "system category opens filtered Inbox",
            "tapping Deliveries opened Inbox with a Remove Deliveries filter chip",
        )
        self.require(
            "Rule filed parcel update." in (filtered or "")
            and "Old message saved before the update." not in (filtered or ""),
            "system category filter narrows Inbox",
            "filtered Inbox shows the Deliveries message and hides other messages",
        )
        self.snapshot("system-category-inbox-light")
        if filtered is not None and self.tap_desc("Remove Deliveries filter", filtered):
            cleared = self.wait_until(
                lambda candidate: candidate if "Remove Deliveries filter" not in candidate else None,
                6,
                overlay=False,
            )
            self.require(cleared is not None, "system category filter cleared", "the category filter chip clears")
        else:
            self.require(False, "system category filter chip", "Remove Deliveries filter chip was tappable")

        # 3. Create a custom category; empty name is refused.
        self.relaunch_inbox()
        xml = open_manage()
        self.require(self.tap_desc("New category", xml), "new category opens", "New category opens the form")
        new_xml = self.wait_until(
            lambda candidate: candidate
            if "New category" in candidate and "Save category" in candidate and "Note (optional)" in candidate
            else None,
            12,
            overlay=False,
        )
        if new_xml is None:
            self.snapshot("category-new-miss", include_full_logcat=True)
            raise CheckFailure("New category form did not open")
        self.require("Name" in new_xml, "category new name field", "form shows the Name field")
        self.require(
            "A note for yourself. Only shown when you edit this category." in new_xml,
            "category note hint",
            "form shows the note hint",
        )
        if not self.tap_text("Save category", new_xml):
            xml, save_node = self.scroll_detail_to(label="Save category", max_swipes=8)
            if save_node is not None:
                self.tap_node(save_node)
        empty_error = self.wait_until(
            lambda candidate: candidate if "Enter a category name." in candidate else None,
            8,
            overlay=False,
        )
        self.require(
            empty_error is not None,
            "category empty name error",
            "saving with an empty name shows Enter a category name.",
        )
        self.require(custom_count() == "0", "category empty save blocked", "no custom category stored after empty save")
        self.snapshot("category-new-empty-error")
        type_into("Name", 0, "Trips")
        type_into("Note (optional)", 1, "Bookings and travel plans")
        self.dismiss_keyboard()
        xml = self.dump_xml()
        self.require(
            "Enter a category name." not in xml,
            "category name error cleared",
            "typing a name clears the empty-name error",
        )
        if not self.tap_text("Save category", xml):
            xml, save_node = self.scroll_detail_to(label="Save category", max_swipes=8)
            if save_node is not None:
                self.tap_node(save_node)
        listed = self.wait_until(
            lambda candidate: candidate
            if "Your categories" in candidate and "Trips" in candidate and "No categories yet" not in candidate
            else None,
            12,
            overlay=False,
        )
        if listed is None:
            self.snapshot("category-created-miss", include_full_logcat=True)
        self.require(listed is not None, "category created in list", "Categories screen lists Trips under Your categories")
        self.require(
            'content-desc="Trips. No messages yet"' in (listed or ""),
            "category row subtitle",
            "Trips row shows No messages yet",
        )
        row = db_scalar(
            "SELECT name || '|' || slug || '|' || COALESCE(description,'') || '|' || is_system || '|' || "
            "COALESCE(archived_at,'') || '|' || sort_order FROM categories WHERE tenant_id = '" + TENANT + "' "
            "AND is_system = 0;\n"
        )
        self.require(
            row == "Trips|trips|Bookings and travel plans|0||0",
            "category stored locally",
            f"stored custom category row: {row!r}",
        )
        self.snapshot("categories-one")

        # 4. Duplicate name error, then the saved New draft reopens and becomes the second category.
        self.require(self.tap_desc("New category", listed or self.dump_xml()), "new category open again", "New category opens again")
        new_xml = self.wait_until(
            lambda candidate: candidate
            if "New category" in candidate and "Save category" in candidate
            else None,
            12,
            overlay=False,
        )
        if new_xml is None:
            raise CheckFailure("New category form did not open for the duplicate check")
        type_into("Name", 0, "Trips")
        self.dismiss_keyboard()
        xml = self.dump_xml()
        if not self.tap_text("Save category", xml):
            xml, save_node = self.scroll_detail_to(label="Save category", max_swipes=8)
            if save_node is not None:
                self.tap_node(save_node)
        duplicate = self.wait_until(
            lambda candidate: candidate if "A category with that name already exists." in candidate else None,
            10,
            overlay=False,
        )
        if duplicate is None:
            self.snapshot("category-duplicate-miss", include_full_logcat=True)
        self.require(
            duplicate is not None,
            "category duplicate name error",
            "saving a duplicate name shows A category with that name already exists.",
        )
        self.require(custom_count() == "1", "category duplicate save blocked", "still one custom category after duplicate save")
        self.snapshot("category-new-duplicate-error")
        self.require(self.tap_desc("Go back", duplicate or self.dump_xml()), "category new back", "Go back leaves the new form")
        back_list = self.wait_until(
            lambda candidate: candidate if "Your categories" in candidate and "Trips" in candidate else None,
            10,
            overlay=False,
        )
        self.require(back_list is not None, "category back to list", "back returns to Categories list")
        self.require(self.tap_desc("New category", back_list or self.dump_xml()), "new category reopen", "New category reopens")
        reopened_new = self.wait_until(
            lambda candidate: candidate
            if "New category" in candidate and "Save category" in candidate
            else None,
            12,
            overlay=False,
        )
        draft_name = field_text(reopened_new or "", "Name", 0)
        self.require(
            draft_name == "Trips",
            "category new draft kept",
            f"reopened New form shows saved draft in Name: {draft_name!r}",
        )
        type_into("Name", 0, "Bills", clear_chars=5)
        self.dismiss_keyboard()
        xml = self.dump_xml()
        if not self.tap_text("Save category", xml):
            xml, save_node = self.scroll_detail_to(label="Save category", max_swipes=8)
            if save_node is not None:
                self.tap_node(save_node)
        listed = self.wait_until(
            lambda candidate: candidate
            if "Your categories" in candidate and "Bills" in candidate and "Trips" in candidate
            else None,
            12,
            overlay=False,
        )
        if listed is None:
            self.snapshot("category-second-miss", include_full_logcat=True)
        self.require(listed is not None, "second category listed", "Categories screen lists both Trips and Bills")
        self.require(
            custom_order() == "Trips:0,Bills:1",
            "category saved order",
            f"custom category order is {custom_order()!r}",
        )
        self.snapshot("categories-two")

        # 5. Edit Bills: move up and down, note draft across back, rename saved, order holds over relaunch.
        xml, bills = scroll_desc("Bills. No messages yet", max_swipes=8)
        self.require(bills is not None, "bills row present", "Bills row is on the Categories screen")
        if bills is not None:
            self.tap_node(bills)
        edit = self.wait_until(
            lambda candidate: candidate
            if "Edit category" in candidate and "Save changes" in candidate
            else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("category-edit-miss", include_full_logcat=True)
            raise CheckFailure("Edit category form did not open for Bills")
        for needle, name in (
            ("Order", "order heading"),
            ("2 of 2 in Your categories.", "position caption"),
            ("Archive category", "archive action"),
            ("Delete category", "delete action"),
        ):
            self.require(needle in edit, f"category edit {name}", f"edit form shows {name}")
        up = self.find_node(edit, desc="Move Bills up")
        down = self.find_node(edit, desc="Move Bills down")
        self.require(
            up is not None and up.attrib.get("enabled") == "true",
            "category move up enabled",
            "Move Bills up is enabled at position 2 of 2",
        )
        self.require(
            down is not None and down.attrib.get("enabled") == "false",
            "category move down disabled",
            "Move Bills down is disabled at position 2 of 2",
        )
        if up is not None:
            self.tap_node(up)
        moved = self.wait_until(
            lambda candidate: candidate if "1 of 2 in Your categories." in candidate else None,
            8,
            overlay=False,
        )
        self.require(moved is not None, "category moved up", "Bills moves to position 1 of 2")
        self.require(
            custom_order() == "Bills:0,Trips:1",
            "category reorder up stored",
            f"stored order after Move up is {custom_order()!r}",
        )
        up = self.find_node(moved or "", desc="Move Bills up")
        down = self.find_node(moved or "", desc="Move Bills down")
        self.require(
            up is not None and up.attrib.get("enabled") == "false",
            "category move up disabled at top",
            "Move Bills up is disabled at position 1 of 2",
        )
        self.require(
            down is not None and down.attrib.get("enabled") == "true",
            "category move down enabled after moving up",
            "Move Bills down is enabled at position 1 of 2",
        )
        if down is not None:
            self.tap_node(down)
        moved_down = self.wait_until(
            lambda candidate: candidate if "2 of 2 in Your categories." in candidate else None,
            8,
            overlay=False,
        )
        self.require(moved_down is not None, "category moved down", "Bills moves back to position 2 of 2")
        self.require(
            custom_order() == "Trips:0,Bills:1",
            "category reorder down stored",
            f"stored order after Move down is {custom_order()!r}",
        )
        up = self.find_node(moved_down or "", desc="Move Bills up")
        down = self.find_node(moved_down or "", desc="Move Bills down")
        self.require(
            down is not None and down.attrib.get("enabled") == "false",
            "category move down disabled at bottom",
            "Move Bills down is disabled at position 2 of 2 again",
        )
        if up is not None:
            self.tap_node(up)
        moved = self.wait_until(
            lambda candidate: candidate if "1 of 2 in Your categories." in candidate else None,
            8,
            overlay=False,
        )
        self.require(moved is not None, "category moved up again", "Bills moves to position 1 of 2")
        self.require(
            custom_order() == "Bills:0,Trips:1",
            "category reorder final stored",
            f"stored order after second Move up is {custom_order()!r}",
        )
        self.snapshot("category-edit-bills")
        type_into("Note (optional)", 1, "Monthly bills")
        self.dismiss_keyboard()
        self.require(self.tap_desc("Go back", moved or self.dump_xml()), "category edit back", "Go back leaves the edit form with a draft note")
        listed = self.wait_until(
            lambda candidate: candidate if "Your categories" in candidate and "Bills" in candidate else None,
            10,
            overlay=False,
        )
        self.require(listed is not None, "category back from edit", "back returns to Categories list")
        xml, bills = scroll_desc("Bills. No messages yet", max_swipes=8)
        if bills is not None:
            self.tap_node(bills)
        reopened_edit = self.wait_until(
            lambda candidate: candidate
            if "Edit category" in candidate and "Save changes" in candidate
            else None,
            12,
            overlay=False,
        )
        draft_note = field_text(reopened_edit or "", "Note (optional)", 1)
        self.require(
            draft_note == "Monthly bills",
            "category edit draft kept",
            f"reopened Edit form shows the draft note: {draft_note!r}",
        )
        type_into("Name", 0, "Bills Updated", clear_chars=5)
        self.dismiss_keyboard()
        xml = self.dump_xml()
        if not self.tap_text("Save changes", xml):
            xml, save_node = self.scroll_detail_to(label="Save changes", max_swipes=8)
            if save_node is not None:
                self.tap_node(save_node)
        listed = self.wait_until(
            lambda candidate: candidate if "Your categories" in candidate and "Bills Updated" in candidate else None,
            12,
            overlay=False,
        )
        if listed is None:
            self.snapshot("category-renamed-miss", include_full_logcat=True)
        self.require(listed is not None, "category renamed", "Categories screen shows Bills Updated")
        row = db_scalar(
            "SELECT name || '|' || COALESCE(description,'') || '|' || sort_order FROM categories "
            "WHERE tenant_id = '" + TENANT + "' AND is_system = 0 AND slug = 'bills';\n"
        )
        self.require(
            row == "Bills Updated|Monthly bills|0",
            "category edit stored",
            f"stored edited category row: {row!r}",
        )
        self.relaunch_inbox()
        xml = open_manage()
        self.require(
            "Bills Updated" in xml and "Trips" in xml,
            "categories survive relaunch",
            "Categories screen still lists Bills Updated and Trips after relaunch",
        )
        self.require(
            custom_order() == "Bills Updated:0,Trips:1",
            "category order holds after relaunch",
            f"stored order after relaunch is {custom_order()!r}",
        )
        bills_index = xml.find('content-desc="Bills Updated.')
        trips_index = xml.find('content-desc="Trips.')
        self.require(
            bills_index != -1 and trips_index != -1 and bills_index < trips_index,
            "category order shown after relaunch",
            "Categories screen draws Bills Updated above Trips after relaunch",
        )
        self.snapshot("categories-after-relaunch")

        # 6. Save a rule filing into Trips, then post a matching notification.
        self.require(self.tap_desc("Go back", xml), "categories leave", "Go back from Categories returns to Inbox")
        time.sleep(0.8)
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found")
        rules_screen = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate else None,
            12,
            overlay=False,
        )
        if rules_screen is None:
            self.snapshot("category-rule-rules-miss", include_full_logcat=True)
            raise CheckFailure("Rules screen did not open")
        if not tap_label("New rule", rules_screen):
            raise CheckFailure("New rule button not found")
        editor = self.wait_until(
            lambda candidate: candidate
            if "What it is called" in candidate and "V1 · NEW SERIES" in candidate
            else None,
            12,
            overlay=False,
        )
        if editor is None:
            self.snapshot("category-rule-editor-miss", include_full_logcat=True)
            raise CheckFailure("Rule editor did not open")
        edits = [node for node in self.nodes(editor) if node.attrib.get("class", "").endswith("EditText")]
        self.require(len(edits) >= 2, "category rule editor fields", f"found {len(edits)} rule editor inputs")
        if len(edits) < 2:
            return
        self.tap_node(edits[0])
        time.sleep(0.4)
        self.shell("input text TripsRule")
        time.sleep(0.5)
        self.tap_node(edits[1])
        time.sleep(0.4)
        self.shell("input text sent%sby%sTrip%sSender")
        time.sleep(1.2)
        self.dismiss_keyboard()
        editor = self.dump_xml()
        self.require(
            "TripsRule" in editor and "Trip Sender" in editor,
            "category rule compiled plan",
            "editor shows the rule name and compiled sender predicate for Trip Sender",
        )
        xml, category_node = self.scroll_detail_to(label="Trips", max_swipes=14)
        if category_node is None:
            category_node = self.find_node(xml, contains="Trips")
        self.require(category_node is not None, "category rule Trips target", "Trips category button is shown")
        if category_node is not None:
            self.tap_node(category_node)
            time.sleep(0.5)
        xml, save_node = self.scroll_detail_to(label="Save v1", max_swipes=12)
        if save_node is None:
            save_node = self.find_node(xml, desc="Save v1")
        if save_node is not None:
            self.tap_node(save_node)
        elif not self.tap_text("Save v1", xml):
            self.snapshot("category-rule-save-miss", include_full_logcat=True)
            raise CheckFailure("Save v1 button not found")
        saved_rules = self.wait_until(
            lambda candidate: candidate
            if "TripsRule" in candidate and "Rules" in candidate and "Save v1" not in candidate
            else None,
            15,
            overlay=False,
        )
        if saved_rules is None:
            self.snapshot("category-rule-saved-miss", include_full_logcat=True)
        self.require(saved_rules is not None, "category rule saved", "Rules screen lists TripsRule")
        rule_row = db_scalar(
            "SELECT id || '|' || COALESCE(category_id,'') || '|' || series_id FROM filter_rules "
            "WHERE tenant_id = '" + TENANT + "' AND name = 'TripsRule' ORDER BY version DESC LIMIT 1;\n"
        )
        trips_id = db_scalar(
            "SELECT id FROM categories WHERE tenant_id = '" + TENANT + "' AND name = 'Trips';\n"
        )
        rule_parts = rule_row.split("|")
        self.require(
            len(rule_parts) == 3
            and rule_parts[1] == trips_id
            and trips_id != ""
            and rule_parts[2] != "",
            "category rule stored target",
            f"stored rule row: {rule_row!r}",
        )
        trips_rule_id = rule_parts[0] if rule_parts else ""
        trips_rule_series = rule_parts[2] if len(rule_parts) > 2 else ""
        self.snapshot("category-rule-saved")
        self.set_clock(local_pkt(2027, 1, 2, 10, 20))
        created = self.post(
            ident=1601,
            sender="Trip Sender",
            title="Trip booking",
            text="Trip filed message.",
        )
        filed_archive_id = created[0]["id"]
        self.relaunch_inbox()
        deadline = time.time() + 30
        classification = ""
        while time.time() < deadline:
            classification = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COALESCE(c.filter_rule_id,'') || '|' || COALESCE(cat.slug,'') || '|' || "
                "COALESCE(c.origin,'') FROM classifications c LEFT JOIN categories cat "
                "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{filed_archive_id}' AND c.superseded_at IS NULL;\n",
            ).strip()
            if classification.endswith("|trips|device"):
                break
            time.sleep(0.8)
        if not classification.endswith("|trips|device"):
            self.snapshot("category-rule-filing-miss", include_full_logcat=True)
        self.require(
            classification.startswith(trips_rule_id + "|")
            and classification.endswith("|trips|device"),
            "category rule files message",
            f"classification for the posted message: {classification!r}",
        )

        # Filter lists both custom categories before Trips is archived.
        sheet = open_filter()
        for label in ("Trips", "Bills Updated", "Deliveries"):
            self.require(
                self.find_node(sheet, desc=label) is not None
                or self.find_node(sheet, text=label) is not None,
                f"filter shows {label} before archive",
                f"Filter sheet has the {label} category chip",
            )
        self.snapshot("filter-before-archive-light")
        close_filter()

        # 7. Category row count, delete dialog copy + Cancel, then Archive keeps the message filed.
        xml = open_manage()
        deadline = time.time() + 12
        while time.time() < deadline and "Trips. 1 message" not in xml:
            time.sleep(0.7)
            xml = self.dump_xml()
        if "Trips. 1 message" not in xml:
            xml, trips_row = scroll_desc("Trips. 1 message", max_swipes=8)
        else:
            trips_row = self.find_node(xml, desc="Trips. 1 message")
        if trips_row is None:
            self.snapshot("category-count-row-miss", include_full_logcat=True)
        self.check(
            trips_row is not None,
            "category row message count",
            "Trips row shows 1 message after the rule filed a capture",
        )
        self.check(
            'content-desc="Bills Updated. No messages yet"' in xml,
            "category empty row subtitle",
            "Bills Updated row shows No messages yet",
        )
        self.snapshot("categories-with-message")
        if trips_row is not None:
            self.tap_node(trips_row)
        edit = self.wait_until(
            lambda candidate: candidate
            if "Edit category" in candidate and "Save changes" in candidate
            else None,
            12,
            overlay=False,
        )
        if edit is None:
            raise CheckFailure("Edit category form did not open for Trips")
        xml, delete_node = self.scroll_detail_to(label="Delete category", max_swipes=10)
        if delete_node is not None:
            self.tap_node(delete_node)
        dialog = self.wait_until(
            lambda candidate: candidate if "Delete Trips?" in candidate else None,
            10,
            overlay=False,
        )
        if dialog is None:
            self.snapshot("category-delete-dialog-miss", include_full_logcat=True)
        self.check(dialog is not None, "category delete dialog", "Delete category opens Delete Trips?")
        delete_detail = (
            "1 message filed here will move to Unfiled. This can't be undone. Archive instead to keep it filed."
        )
        for needle, name in (
            (delete_detail, "message count copy"),
            ("Cancel", "Cancel"),
            ("Delete", "Delete"),
        ):
            self.check(needle in (dialog or ""), f"category delete dialog {name}", f"dialog shows {name}")
        self.snapshot("category-delete-dialog")
        if dialog is not None:
            self.check(tap_label("Cancel", dialog), "category delete cancel", "Cancel is tapped")
            time.sleep(0.7)
        else:
            self.check(False, "category delete cancel", "Cancel could not be tapped without the dialog")
        after_cancel = self.dump_xml()
        self.check(
            "Delete Trips?" not in after_cancel and "Edit category" in after_cancel,
            "category delete cancelled",
            "Cancel returns to the edit form and keeps Trips",
        )
        self.check(
            db_scalar("SELECT COUNT(*) FROM categories WHERE tenant_id = '" + TENANT + "' AND name = 'Trips';\n") == "1",
            "category cancel keeps row",
            "Trips still exists after Cancel",
        )
        xml, archive_node = self.scroll_detail_to(label="Archive category", max_swipes=10)
        if archive_node is not None:
            self.tap_node(archive_node)
        listed = self.wait_until(
            lambda candidate: candidate
            if "Your categories" in candidate
            and "Bills Updated" in candidate
            and "1 category · restore or delete" in candidate
            else None,
            12,
            overlay=False,
        )
        if listed is None:
            self.snapshot("category-archived-miss", include_full_logcat=True)
        self.check(
            listed is not None and "Trips" not in listed,
            "category archived",
            "Archiving Trips returns to Categories without Trips and says 1 category · restore or delete",
        )
        archived_row = db_scalar(
            "SELECT COALESCE(archived_at,'') || '|' || sort_order FROM categories WHERE tenant_id = '"
            + TENANT
            + "' AND name = 'Trips';\n"
        )
        self.check(
            archived_row.startswith("20") and archived_row.endswith("|1"),
            "category archive stored",
            f"Trips archived_at/sort_order: {archived_row!r}",
        )
        filed_still = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT COALESCE(cat.slug,'NULL') FROM classifications c "
            "JOIN categories cat ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{filed_archive_id}' AND c.superseded_at IS NULL;\n",
        ).strip()
        self.check(
            filed_still == "trips",
            "category archive keeps message filed",
            f"message category after archive: {filed_still!r}",
        )

        # Archive hides the category from the Inbox Filter.
        self.relaunch_inbox()
        sheet = open_filter()
        self.check(
            self.find_node(sheet, desc="Trips") is None and self.find_node(sheet, text="Trips") is None,
            "archived category hidden from Filter",
            "Filter sheet no longer offers the archived Trips category",
        )
        for label in ("Bills Updated", "Deliveries"):
            self.check(
                self.find_node(sheet, desc=label) is not None
                or self.find_node(sheet, text=label) is not None,
                f"filter keeps {label} after archive",
                f"Filter sheet still has the {label} category chip",
            )
        self.snapshot("filter-archived-light")
        close_filter()

        # A new match for the archived category's rule goes to Unfiled.
        self.set_clock(local_pkt(2027, 1, 2, 10, 25))
        created = self.post(
            ident=1602,
            sender="Trip Sender",
            title="Trip while archived",
            text="Second trip message while Trips is archived.",
        )
        archived_match_id = created[0]["id"]
        self.relaunch_inbox()
        deadline = time.time() + 30
        archived_class = ""
        while time.time() < deadline:
            archived_class = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COALESCE(c.filter_rule_id,'') || '|' || COALESCE(cat.slug,'') || '|' || "
                "COALESCE(c.origin,'') FROM classifications c LEFT JOIN categories cat "
                "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{archived_match_id}' AND c.superseded_at IS NULL;\n",
            ).strip()
            if archived_class == f"{trips_rule_id}||device":
                break
            time.sleep(0.8)
        self.check(
            archived_class == f"{trips_rule_id}||device",
            "archived category rule sends new match to Unfiled",
            f"classification for the new match while archived: {archived_class!r}",
        )
        self.check(
            self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COALESCE(cat.slug,'NULL') FROM classifications c "
                "JOIN categories cat ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{filed_archive_id}' AND c.superseded_at IS NULL;\n",
            ).strip()
            == "trips",
            "archived category keeps earlier message filed",
            "the already filed message stays under Trips after the new match lands in Unfiled",
        )

        # 8. The archived category's rule can still be paused, resumed and renamed, and the filed
        # message keeps its original classification row and 1 message count through each change.
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found after archive")
        rules_wait = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate else None,
            12,
            overlay=False,
        )
        self.require(rules_wait is not None, "rules opens after archive", "Rules screen opens with rules")
        original_state = class_state(filed_archive_id)
        original_class_id = original_state[0]
        self.check(
            original_state[1] == "trips" and original_state[2] == trips_rule_id,
            "archived message has original classification before pause",
            f"before pause: active classification {original_state!r}",
        )
        self.check(
            class_history_count(filed_archive_id) == "1",
            "one classification row before pausing archived rule",
            f"original message has {class_history_count(filed_archive_id)} classification row(s) before pause",
        )
        pause_archived_detail = (
            "While this rule is paused, messages it filed move to Unfiled unless another rule matches them. "
            "Enable it again to file them back. Messages in archived categories stay where they are."
        )
        enable_detail = (
            "This rule starts filing again, including saved messages that match it, unless another rule "
            "matches them first. Messages in archived categories stay where they are."
        )
        toggle_rule_switch(
            "TripsRule, version 1, enabled",
            "Pause this rule?",
            pause_archived_detail,
            "Pause rule",
            "TripsRule, version 2, paused",
            "0",
            "2",
            "TripsRule",
            trips_id,
            snapshot_name="rule-pause-dialog-light",
        )
        after_pause = class_state(filed_archive_id)
        self.check(
            after_pause[0] == original_class_id
            and after_pause[1] == "trips"
            and after_pause[2] == trips_rule_id,
            "archived message keeps original classification after pause",
            f"after pause: active classification {after_pause!r}, expected original row {original_class_id!r} to Trips under {trips_rule_id}",
        )
        self.check(
            class_history_count(filed_archive_id) == "1",
            "archived message classification not superseded after pause",
            f"after pause: {class_history_count(filed_archive_id)} classification row(s), expected the original 1",
        )
        archived_card_check("pause", "1 message")
        toggle_rule_switch(
            "TripsRule, version 2, paused",
            "Enable this rule?",
            enable_detail,
            "Enable rule",
            "TripsRule, version 3, enabled",
            "1",
            "3",
            "TripsRule",
            trips_id,
        )
        after_enable = class_state(filed_archive_id)
        self.check(
            after_enable[0] == original_class_id
            and after_enable[1] == "trips"
            and after_enable[2] == trips_rule_id,
            "archived message keeps original classification after enable",
            f"after enable: active classification {after_enable!r}, expected original row {original_class_id!r} to Trips under {trips_rule_id}",
        )
        self.check(
            class_history_count(filed_archive_id) == "1",
            "archived message classification not superseded after enable",
            f"after enable: {class_history_count(filed_archive_id)} classification row(s), expected the original 1",
        )
        archived_card_check("enable", "1 message")
        xml, row = find_rule_row("TripsRule, version 3, enabled")
        self.require(row is not None, "renamable archived rule row", "TripsRule is openable for rename")
        if row is not None:
            self.tap_node(row)
        editor = self.wait_until(
            lambda candidate: candidate
            if "Edit rule" in candidate and "What it is called" in candidate
            else None,
            12,
            overlay=False,
        )
        if editor is None:
            self.snapshot("rule-rename-editor-miss", include_full_logcat=True)
            raise CheckFailure("Rule editor did not open for TripsRule")
        edits = [node for node in self.nodes(editor) if node.attrib.get("class", "").endswith("EditText")]
        self.check(len(edits) >= 2, "rule rename fields", f"found {len(edits)} rule editor inputs")
        if len(edits) >= 2:
            self.tap_node(edits[0])
            time.sleep(0.3)
            self.shell("input keyevent 123")
            self.shell("for i in $(seq 1 9); do input keyevent 67; done")
            time.sleep(0.3)
            self.shell("input text TripsArchiveRule")
            time.sleep(0.5)
        self.dismiss_keyboard()
        editor = self.dump_xml()
        self.check(
            "TripsArchiveRule" in editor,
            "rule renamed in editor",
            "rule editor shows the new name TripsArchiveRule",
        )
        xml, archived_option = self.scroll_detail_to(label="Trips (archived)", max_swipes=14)
        self.check(
            archived_option is not None,
            "rule editor archived option after rename",
            "rule editor still shows Trips (archived) as the category option",
        )
        caption = "Trips is archived. This rule keeps it as its category, but new matches will not be filed there."
        if caption not in xml:
            xml, caption_node = self.scroll_detail_to(text=caption, max_swipes=8)
        self.check(
            caption in xml,
            "rule editor archived caption after rename",
            "rule editor explains Trips is archived and new matches will not file there",
        )
        xml, save_node = self.scroll_detail_to(label="Save as v4", max_swipes=14)
        if save_node is None:
            save_node = self.find_node(xml, desc="Save as v4")
        if save_node is not None:
            self.tap_node(save_node)
        elif not self.tap_text("Save as v4", xml):
            raise CheckFailure("Save as v4 button not found")
        xml, row = find_rule_row("TripsArchiveRule, version 4, enabled")
        self.check(row is not None, "renamed rule listed", "Rules shows TripsArchiveRule at version 4 enabled")
        rule_state = db_scalar(
            "SELECT version || '|' || enabled || '|' || name || '|' || COALESCE(category_id, 'NULL') "
            "FROM filter_rules WHERE tenant_id = '" + TENANT + "' AND series_id = '"
            + trips_rule_series + "' ORDER BY version DESC LIMIT 1;\n"
        )
        self.check(
            rule_state == f"4|1|TripsArchiveRule|{trips_id}",
            "renamed rule stored with archived category",
            f"latest rule revision after rename: {rule_state!r}",
        )
        versions = db_scalar(
            "SELECT COUNT(*) FROM filter_rules WHERE tenant_id = '" + TENANT
            + "' AND series_id = '" + trips_rule_series + "';\n"
        )
        self.check(versions == "4", "renamed rule keeps revisions", f"{versions} revisions kept")
        after_rename = class_state(filed_archive_id)
        self.check(
            after_rename[0] == original_class_id
            and after_rename[1] == "trips"
            and after_rename[2] == trips_rule_id,
            "archived message keeps original classification after rename",
            f"after rename: active classification {after_rename!r}, expected original row {original_class_id!r} to Trips under {trips_rule_id}",
        )
        self.check(
            class_history_count(filed_archive_id) == "1",
            "archived message classification not superseded after rename",
            f"after rename: {class_history_count(filed_archive_id)} classification row(s), expected the original 1",
        )
        self.snapshot("rule-renamed-light")
        archived_card_check("rename", "1 message")

        # 9. Restore returns Trips to its saved order; the filed message stays in Trips under the
        # renamed rule's revision and matching messages file again once the category is active.
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found")
        time.sleep(0.6)
        xml = open_manage()
        tap_archived_row()
        archived_screen = self.wait_until(
            lambda candidate: candidate
            if "Restoring puts a category back in its saved order. Deleting moves its messages to Unfiled."
            in candidate
            and "Trips" in candidate
            and "1 message" in candidate
            else None,
            12,
            overlay=False,
        )
        if archived_screen is None:
            self.snapshot("archived-screen-miss", include_full_logcat=True)
            deadline = time.time() + 6
            while time.time() < deadline:
                candidate = self.dump_xml()
                if "Trips" in candidate and "Restore" in candidate:
                    archived_screen = candidate
                    break
                time.sleep(0.7)
        archived_screen = archived_screen or self.dump_xml()
        self.check("Trips" in archived_screen, "archived screen lists Trips", "Archived screen shows Trips")
        self.check(
            "1 message" in archived_screen,
            "archived screen shows Trips with 1 message",
            "Archived card shows 1 message for Trips after pause, enable and rename",
        )
        for needle, name in (
            ("1 message", "message count"),
            ("Restore", "Restore action"),
            ("Delete Trips", "Delete action"),
        ):
            self.check(needle in archived_screen, f"archived card {name}", f"card shows {name}")
        self.snapshot("archived-one")
        if not tap_label("Restore", archived_screen):
            raise CheckFailure("Restore button not found on Archived")
        empty = self.wait_until(
            lambda candidate: candidate
            if "No archived categories" in candidate and "Trips" not in candidate
            else None,
            12,
            overlay=False,
        )
        if empty is None:
            self.snapshot("archived-restore-miss", include_full_logcat=True)
        self.check(empty is not None, "category restored from archived", "Archived screen shows No archived categories after Restore")
        if not self.tap_desc("Go back", empty or self.dump_xml()):
            raise CheckFailure("Go back from Archived not found after Restore")
        listed = self.wait_until(
            lambda candidate: candidate
            if "Your categories" in candidate and "Trips" in candidate
            else None,
            12,
            overlay=False,
        )
        if listed is None:
            self.snapshot("category-restored-list-miss", include_full_logcat=True)
            listed = self.dump_xml()
        self.check("Your categories" in listed and "Trips" in listed, "restored category listed", "Trips is back in Your categories after Restore")
        restored = db_scalar(
            "SELECT COALESCE(archived_at,'NULL') || '|' || sort_order FROM categories WHERE tenant_id = '"
            + TENANT
            + "' AND name = 'Trips';\n"
        )
        self.check(restored == "NULL|1", "category restore stored", f"Trips archived_at/sort_order after restore: {restored!r}")
        self.check(
            custom_order() == "Bills Updated:0,Trips:1",
            "category restored order",
            f"order after restore is {custom_order()!r}",
        )
        renamed_rule_id = latest_rule_id(trips_rule_series)

        # Relaunch to run the foreground filing pass, then wait for the restore refile.
        self.relaunch_inbox()
        original_refiled = ("", "", "")
        archived_match_refiled = ("", "", "")
        deadline = time.time() + 30
        while time.time() < deadline:
            original_refiled = class_state(filed_archive_id)
            archived_match_refiled = class_state(archived_match_id)
            if (
                original_refiled[1] == "trips"
                and original_refiled[2] == renamed_rule_id
                and archived_match_refiled[1] == "trips"
                and archived_match_refiled[2] == renamed_rule_id
            ):
                break
            time.sleep(0.8)
        self.snapshot("restored-filing-state")
        self.check(
            original_refiled[1] == "trips" and original_refiled[2] == renamed_rule_id,
            "restored message stays in Trips under renamed rule revision",
            f"after Restore original message is filed to Trips under revision {renamed_rule_id}: state {original_refiled!r}",
        )
        self.check(
            archived_match_refiled[1] == "trips" and archived_match_refiled[2] == renamed_rule_id,
            "restored archived-window match files under renamed rule revision",
            f"after Restore archived-window match is filed to Trips under revision {renamed_rule_id}: state {archived_match_refiled!r}",
        )
        xml = open_manage()
        deadline = time.time() + 12
        while time.time() < deadline and "Trips. 2 messages" not in xml:
            time.sleep(0.7)
            xml = self.dump_xml()
        if "Trips. 2 messages" not in xml:
            xml, trips_two = scroll_desc("Trips. 2 messages", max_swipes=8)
        else:
            trips_two = self.find_node(xml, desc="Trips. 2 messages")
        self.snapshot("categories-restored")
        self.check(
            trips_two is not None,
            "restored category message count",
            "Trips row shows 2 messages after Restore refiles both matches",
        )
        if not self.tap_desc("Go back", xml):
            raise CheckFailure("Go back from Categories not found after Restore")
        self.set_clock(local_pkt(2027, 1, 2, 10, 40))
        created = self.post(
            ident=1603,
            sender="Trip Sender",
            title="Trip after restore",
            text="Third trip message after Trips is restored.",
        )
        restored_match_id = created[0]["id"]
        self.relaunch_inbox()
        restored_state = ("", "", "")
        deadline = time.time() + 30
        while time.time() < deadline:
            restored_state = class_state(restored_match_id)
            if restored_state[1] == "trips" and restored_state[2] == renamed_rule_id:
                break
            time.sleep(0.8)
        self.check(
            restored_state[1] == "trips" and restored_state[2] == renamed_rule_id,
            "restored category files new matches again",
            f"new match after Restore is filed to Trips under revision {renamed_rule_id}: state {restored_state!r}",
        )
        xml = open_manage()
        deadline = time.time() + 12
        while time.time() < deadline and "Trips. 3 messages" not in xml:
            time.sleep(0.7)
            xml = self.dump_xml()
        if "Trips. 3 messages" not in xml:
            xml, trips_three = scroll_desc("Trips. 3 messages", max_swipes=8)
        else:
            trips_three = self.find_node(xml, desc="Trips. 3 messages")
        self.snapshot("categories-restored-refiled")
        self.check(
            trips_three is not None,
            "restored category message count after new match",
            "Trips row shows 3 messages after Restore and the new match",
        )

        # 9b. An active category's rule: pausing moves its messages to Unfiled; enabling files them back.
        if not self.tap_desc("Go back", xml):
            raise CheckFailure("Go back from Categories not found before active rule check")
        time.sleep(0.8)
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found for active category rule check")
        active_rules = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate else None,
            12,
            overlay=False,
        )
        if active_rules is None:
            raise CheckFailure("Rules screen did not open for active category rule check")
        toggle_rule_switch(
            "TripsArchiveRule, version 4, enabled",
            "Pause this rule?",
            pause_archived_detail,
            "Pause rule",
            "TripsArchiveRule, version 5, paused",
            "0",
            "5",
            "TripsArchiveRule",
            trips_id,
            snapshot_name="rule-pause-active-dialog-light",
        )
        trip_ids_all = (
            ("original", filed_archive_id),
            ("archived match", archived_match_id),
            ("restored match", restored_match_id),
        )
        states_after_pause: dict[str, tuple[str, str, str]] = {}
        deadline = time.time() + 30
        while time.time() < deadline:
            states_after_pause = {label: class_state(aid) for label, aid in trip_ids_all}
            if all(state[1] in ("NO_ROW", "NULL") for state in states_after_pause.values()):
                break
            time.sleep(0.8)
        for label, _aid in trip_ids_all:
            st = states_after_pause[label]
            self.check(
                st[1] in ("NO_ROW", "NULL"),
                f"active category pause unfiles message ({label})",
                f"after pausing active rule, {label} message is unfiled: state {st!r}",
            )
        time.sleep(0.6)
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found after pausing active rule")
        time.sleep(0.6)
        active_cat_xml = open_manage()
        deadline = time.time() + 10
        while time.time() < deadline and "Trips. No messages yet" not in active_cat_xml:
            time.sleep(0.7)
            active_cat_xml = self.dump_xml()
        if "Trips. No messages yet" not in active_cat_xml:
            active_cat_xml, trips_empty_row = scroll_desc("Trips. No messages yet", max_swipes=8)
        self.snapshot("categories-active-paused")
        self.check(
            "Trips. No messages yet" in active_cat_xml,
            "active category pause row shows No messages yet",
            "Categories shows Trips. No messages yet after pausing its rule while active",
        )
        if not self.tap_desc("Go back", active_cat_xml):
            raise CheckFailure("Go back from Categories not found after active pause")
        time.sleep(0.8)
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found after active pause")
        active_rules = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate else None,
            12,
            overlay=False,
        )
        if active_rules is None:
            raise CheckFailure("Rules screen did not open after active pause")
        toggle_rule_switch(
            "TripsArchiveRule, version 5, paused",
            "Enable this rule?",
            enable_detail,
            "Enable rule",
            "TripsArchiveRule, version 6, enabled",
            "1",
            "6",
            "TripsArchiveRule",
            trips_id,
            snapshot_name="rule-enable-active-dialog-light",
        )
        enabled_rule_id = latest_rule_id(trips_rule_series)
        states_after_enable: dict[str, tuple[str, str, str]] = {}
        deadline = time.time() + 30
        while time.time() < deadline:
            states_after_enable = {label: class_state(aid) for label, aid in trip_ids_all}
            if all(
                state[1] == "trips" and state[2] == enabled_rule_id
                for state in states_after_enable.values()
            ):
                break
            time.sleep(0.8)
        for label, _aid in trip_ids_all:
            st = states_after_enable[label]
            self.check(
                st[1] == "trips" and st[2] == enabled_rule_id,
                f"active category enable files message back ({label})",
                f"after enabling active rule, {label} message refiles to Trips under revision {enabled_rule_id}: state {st!r}",
            )
        time.sleep(0.6)
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found after enabling active rule")
        time.sleep(0.6)
        active_cat_xml = open_manage()
        deadline = time.time() + 12
        while time.time() < deadline and "Trips. 3 messages" not in active_cat_xml:
            time.sleep(0.7)
            active_cat_xml = self.dump_xml()
        if "Trips. 3 messages" not in active_cat_xml:
            active_cat_xml, trips_three_row = scroll_desc("Trips. 3 messages", max_swipes=8)
        self.snapshot("categories-active-enabled")
        self.check(
            "Trips. 3 messages" in active_cat_xml,
            "active category enable row shows 3 messages",
            "Categories shows Trips. 3 messages after enabling its rule while active",
        )
        if self.find_node(active_cat_xml, desc="Go back") is not None:
            self.tap_desc("Go back", active_cat_xml)
            time.sleep(0.8)

        # 10. Light, dark and 200% font screenshots while both categories are active.
        self.shell("cmd uimode night no")
        self.shell("settings put system font_scale 1.0")
        time.sleep(0.8)
        self.relaunch_inbox()
        xml = open_manage()
        self.snapshot("category-light-list")
        self.light_palette_checks("category-light-list", "categories", soft=True)
        tap_system_row()
        self.snapshot("category-light-system-expanded")
        current = self.dump_xml()
        if self.find_node(current, desc="System categories") is not None:
            self.tap_desc("System categories", current)
            time.sleep(0.6)
        xml, trips_row = scroll_desc("Trips. 3 messages", max_swipes=10)
        self.check(trips_row is not None, "light trips row", "Trips row with 3 messages is reachable in light mode")
        if trips_row is not None:
            self.tap_node(trips_row)
        edit = self.wait_until(
            lambda candidate: candidate
            if "Edit category" in candidate and "Save changes" in candidate
            else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("category-light-edit-miss", include_full_logcat=True)
            self.check(False, "light edit open", "Edit category opens in light mode")
            self.relaunch_inbox()
        else:
            self.snapshot("category-light-edit")
            self.light_palette_checks("category-light-edit", "category edit", soft=True)
            if self.tap_desc("Go back", edit):
                self.pass_check("light edit back", "Go back returns to Categories")
                time.sleep(0.6)
                if self.tap_desc("Go back", self.dump_xml()):
                    self.pass_check("light categories back", "Go back returns to Inbox")
                    time.sleep(0.6)
                else:
                    self.check(False, "light categories back", "Go back returns to Inbox")
                    self.relaunch_inbox()
            else:
                self.check(False, "light edit back", "Go back returns to Categories")
                self.relaunch_inbox()
        xml = open_manage()
        archived_screen = tap_archived_row()
        archived_screen = self.wait_until(
            lambda candidate: candidate if "No archived categories" in candidate else None,
            10,
            overlay=False,
        )
        self.snapshot("category-light-archived-empty")
        self.check(archived_screen is not None, "light archived empty", "Archived screen shows empty state in light")
        if archived_screen is not None:
            self.tap_desc("Go back", archived_screen)
            time.sleep(0.6)
        if self.find_node(self.dump_xml(), desc="Go back") is not None:
            self.tap_desc("Go back", self.dump_xml())
            time.sleep(0.6)
        self.wait_inbox_ready(12)
        sheet = open_filter()
        self.snapshot("category-light-filter")
        close_filter()

        self.shell("cmd uimode night yes")
        time.sleep(1.0)
        self.relaunch_inbox()
        xml = open_manage()
        self.snapshot("category-dark-list")
        self.dark_palette_checks("category-dark-list", "categories", accent=True, soft=True)
        archived_screen = tap_archived_row()
        archived_screen = self.wait_until(
            lambda candidate: candidate
            if "Restoring puts a category back in its saved order." in candidate
            and "No archived categories" in candidate
            else None,
            10,
            overlay=False,
        )
        if archived_screen is None:
            self.snapshot("category-dark-archived-miss", include_full_logcat=True)
            self.check(False, "dark archived open", "Archived screen opens empty in dark mode")
            self.relaunch_inbox()
            xml = open_manage()
        else:
            self.snapshot("category-dark-archived")
            self.dark_palette_checks("category-dark-archived", "archived", accent=False, soft=True)
            if self.tap_desc("Go back", archived_screen):
                self.pass_check("dark archived back", "Go back returns to Categories")
                time.sleep(0.7)
            else:
                self.check(False, "dark archived back", "Go back returns to Categories")
                self.relaunch_inbox()
                xml = open_manage()
        xml, trips_row = scroll_desc("Trips. 3 messages", max_swipes=10)
        self.check(trips_row is not None, "dark trips row", "Trips row with 3 messages is reachable in dark mode")
        if trips_row is not None:
            self.tap_node(trips_row)
        edit = self.wait_until(
            lambda candidate: candidate
            if "Edit category" in candidate and "Save changes" in candidate
            else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("category-dark-edit-miss", include_full_logcat=True)
            self.check(False, "dark edit open", "Edit category opens in dark mode")
            self.relaunch_inbox()
        else:
            self.snapshot("category-dark-edit")
            self.dark_palette_checks("category-dark-edit", "edit", accent=False, soft=True)
            if self.tap_desc("Go back", edit):
                self.pass_check("dark edit back", "Go back returns to Categories")
                time.sleep(0.7)
                if self.tap_desc("Go back", self.dump_xml()):
                    self.pass_check("dark categories back", "Go back returns to Inbox")
                    time.sleep(0.7)
                else:
                    self.check(False, "dark categories back", "Go back returns to Inbox")
                    self.relaunch_inbox()
            else:
                self.check(False, "dark edit back", "Go back returns to Categories")
                self.relaunch_inbox()
        self.wait_inbox_ready(12)
        sheet = open_filter()
        self.snapshot("category-dark-filter")
        self.check(
            "Category" in sheet and "Close filter" in sheet,
            "category dark filter content",
            "Filter sheet shows its Category section in dark mode",
        )
        close_filter()
        self.shell("cmd uimode night no")
        time.sleep(1.0)

        self.shell("settings put system font_scale 2.0")
        time.sleep(1.0)
        self.relaunch_inbox()
        xml = open_manage()
        self.snapshot("category-font200-list")
        check_no_overflow(xml, "category list font200 no overflow")
        self.check(
            "Your categories" in xml and "Bills Updated" in xml,
            "category font200 list content",
            "Categories screen shows Your categories and Bills Updated at 200% font",
        )
        xml, trips_row = scroll_desc("Trips. 3 messages", max_swipes=12)
        self.check(trips_row is not None, "category font200 trips row", "Trips row with 3 messages is reachable at 200% font")
        if trips_row is not None:
            self.tap_node(trips_row)
        edit = self.wait_until(
            lambda candidate: candidate
            if "Edit category" in candidate and "Save changes" in candidate
            else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("category-font200-edit-miss", include_full_logcat=True)
            self.check(False, "category font200 edit open", "Edit category opens at 200% font")
            self.shell("settings put system font_scale 1.0")
            time.sleep(0.8)
            self.relaunch_inbox()
        else:
            self.snapshot("category-font200-edit")
            check_no_overflow(edit, "category edit font200 no overflow")
            self.check(
                "Name" in edit and "Note (optional)" in edit,
                "category font200 edit content",
                "Edit screen shows Name and Note fields at 200% font",
            )
            xml, save_node = self.scroll_button_fully_visible("Save changes", max_swipes=16)
            self.check(save_node is not None, "category font200 save visible", "Save changes button is fully visible at 200% font")
            save_bounds = parse_bounds(save_node) if save_node is not None else None
            _, screen_height = self.screen_size()
            width, _ = self.screen_size()
            self.check(
                save_bounds is not None
                and save_bounds[3] - save_bounds[1] >= 90
                and save_bounds[3] <= screen_height - 64
                and save_bounds[2] <= width + 1,
                "category font200 save target",
                f"Save changes bounds {save_bounds} inside the safe area",
            )
            self.snapshot("category-font200-edit-bottom")
            for _ in range(6):
                self.swipe("down")
            xml, delete_node = self.scroll_detail_to(label="Delete category", max_swipes=12)
            if delete_node is not None:
                self.tap_node(delete_node)
            dialog = self.wait_until(
                lambda candidate: candidate if "Delete Trips?" in candidate else None,
                10,
                overlay=False,
            )
            self.check(dialog is not None, "category font200 delete dialog", "Delete dialog opens at 200% font")
            self.snapshot("category-font200-delete-dialog")
            if dialog is not None:
                if tap_label("Cancel", dialog):
                    self.pass_check("category font200 delete cancel", "Cancel is tappable at 200% font")
                    time.sleep(0.7)
                else:
                    self.check(False, "category font200 delete cancel", "Cancel is tappable at 200% font")
                    self.relaunch_inbox()
            else:
                self.check(False, "category font200 delete cancel", "Cancel is tappable at 200% font")
                self.relaunch_inbox()
            for _ in range(6):
                self.swipe("down")
            current = self.dump_xml()
            if self.tap_desc("Go back", current):
                self.pass_check("category font200 edit back", "Go back leaves Edit at 200% font")
                time.sleep(0.7)
                if self.tap_desc("Go back", self.dump_xml()):
                    self.pass_check("category font200 categories back", "Go back leaves Categories at 200% font")
                    time.sleep(0.7)
                else:
                    self.check(False, "category font200 categories back", "Go back leaves Categories at 200% font")
                    self.relaunch_inbox()
            else:
                self.check(False, "category font200 edit back", "Go back leaves Edit at 200% font")
                self.relaunch_inbox()
            self.wait_inbox_ready(12)
            sheet = open_filter()
            self.snapshot("category-font200-filter")
            self.check(
                self.find_node(sheet, desc="Close filter") is not None,
                "category font200 filter close",
                "Filter sheet is usable at 200% font",
            )
            close_filter()
            self.shell("settings put system font_scale 1.0")
            time.sleep(1.0)
            self.relaunch_inbox()

        # 11. Archive again, then delete from Archived with the right 3-message count dialog.
        xml = open_manage()
        xml, trips_row = scroll_desc("Trips. 3 messages", max_swipes=10)
        self.check(trips_row is not None, "trips row before second archive", "Trips row with 3 messages is reachable before archiving again")
        if trips_row is not None:
            self.tap_node(trips_row)
        edit = self.wait_until(
            lambda candidate: candidate
            if "Edit category" in candidate and "Save changes" in candidate
            else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("category-restored-edit-miss", include_full_logcat=True)
            raise CheckFailure("Trips did not open in Edit category before archiving again")
        xml, archive_node = self.scroll_detail_to(label="Archive category", max_swipes=10)
        if archive_node is not None:
            self.tap_node(archive_node)
        listed = self.wait_until(
            lambda candidate: candidate
            if "Your categories" in candidate and "1 category · restore or delete" in candidate
            else None,
            12,
            overlay=False,
        )
        if listed is None:
            self.snapshot("category-archived-again-miss", include_full_logcat=True)
        self.check(listed is not None, "category archived again", "Trips archived again before deleting")
        tap_archived_row()
        archived_screen = self.wait_until(
            lambda candidate: candidate
            if "Delete Trips" in candidate and "Restore" in candidate and "3 messages" in candidate
            else None,
            12,
            overlay=False,
        )
        if archived_screen is None:
            self.snapshot("archived-three-miss", include_full_logcat=True)
            deadline = time.time() + 6
            while time.time() < deadline:
                candidate = self.dump_xml()
                if "Delete Trips" in candidate and "Restore" in candidate:
                    archived_screen = candidate
                    break
                time.sleep(0.7)
        archived_screen = archived_screen or self.dump_xml()
        self.snapshot("archived-three-light")
        self.check(
            "3 messages" in archived_screen,
            "archived card shows 3 messages",
            "Archived card shows Trips with 3 messages before delete",
        )
        self.check(
            "Delete Trips" in archived_screen and "Restore" in archived_screen,
            "archived delete actions",
            "Archived card shows Restore and Delete Trips",
        )
        if not self.tap_desc("Delete Trips", archived_screen):
            raise CheckFailure("Delete Trips action not found on Archived")
        dialog = self.wait_until(
            lambda candidate: candidate if "Delete Trips?" in candidate else None,
            10,
            overlay=False,
        )
        if dialog is None:
            self.snapshot("archived-delete-dialog-miss", include_full_logcat=True)
            dialog = self.dump_xml()
        self.check("Delete Trips?" in dialog, "archived delete dialog", "Delete Trips opens Delete Trips?")
        plural_detail = (
            "3 messages filed here will move to Unfiled. This can't be undone. Archive instead to keep them filed."
        )
        self.check(
            plural_detail in dialog,
            "archived delete dialog copy count",
            "dialog says 3 messages filed here move to Unfiled and cannot be undone",
        )
        self.snapshot("delete-dialog-three-light")
        if not (self.tap_desc("Delete", dialog) or self.tap_text("Delete", dialog)):
            raise CheckFailure("Delete confirmation button not found")
        empty = self.wait_until(
            lambda candidate: candidate
            if "No archived categories" in candidate and "Delete Trips?" not in candidate
            else None,
            12,
            overlay=False,
        )
        if empty is None:
            self.snapshot("archived-deleted-miss", include_full_logcat=True)
        self.check(empty is not None, "archived category deleted", "Archived becomes empty after Delete")
        self.check(
            db_scalar("SELECT COUNT(*) FROM categories WHERE tenant_id = '" + TENANT + "' AND name = 'Trips';\n") == "0",
            "deleted category removed",
            "Trips row is gone from the local store",
        )
        self.check(
            db_scalar("SELECT COUNT(*) FROM categories WHERE tenant_id = '" + TENANT + "' AND name = 'Bills Updated';\n") == "1",
            "other category kept after delete",
            "Bills Updated still exists after deleting Trips",
        )
        for label, archive_id in (
            ("original", filed_archive_id),
            ("archived match", archived_match_id),
            ("restored match", restored_match_id),
        ):
            state_after_delete = class_state(archive_id)
            self.check(
                state_after_delete[1] in ("NULL", "NO_ROW"),
                f"deleted category unfiles message ({label})",
                f"message category after delete: {state_after_delete!r}",
            )
        rule_after = db_scalar(
            "SELECT COALESCE(category_id,'NULL') FROM filter_rules WHERE tenant_id = '" + TENANT
            + "' AND series_id = '" + trips_rule_series + "' ORDER BY version DESC LIMIT 1;\n"
        )
        self.check(
            rule_after == "NULL",
            "deleted category clears rule target",
            f"rule category_id after delete: {rule_after!r}",
        )
        if empty is not None and self.tap_desc("Go back", empty):
            self.pass_check("archived back after delete", "Go back returns to Categories")
            time.sleep(0.7)
            listed = self.wait_until(
                lambda candidate: candidate
                if "Your categories" in candidate
                and "Bills Updated" in candidate
                and "No archived categories" in candidate
                else None,
                12,
                overlay=False,
            )
            if listed is None:
                self.snapshot("categories-final-miss", include_full_logcat=True)
                listed = self.dump_xml()
        else:
            self.snapshot("archived-back-miss", include_full_logcat=True)
            self.relaunch_inbox()
            listed = open_manage()
        self.check(
            "Bills Updated" in listed and "Trips" not in listed and "No archived categories" in listed,
            "deleted category absent from list",
            "Categories screen shows Bills Updated and No archived categories without Trips",
        )

        # 12. A system category opens the Inbox filtered, then persistence after relaunch.
        tap_system_row()
        self.pass_check("final system categories row", "System categories row taps")
        xml, deliveries = scroll_desc_prefix("Deliveries. ", max_swipes=14)
        self.check(deliveries is not None, "final system category row", "Deliveries row is shown under System categories")
        if deliveries is not None:
            self.tap_node(deliveries)
        filtered = self.wait_until(
            lambda candidate: candidate
            if "Search the inbox" in candidate and "Remove Deliveries filter" in candidate
            else None,
            10,
            overlay=False,
        )
        if filtered is None:
            self.snapshot("final-system-category-filter-miss", include_full_logcat=True)
        self.check(
            filtered is not None,
            "system category opens filtered Inbox after delete",
            "tapping Deliveries opened Inbox with a Remove Deliveries filter chip",
        )
        self.check(
            "Rule filed parcel update." in (filtered or "")
            and "Trip filed message." not in (filtered or ""),
            "system category filter narrows Inbox after delete",
            "filtered Inbox shows the Deliveries message and hides the unfiled Trip messages",
        )
        self.snapshot("system-category-inbox-final-light")
        if filtered is not None and self.tap_desc("Remove Deliveries filter", filtered):
            cleared = self.wait_until(
                lambda candidate: candidate if "Remove Deliveries filter" not in candidate else None,
                6,
                overlay=False,
            )
            self.check(cleared is not None, "final category filter cleared", "the category filter chip clears")
        else:
            self.check(False, "final category filter chip", "Remove Deliveries filter chip was tappable")

        self.relaunch_inbox()
        final = open_manage()
        self.check(
            "Bills Updated" in final and "Trips" not in final and "No archived categories" in final,
            "categories persisted after relaunch",
            "after relaunch Categories still shows Bills Updated, no Trips and no archived categories",
        )
        self.check(
            db_scalar(
                "SELECT name || '|' || COALESCE(description,'') || '|' || sort_order || '|' || "
                "COALESCE(archived_at,'NULL') FROM categories WHERE tenant_id = '" + TENANT + "' AND slug = 'bills';\n"
            )
            == "Bills Updated|Monthly bills|0|NULL",
            "active category persisted",
            "Bills Updated name, note, order and active state persisted after relaunch",
        )
        rule_final = db_scalar(
            "SELECT version || '|' || enabled || '|' || name || '|' || COALESCE(category_id,'NULL') "
            "FROM filter_rules WHERE tenant_id = '" + TENANT + "' AND series_id = '"
            + trips_rule_series + "' ORDER BY version DESC LIMIT 1;\n"
        )
        self.check(
            rule_final == "6|1|TripsArchiveRule|NULL",
            "renamed rule persisted unfiled after delete",
            f"latest rule revision after relaunch: {rule_final!r}",
        )
        self.snapshot("categories-final-relaunch-light")
        archive_ids = sorted(
            line.strip()
            for line in self.app_sql(
                "databases/relay-capture.db",
                "SELECT envelope_id FROM capture_archive ORDER BY envelope_id;\n",
            ).splitlines()
            if line.strip()
        )
        source_ids = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT archive_id FROM source_items ORDER BY archive_id;\n",
            ).splitlines()
            if line.strip()
        )
        self.check(
            len(archive_ids) == len(source_ids)
            and set(archive_ids) == set(source_ids)
            and len(archive_ids) >= 9,
            "message ledger complete",
            f"archive has {len(archive_ids)} rows matching {len(source_ids)} source rows",
        )
        ledger = {
            "archive_ids": archive_ids,
            "source_item_count": len(source_ids),
            "message_texts": [
                "Old message saved before the update.",
                "Dinner due 2027-01-02",
                "Rule filed parcel update.",
                "Trip filed message.",
                "Second trip message while Trips is archived.",
                "Third trip message after Trips is restored.",
            ],
            "rule_name": "TripsArchiveRule",
            "active_category": "Bills Updated",
        }
        (self.out / "message-ledger.json").write_text(json.dumps(ledger), encoding="utf-8")

    def find_text_ci(self, xml: str, labels: tuple[str, ...]) -> ET.Element | None:
        wanted = {label.lower() for label in labels}
        for node in self.nodes(xml):
            if parse_bounds(node) is None:
                continue
            for attr in ("text", "content-desc"):
                value = node.attrib.get(attr, "").strip()
                if value.lower() in wanted:
                    return node
        return None

    def wait_outside_relay(self, timeout: float = 10) -> tuple[str, str]:
        deadline = time.time() + timeout
        xml = self.dump_xml()
        package = self.resumed_package()
        while time.time() < deadline:
            xml = self.dump_xml()
            package = self.resumed_package()
            if package and package != PACKAGE:
                return package, xml
            if any(
                marker in xml
                for marker in (
                    "Allow Relay to run in the background",
                    "Battery optimization",
                    "App info",
                    "App details",
                )
            ) and "Run in background" not in xml:
                return package, xml
            time.sleep(0.5)
        return package, xml

    def wait_relay_settings(self, timeout: float = 15) -> str:
        xml = self.wait_until(
            lambda candidate: candidate
            if self.resumed_package() == PACKAGE
            and "Notification access" in candidate
            and "Run in background" in candidate
            else None,
            timeout,
            overlay=False,
        )
        if xml is None:
            self.snapshot(f"relay-settings-return-miss-{self.current_group}", include_full_logcat=True)
            raise CheckFailure("did not return to Relay Settings")
        return xml

    def launch_fresh_to_setup(self, name: str, epoch: int) -> str:
        """Fresh install stopped on the onboarding permissions step, battery exemption off."""
        self.current_group = name
        self.log(f"=== group {name} ===")
        self.set_timezone()
        self.set_clock(epoch)
        self.wake_screen()
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.adb_quiet("shell", f"pm clear {PACKAGE}")
        self.shell(f"pm grant {PACKAGE} android.permission.POST_NOTIFICATIONS")
        self.device("listener", "grant")
        self.set_battery_exempt(False)
        self.launch_direct() if self.bundled else self.launch_dev_url()
        state = self.wait_until(
            lambda candidate: candidate
            if "Set up Relay" in candidate or "Get started" in candidate
            else None,
            60,
        )
        if state is None:
            self.snapshot("onboarding-miss", include_full_logcat=True)
            raise CheckFailure("onboarding did not open")
        if "Get started" in state:
            if not self.tap_text("Get started", state):
                raise CheckFailure("Get started not tappable")
            state = self.wait_until(
                lambda candidate: candidate if "Set up Relay" in candidate else None,
                30,
                overlay=False,
            )
        if state is None:
            self.snapshot("setup-miss", include_full_logcat=True)
            raise CheckFailure("Set up Relay did not open")
        return state

    def group_settings_onboarding(self) -> None:
        """Onboarding: Run in background asks Android, refreshes to Allowed, no helper paragraph;
        declining it never blocks Continue, rule saves or capture."""
        state = self.launch_fresh_to_setup("settings-onboarding", local_pkt(2027, 1, 2, 14, 0))
        self.snapshot("onboarding-before-allow")
        self.require(
            "Set up Relay" in state and "Read notifications" in state and "Run in background" in state,
            "onboarding rows",
            "onboarding shows Read notifications and Run in background",
        )
        self.require(
            "Run in the background" not in state
            and "Keeps sorting while Relay is closed." not in state
            and "Android is blocking this. Allow Relay in battery settings, then try again." not in state,
            "onboarding old background copy removed",
            "background row uses Run in background with no helper paragraph",
        )
        self.require(
            "All apps except ones you turn off. Encrypted on this phone." in state,
            "onboarding notification disclosure",
            "Read notifications keeps its disclosure line",
        )
        allow_bg = self.find_node(state, desc="Allow: Run in background")
        self.require(
            allow_bg is not None,
            "onboarding background allow button",
            "Run in background offers Allow",
        )
        if allow_bg is not None:
            self.tap_node(allow_bg)
        package, dialog = self.wait_outside_relay(10)
        self.snapshot("battery-prompt-allow")
        self.require(
            package != PACKAGE or "Allow" in dialog,
            "onboarding battery prompt opens",
            f"tapping Allow opened Android's battery prompt (package={package})",
        )
        allow = self.find_text_ci(dialog, ("Allow", "ALLOW"))
        if allow is not None:
            self.tap_node(allow)
        else:
            self.shell("input keyevent 4")
        allowed = self.wait_until(
            lambda candidate: candidate
            if self.resumed_package() == PACKAGE
            and "Set up Relay" in candidate
            and ("Allowed" in candidate and "Run in background" in candidate)
            else None,
            15,
            overlay=False,
        )
        if allowed is None:
            allowed = self.dump_xml()
        self.snapshot("onboarding-allowed")
        self.require(
            allowed.count("Allowed") >= 2 and "Run in background" in allowed,
            "onboarding background refreshes to Allowed",
            "returning from Android's prompt shows Allowed for Run in background",
        )
        self.require(
            self.battery_exempt(),
            "onboarding battery exemption granted",
            "Android battery whitelist contains com.redsteadz.relay after Allow",
        )
        # Continue works and capture still works with the exemption granted.
        if not self.tap_text("Continue", allowed):
            raise CheckFailure("Continue not tappable after Allow")
        if not self.wait_until(lambda x: "Today" in x and "Inbox" in x, 45, overlay=False):
            raise CheckFailure("onboarding did not reach the tab shell after Allow")

        # Decline path on a fresh install: prompt opens, negative answer keeps the row Needed,
        # Continue stays available, capture and rule saving work with the exemption off.
        state = self.launch_fresh_to_setup("settings-onboarding", local_pkt(2027, 1, 2, 14, 5))
        allow_bg = self.find_node(state, desc="Allow: Run in background")
        self.require(allow_bg is not None, "onboarding decline allow button", "Run in background offers Allow")
        if allow_bg is not None:
            self.tap_node(allow_bg)
        package, dialog = self.wait_outside_relay(10)
        self.snapshot("battery-prompt-decline")
        negative = self.find_text_ci(dialog, ("Cancel", "Don't allow", "Don’t allow", "Deny", "Not now"))
        if negative is not None:
            self.tap_node(negative)
        else:
            self.shell("input keyevent 4")
        declined = self.wait_until(
            lambda candidate: candidate
            if self.resumed_package() == PACKAGE and "Set up Relay" in candidate else None,
            15,
            overlay=False,
        )
        if declined is None:
            declined = self.dump_xml()
        self.require(
            self.find_node(declined, desc="Allow: Run in background") is not None
            and not self.battery_exempt(),
            "onboarding decline keeps background off",
            "declining Android's prompt leaves Run in background at Allow with no exemption",
        )
        if not self.tap_text("Continue", declined):
            raise CheckFailure("Continue not tappable after declining background")
        if not self.wait_until(lambda x: "Today" in x and "Inbox" in x, 45, overlay=False):
            raise CheckFailure("onboarding did not reach tabs after declining background")
        self.device("seed-capture", FIXTURE_PACKAGE)
        time.sleep(0.5)
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        self.require(
            not self.battery_exempt(),
            "onboarding decline exemption stays off",
            "battery exemption is still off after onboarding",
        )
        created = self.expect_fixture_captured(
            2901,
            "Declined background message",
            "Capture works with background exemption off.",
            "message captured with battery exemption off",
        )
        self.require(bool(created), "onboarding decline capture", "capture is not blocked by declining")
        rule_name = self.create_rule_builder(FIXTURE_LABEL, "A parcel delivery message", "Deliveries")
        self.dismiss_keyboard()
        self.require(
            bool(rule_name),
            "onboarding decline rule save",
            f"rule {rule_name!r} saves with battery exemption off",
        )
        self.snapshot("onboarding-declined-done")

    def group_settings_capture(self) -> None:
        """New Settings capture rows: real access state, Run in background prompt and App info,
        Apps screen with search and per-app switches, Off tag in the rule picker, Paused consent,
        and no Sources tab or Rules gear."""
        self.start_group("settings-capture", local_pkt(2027, 1, 2, 14, 20))
        self.set_battery_exempt(False)
        screen = self.open_new_settings()
        self.snapshot("settings-capture-top")
        for label in ("Today", "Inbox", "Rules", "Settings"):
            self.require(
                self.find_node(screen, desc=label, bottom_only=True) is not None
                or self.find_node(screen, text=label, bottom_only=True) is not None,
                f"settings tab {label}",
                f"bottom bar shows {label}",
            )
        self.require(
            self.find_node(screen, desc="Sources", bottom_only=True) is None
            and "Sources" not in screen,
            "settings Sources tab gone",
            "Sources tab is absent from the four-tab bar",
        )
        self.require(
            "Notification access, On" in screen,
            "settings notification access On",
            "Notification access shows the real On state",
        )
        self.require(
            "Run in background" in screen
            and "Apps" in screen
            and "Notification access" in screen,
            "settings capture rows",
            "Settings shows Notification access, Run in background and Apps",
        )
        self.require(
            not any(
                node.attrib.get("text", "") == "Texts"
                or node.attrib.get("content-desc", "").startswith("Texts,")
                for node in self.nodes(screen)
            ),
            "settings Texts hidden when unused",
            "Texts row is hidden before SMS capture is used",
        )
        apps_node = None
        for node in self.nodes(screen):
            if node.attrib.get("content-desc", "").startswith("Apps, "):
                apps_node = node
                break
        self.require(apps_node is not None, "settings Apps row", "Apps row reports app count")
        apps_desc = apps_node.attrib.get("content-desc", "") if apps_node is not None else ""
        match = re.match(r"Apps, (\d+) on(?:, (\d+) off)?$", apps_desc)
        self.require(match is not None, "settings Apps count all on", f"Apps row reads {apps_desc!r}")
        total_apps = int(match.group(1)) if match else 0
        self.require(
            "off" not in apps_desc,
            "settings Apps count no off",
            "fresh Settings shows every launchable app on",
        )
        rb = self.find_switch(screen, "Run in background")
        self.require(
            rb is not None and "off" in (rb.attrib.get("content-desc", "") + rb.attrib.get("text", "")),
            "settings background switch off",
            "Run in background switch reads off from Android's real state",
        )
        if rb is not None:
            self.tap_node(rb)
        package, prompt = self.wait_outside_relay(10)
        self.snapshot("settings-battery-prompt")
        self.require(
            package != PACKAGE or "Allow" in prompt,
            "settings battery prompt opens",
            f"turn Run in background on opened Android's prompt (package={package})",
        )
        allow = self.find_text_ci(prompt, ("Allow", "ALLOW"))
        if allow is not None:
            self.tap_node(allow)
        else:
            self.shell("input keyevent 4")
        screen = self.wait_relay_settings(15)
        self.require(
            "Run in background, on" in screen and self.battery_exempt(),
            "settings background switch on after prompt",
            "switch refreshes to on and Android whitelist has Relay",
        )
        self.snapshot("settings-background-on")
        rb = self.find_switch(screen, "Run in background")
        if rb is not None:
            self.tap_node(rb)
        package, info = self.wait_outside_relay(10)
        self.snapshot("settings-app-info")
        self.require(
            package == "com.android.settings"
            and ("App info" in info or "App details" in info or "Relay" in info),
            "settings background off opens App info",
            f"turning Run in background off opens Relay App info (package={package})",
        )
        self.shell("input keyevent 4")
        screen = self.wait_relay_settings(15)
        self.require(
            "Run in background, on" in screen,
            "settings background state after App info",
            "App info back returns to Settings with exemption still on",
        )
        self.set_battery_exempt(False)
        if self.tap_tab("Inbox"):
            self.tap_tab("Settings")
        screen = self.wait_until(
            lambda candidate: candidate
            if "Run in background, off" in candidate and "Notification access" in candidate
            else None,
            12,
            overlay=False,
        )
        if screen is None:
            screen = self.dump_xml()
        self.require(
            "Run in background, off" in screen,
            "settings background refreshes off",
            "Settings re-reads Android's real state after returning to it",
        )
        # Apps screen: count, search, per-app switch saves immediately, Settings count updates.
        screen = self.open_apps_screen()
        self.snapshot("apps-screen")
        self.require(
            "Search apps" in screen
            and "Apps" in screen
            and "Back" in screen
            and (f"{total_apps} on" in screen or " on" in screen),
            "apps screen content",
            "Apps screen shows search, back and count",
        )
        screen = self.search_apps_screen("fixture")
        fixture_switch = self.find_switch(screen, f"{FIXTURE_LABEL} notifications")
        if fixture_switch is None:
            fixture_switch = self.find_switch(screen, FIXTURE_LABEL)
        self.require(
            fixture_switch is not None,
            "apps screen search fixture",
            "searching Apps finds Relay Notification Fixture switch",
        )
        if fixture_switch is not None:
            self.tap_node(fixture_switch)
        self.require(
            self.wait_disabled_prefs(FIXTURE_PACKAGE, True),
            "apps screen toggle off saves",
            "turning fixture off saves disabled_packages without a Save button",
        )
        time.sleep(0.8)
        self.snapshot("apps-screen-fixture-off")
        screen = self.dump_xml()
        self.require(
            "1 off" in screen,
            "apps screen off count",
            "Apps screen count updates to show 1 off",
        )
        self.dismiss_keyboard()
        if not self.tap_desc("Back"):
            self.shell("input keyevent 4")
        screen = self.wait_relay_settings(12)
        apps_node = None
        for node in self.nodes(screen):
            if node.attrib.get("content-desc", "").startswith("Apps, "):
                apps_node = node
                break
        self.require(
            apps_node is not None and "1 off" in apps_node.attrib.get("content-desc", ""),
            "settings Apps row shows one off",
            f"Settings Apps row reads {apps_node.attrib.get('content-desc') if apps_node is not None else None!r}",
        )
        # Rule picker marks turned-off apps with Off.
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found")
        rules_screen = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate and "Rules" in candidate else None,
            12,
            overlay=False,
        )
        self.require(
            rules_screen is not None,
            "rules screen opens",
            "Rules screen opens after Settings changes",
        )
        gear_nodes = [
            node
            for node in self.nodes(rules_screen or "")
            if node.attrib.get("content-desc") == "Settings"
            and parse_bounds(node) is not None
            and parse_bounds(node)[1] < 1900
        ]
        self.require(
            not gear_nodes,
            "rules header gear gone",
            "Rules header no longer has a Settings gear",
        )
        if rules_screen is not None and (
            not self.tap_desc("New rule", rules_screen) and not self.tap_text("New rule", rules_screen)
        ):
            raise CheckFailure("New rule button not found")
        editor = self.wait_until(
            lambda candidate: candidate
            if "WHEN" in candidate and "THEN" in candidate and "What should match" in candidate
            else None,
            15,
            overlay=False,
        )
        if editor is None:
            self.snapshot("settings-rule-editor-miss", include_full_logcat=True)
            raise CheckFailure("New rule builder did not open")
        if not self.tap_desc_prefix_ic("Apps,", editor) and not self.tap_text("Choose apps", editor):
            raise CheckFailure("Apps row not found in rule editor")
        sheet = self.wait_until(
            lambda candidate: candidate if "Search apps" in candidate and "Done" in candidate else None,
            10,
            overlay=False,
        )
        if sheet is None:
            sheet = self.dump_xml()
        if f"{FIXTURE_LABEL}, off" not in sheet:
            sheet = self.search_apps_screen("fixture")
            sheet = self.wait_until(
                lambda candidate: candidate if "Search apps" in candidate and "Done" in candidate else None,
                8,
                overlay=False,
            ) or self.dump_xml()
        self.snapshot("rule-picker-off-tag")
        self.require(
            f"{FIXTURE_LABEL}, off" in sheet,
            "rule picker Off tag",
            "turned-off fixture is marked off in the rule app picker",
        )
        if "Done" in sheet:
            self.tap_desc("Done", sheet)
        else:
            self.shell("input keyevent 4")
        time.sleep(0.7)
        self.ensure_tabbar()
        # Turn the fixture back on through Settings > Apps.
        if self.tap_tab("Settings"):
            pass
        self.toggle_app_via_apps_screen(FIXTURE_PACKAGE, FIXTURE_LABEL, "fixture", True)
        self.require(
            FIXTURE_PACKAGE not in self.disabled_packages_from_prefs(),
            "apps screen toggle on saves",
            "turning fixture back on clears disabled_packages",
        )
        # Paused state opens the consent to resume.
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.device("seed-capture", "--paused", FIXTURE_PACKAGE)
        time.sleep(0.5)
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        screen = self.open_new_settings()
        paused = self.wait_until(
            lambda candidate: candidate if "Notification access, Paused" in candidate else None,
            12,
            overlay=False,
        )
        if paused is None:
            paused = self.dump_xml()
        self.snapshot("settings-paused")
        self.require(
            "Notification access, Paused" in paused,
            "settings notification access Paused",
            "Settings shows Paused when capture is paused with access granted",
        )
        paused_row = self.find_node(paused, desc="Notification access, Paused")
        if paused_row is not None:
            self.tap_node(paused_row)
        consent = self.wait_until(
            lambda candidate: candidate
            if "Authorize Android notifications" in candidate and "Resume capture" in candidate
            else None,
            10,
            overlay=False,
        )
        self.require(
            consent is not None,
            "settings paused opens consent",
            "tapping Paused opens the existing resume consent",
        )
        if consent is not None:
            checkbox = self.find_node(consent, contains="I understand what Android notifications")
            if checkbox is not None:
                self.tap_node(checkbox)
            time.sleep(0.7)
            dialog = self.dump_xml()
            if not self.tap_text("Resume capture", dialog):
                raise CheckFailure("Resume capture not found")
            resumed = self.wait_until(
                lambda candidate: candidate
                if "Notification access, On" in candidate and "Resume capture" not in candidate
                else None,
                12,
                overlay=False,
            )
            if resumed is None:
                resumed = self.dump_xml()
            self.snapshot("settings-resumed")
            self.require(
                "Notification access, On" in resumed
                and 'name="paused" value="false"' in self.prefs_xml(),
                "settings paused resume updates to On",
                "confirming consent resumes capture and the tag reads On",
            )

    def group_timing_seed(self) -> None:
        """Fresh install with a deterministic SORTWAKE rule registered for screen-off timing."""
        self.clear_shade()
        self.launch_fresh_no_seed("timing-seed", local_pkt(2027, 1, 2, 15, 0))
        rule_id = self.seed_coldwake_rule("SORTWAKE", "Screen-off timing rule")
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        time.sleep(2.5)
        waiting = self.wait_expo_waiting(1, timeout=12)
        self.require(
            waiting == 1,
            "timing rule registered",
            f"EXPO_BACKGROUND_WORKER waiting={waiting} for SORTWAKE rule {rule_id!r}",
        )
        self.snapshot("timing-seed-ready")

    def group_settings_dark(self) -> None:
        """Dark palette on Inbox, the message screen, Settings and the tab bar."""
        self.shell("cmd uimode night yes")
        time.sleep(0.8)
        try:
            self.start_group("settings-dark", local_pkt(2027, 1, 1, 9, 0))
            body = "Dark theme message body for Inbox and Message."
            self.post(
                ident=1400,
                conversation="Night Owl",
                sender="Night Owl",
                title="Dark check",
                text=body,
            )
            self.relaunch_inbox()
            inbox = self.wait_until(
                lambda candidate: candidate if "Night Owl" in candidate and body in candidate else None,
                12,
                overlay=False,
            )
            self.require(inbox is not None, "dark inbox row", "Inbox shows the saved row in dark mode")
            for tab in ("Today", "Inbox", "Rules", "Settings"):
                self.require(tab in inbox, f"dark tab label {tab}", f"tab bar shows {tab}")
            self.require(
                self.find_node(inbox, desc="Sources", bottom_only=True) is None,
                "dark tab bar no Sources",
                "the four-tab bar no longer shows Sources",
            )
            self.snapshot("dark-inbox")
            self.dark_palette_checks("dark-inbox", "inbox", tab_bar=True)

            detail = self.open_message_detail(body)
            self.require(
                "Night Owl" in detail
                and body in detail
                and "Why Relay did this" in detail
                and "Remove from inbox" in detail,
                "dark message content",
                "message screen shows heading, body, Why card and Remove in dark mode",
            )
            self.snapshot("dark-message")
            self.dark_palette_checks("dark-message", "message", accent=False)
            xml, remove_node = self.scroll_detail_to(label="Remove from inbox", max_swipes=30)
            self.require(remove_node is not None, "dark message remove", "Remove from inbox visible in dark mode")
            self.snapshot("dark-message-bottom")
            self.dark_palette_checks("dark-message-bottom", "message bottom", accent=False)
            self.back_to_inbox()

            settings = self.open_settings()
            new_settings = "Notification access" in settings and "Run in background" in settings
            if new_settings:
                self.require(
                    "Settings" in settings
                    and "Notification access" in settings
                    and "Run in background" in settings
                    and "Apps" in settings,
                    "dark settings content",
                    "Settings shows Notification access, Run in background, Apps and the rest",
                )
                self.snapshot("dark-settings-top")
                self.dark_palette_checks("dark-settings-top", "settings", tab_bar=True)
                settings, _ = self.scroll_detail_to(label="Appearance", max_swipes=11)
                self.require(
                    "Appearance" in settings
                    and "Model on this phone" in settings
                    and "Storage" in settings,
                    "dark settings lower cards",
                    "Settings keeps Appearance, Model on this phone and Storage & data",
                )
            else:
                self.require(
                    "Settings" in settings
                    and "Appearance" in settings
                    and "Model on this phone" in settings
                    and "Storage" in settings,
                    "dark settings content",
                    "Settings shows Appearance, Model on this phone and Storage & data",
                )
                self.snapshot("dark-settings-top")
                self.dark_palette_checks("dark-settings-top", "settings", tab_bar=True)
            for label in ("System theme", "Light theme", "Dark theme"):
                if f'content-desc="{label}"' not in settings:
                    settings, _ = self.scroll_detail_to(label=label, max_swipes=13)
                self.require(
                    f'content-desc="{label}"' in settings,
                    f"dark settings option {label}",
                    f"Appearance shows the {label} option",
                )
            self.require(
                "Sign in" not in settings
                and "Sign out" not in settings
                and "Account" not in settings,
                "dark settings no sign in",
                "Settings asks for no sign-in in the local-only build",
            )
            if new_settings:
                self.snapshot("dark-settings-appearance")
                self.dark_palette_checks("dark-settings-appearance", "settings appearance", tab_bar=False)
            xml, delete_node = self.scroll_detail_to(
                label="Delete all data on this phone", max_swipes=15
            )
            self.require(
                delete_node is not None,
                "dark settings delete row",
                "Settings shows Delete all data on this phone in dark mode",
            )
            self.snapshot("dark-settings-bottom")
            self.dark_palette_checks("dark-settings-bottom", "settings bottom")
        finally:
            self.shell("cmd uimode night no")
            time.sleep(0.6)

    def group_delete_all(self) -> None:
        """Delete all data clears every profile and keeps saving off until an app is chosen."""
        self.shell("cmd uimode night no")
        time.sleep(0.6)
        self.start_group("delete-all", local_pkt(2027, 1, 1, 11, 0))
        body_one = "Delete all test message from profile one."
        self.post(
            ident=1300,
            conversation="Delete Tester",
            sender="Delete Tester",
            title="Before delete",
            text=body_one,
        )
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        time.sleep(0.5)
        second_epoch = local_pkt(2027, 1, 1, 10, 59)
        second_iso = datetime.fromtimestamp(second_epoch, timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%S.000Z"
        )
        self.seed_second_profile(second_epoch * 1000, second_iso)
        self.relaunch_inbox()
        inbox = self.wait_until(
            lambda candidate: candidate
            if "Delete Tester" in candidate and "Second Profile" in candidate
            else None,
            15,
            overlay=False,
        )
        if inbox is None:
            self.snapshot("delete-two-profiles-miss", include_full_logcat=True)
            raise CheckFailure("Inbox did not show both profile messages after seeding")
        self.require(
            body_one in inbox and "Second Profile" in inbox,
            "delete two profiles visible",
            "Inbox shows the captured message and the second profile's row before deleting",
        )
        native_groups = self.app_sql(
            "databases/relay-capture.db",
            "SELECT tenant_id || '=' || COUNT(*) FROM capture_archive GROUP BY tenant_id ORDER BY tenant_id;\n",
        ).splitlines()
        local_groups = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT tenant_id || '=' || COUNT(*) FROM source_items GROUP BY tenant_id ORDER BY tenant_id;\n",
        ).splitlines()
        self.require(
            any(line.startswith(f"{TENANT}=") for line in native_groups)
            and any(line.startswith(f"{SECOND_PROFILE}=") for line in native_groups)
            and any(line.startswith(f"{SECOND_PROFILE}=") for line in local_groups),
            "delete two profiles stored",
            f"archive profiles {native_groups}; local store profiles {local_groups}",
        )
        self.snapshot("delete-settings-light-inbox")
        self.light_palette_checks("delete-settings-light-inbox", "inbox")

        settings = self.open_settings()
        self.require(
            "Sign in" not in settings and "Sign out" not in settings and "Account" not in settings,
            "delete settings no sign in",
            "Settings asks for no sign-in in the local-only build",
        )
        self.snapshot("delete-settings-top")
        self.light_palette_checks("delete-settings-top", "settings")
        xml, delete_node = self.scroll_detail_to(
            label="Delete all data on this phone", max_swipes=15
        )
        self.require(
            delete_node is not None,
            "delete row visible",
            "Settings shows Delete all data on this phone",
        )
        self.tap_node(delete_node)
        dialog = self.wait_until(
            lambda candidate: candidate
            if "It cannot be undone" in candidate and "Delete everything" in candidate
            else None,
            10,
            overlay=False,
        )
        if dialog is None:
            self.snapshot("delete-dialog-miss", include_full_logcat=True)
            raise CheckFailure("Delete all data dialog did not open")
        for phrase, name in (
            ("across every profile", "dialog names every profile"),
            ("Your app choices stay", "dialog says app choices stay"),
            ("new notifications keep being saved unless saving is paused", "dialog says saving continues unless paused"),
            ("SMS capture stops until you choose contacts again", "dialog says SMS capture stops until contacts are chosen"),
            ("It cannot be undone.", "dialog warns it cannot be undone"),
            ("Type DELETE to confirm", "dialog asks to type DELETE"),
            ("Cancel", "dialog has Cancel"),
            ("Delete everything", "dialog has Delete everything"),
        ):
            self.require(phrase in dialog, f"delete {name}", phrase)
        self.snapshot("delete-dialog")
        edit = None
        for node in self.nodes(dialog):
            if node.attrib.get("class", "").endswith("EditText"):
                edit = node
                break
        if edit is None:
            edit = self.find_node(dialog, contains="Type DELETE to confirm")
        self.require(edit is not None, "delete phrase input", "DELETE confirmation field is present")
        if edit is not None:
            self.tap_node(edit)
            time.sleep(0.5)
            self.shell("input text DELETE")
            time.sleep(0.7)
            self.dismiss_keyboard()
            dialog = self.dump_xml()
            if "Delete all data on this phone?" not in dialog:
                self.snapshot("delete-dialog-closed-after-typing", include_full_logcat=True)
                raise CheckFailure("Delete dialog closed while typing DELETE")
            if not self.tap_text("Delete everything", dialog):
                self.snapshot("delete-button-miss", include_full_logcat=True)
                raise CheckFailure("Delete everything button not found after typing DELETE")
        success = self.wait_text_with_scroll(
            "Deleted everything Relay saved on this phone. Your app choices were kept.",
            timeout=15,
        )
        self.require(
            "Deleted everything Relay saved on this phone" in success
            and "Your app choices were kept." in success,
            "delete success copy",
            "success message says everything was deleted and app choices were kept",
        )
        self.snapshot("delete-success")
        prefs = self.sanitized_prefs()
        self.require(
            "allowed_packages" not in prefs and FIXTURE_PACKAGE not in prefs,
            "delete capture prefs cleared",
            f"capture preferences after delete: {prefs[:200]!r}",
        )
        native_counts = self.table_counts("databases/relay-capture.db", NATIVE_CAPTURE_TABLES)
        local_counts = self.table_counts("files/SQLite/relay-local.db", LOCAL_STORE_TABLES)
        self.require(
            all(count == 0 for count in native_counts.values())
            and len(native_counts) == len(NATIVE_CAPTURE_TABLES),
            "delete native tables empty",
            f"native capture table rows after delete: {native_counts}",
        )
        self.require(
            all(count == 0 for count in local_counts.values())
            and len(local_counts) == len(LOCAL_STORE_TABLES),
            "delete local tables empty",
            f"local store table rows after delete: {local_counts}",
        )
        self.relaunch_inbox()
        empty = self.wait_until(
            lambda candidate: candidate if "No messages yet" in candidate else None,
            12,
            overlay=False,
        )
        if empty is None:
            self.snapshot("delete-after-relaunch-miss", include_full_logcat=True)
            raise CheckFailure("Inbox did not show No messages yet after delete and relaunch")
        self.require(
            body_one not in empty
            and "Delete Tester" not in empty
            and "Second Profile" not in empty
            and "Second profile saved message" not in empty,
            "delete inbox empty after relaunch",
            "no profile messages remain in the Inbox after relaunch",
        )
        self.snapshot("delete-after-relaunch")
        before = {row["id"] for row in self.db_rows()}
        after_body = "This message must not be saved while capture is off."
        self.device("notify", "--id", "1310", "--title", "After delete", "--text", after_body)
        time.sleep(5.0)
        created = self.new_ids_for_app(before, FIXTURE_PACKAGE)
        self.device("clear-notifications", timeout=30)
        self.require(
            len(created) == 0,
            "delete saving stays off",
            f"notification after delete created {len(created)} archive rows while capture stays off",
        )
        time.sleep(3)

        if not self.tap_tab("Sources"):
            raise CheckFailure("Sources tab not found")
        sources = self.wait_until(
            lambda candidate: candidate if "Android notifications" in candidate else None,
            10,
            overlay=False,
        )
        self.require(sources is not None, "delete sources screen", "Sources shows Android notifications")
        source_row = None
        for node in self.nodes(sources):
            if node.attrib.get("content-desc", "").startswith("Android notifications."):
                source_row = node
                break
        if source_row is None:
            self.snapshot("delete-source-row-miss", include_full_logcat=True)
            raise CheckFailure("Android notifications source row not found")
        self.tap_node(source_row)
        source = self.wait_until(
            lambda candidate: candidate if "Manage apps" in candidate else None,
            10,
            overlay=False,
        )
        self.require(source is not None, "delete source config", "Android notifications screen opens")
        if not self.tap_text("Manage apps", source):
            self.snapshot("delete-manage-apps-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps button not found")
        selector = self.wait_until(
            lambda candidate: candidate if "Search apps" in candidate and "Save apps" in candidate else None,
            12,
            overlay=False,
        )
        if selector is None:
            self.snapshot("delete-selector-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps screen did not open")
        self.require("0 SELECTED" in selector, "delete selector empty", "Manage apps starts with 0 selected after delete")
        search_field = None
        for node in self.nodes(selector):
            if node.attrib.get("class", "").endswith("EditText"):
                search_field = node
                break
        if search_field is None:
            search_field = self.find_node(selector, desc="Search apps")
        if search_field is None:
            search_field = self.find_node(selector, contains="Search apps")
        if search_field is None:
            self.snapshot("delete-search-field-miss", include_full_logcat=True)
            raise CheckFailure("Search apps field not found in Manage apps")
        self.tap_node(search_field)
        time.sleep(0.4)
        self.shell("input text fixture")
        time.sleep(1.2)
        selector = self.dump_xml()
        row = None
        for node in self.nodes(selector):
            desc = node.attrib.get("content-desc", "")
            if FIXTURE_PACKAGE in desc or "Relay Notification Fixture" in desc:
                row = node
                if node.attrib.get("class", "").endswith("Button"):
                    break
        if row is None:
            self.snapshot("delete-fixture-row-miss", include_full_logcat=True)
            raise CheckFailure(f"fixture app row not found after search: {selector[:400]!r}")
        self.tap_node(row)
        time.sleep(0.8)
        self.dismiss_keyboard()
        selector = self.dump_xml()
        if "Save apps" not in selector:
            self.snapshot("delete-selector-after-select-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps screen closed while dismissing the keyboard")
        if not self.tap_text("Save apps", selector):
            self.snapshot("delete-save-apps-miss", include_full_logcat=True)
            raise CheckFailure("Save apps button not found")
        saved = self.wait_until(
            lambda candidate: candidate
            if "Android notifications" in candidate
            and "Save apps" not in candidate
            and "Search apps" not in candidate
            else None,
            12,
            overlay=False,
        )
        if saved is None:
            self.snapshot("delete-save-apps-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps did not return to Android notifications after saving")
        time.sleep(1.0)
        saved = self.dump_xml()
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs
            and 'name="paused" value="true"' in prefs
            and "1 app" in saved,
            "delete rechoose app saved",
            "chosen fixture app is stored; capture remains paused until the consent switch is turned on",
        )
        before_paused = {row["id"] for row in self.db_rows()}
        paused_body = "Paused capture must not save after choosing an app."
        self.device("notify", "--id", "1312", "--title", "Still paused", "--text", paused_body)
        time.sleep(3.5)
        paused_created = self.new_ids_for_app(before_paused, FIXTURE_PACKAGE)
        self.device("clear-notifications", timeout=30)
        self.require(
            len(paused_created) == 0,
            "delete still off while paused",
            f"chosen app with capture paused created {len(paused_created)} archive rows",
        )
        switch = None
        for node in self.nodes(saved):
            label = node.attrib.get("text", "") + " " + node.attrib.get("content-desc", "")
            if node.attrib.get("class", "").endswith("Switch") and "Paused" in label:
                switch = node
                break
        self.require(switch is not None, "delete capture switch", "Paused capture switch is shown")
        if switch is not None:
            self.tap_node(switch)
        consent = self.wait_until(
            lambda candidate: candidate
            if "Authorize Android notifications" in candidate and "Resume capture" in candidate
            else None,
            10,
            overlay=False,
        )
        if consent is None:
            self.snapshot("delete-consent-miss", include_full_logcat=True)
            raise CheckFailure("capture resume consent dialog did not open")
        consent_label = (
            "I understand what Android notifications reads, uploads, retains, and excludes."
        )
        self.require(
            consent_label in consent,
            "delete consent copy",
            "consent dialog names what Android notifications reads, uploads, retains and excludes",
        )
        checkbox = None
        for node in self.nodes(consent):
            desc = node.attrib.get("content-desc", "")
            if "I understand what Android notifications" in desc:
                checkbox = node
                if node.attrib.get("class", "").endswith(("Button", "CheckBox")):
                    break
        if checkbox is None:
            checkbox = self.find_node(consent, contains=consent_label)
        self.require(checkbox is not None, "delete consent checkbox", "consent checkbox is shown")
        if checkbox is not None:
            self.tap_node(checkbox)
        time.sleep(0.8)
        resume_screen = self.dump_xml()
        if not self.tap_text("Resume capture", resume_screen):
            self.snapshot("delete-resume-button-miss", include_full_logcat=True)
            raise CheckFailure("Resume capture button not found after checking consent")
        resumed_screen = self.wait_text_with_scroll("Notification capture resumed.", timeout=12)
        self.require(
            "Notification capture resumed." in resumed_screen or 'content-desc="Status: Active"' in resumed_screen,
            "delete capture resumed consent",
            "confirming consent resumes notification capture",
        )
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs and 'name="paused" value="false"' in prefs,
            "delete capture prefs resumed",
            "capture preferences show the fixture app and capture no longer paused",
        )
        self.relaunch_inbox()
        after_choose_body = "Capture works again after choosing the fixture app."
        self.post(
            ident=1311,
            conversation="After Choose",
            sender="After Choose",
            title="Capture works again",
            text=after_choose_body,
        )
        self.relaunch_inbox()
        resumed = self.wait_until(
            lambda candidate: candidate if "After Choose" in candidate and after_choose_body in candidate else None,
            12,
            overlay=False,
        )
        self.require(
            resumed is not None,
            "delete capture resumed",
            "after choosing an app and confirming consent, a new notification is saved and appears in the Inbox",
        )
        self.require(
            body_one not in resumed and "Second Profile" not in resumed,
            "delete old messages still gone",
            "old messages from both profiles remain absent after capture resumes",
        )
        self.snapshot("delete-capture-resumed")

    def group_message_screen(self) -> None:
        """Message screen sweep in one fresh local-only session.

        One pm clear avoids listener re-grant races between groups. Each check uses a synthetic
        message body as its unique row key; the notification subject is not the row heading when a
        sender is present, so matching on the subject alone would be wrong.
        """
        self.start_group("message-screen", local_pkt(2026, 12, 31, 10, 0))
        fixture_apk = Path.home() / ".bloks/relay-emulator/apks/notification-fixture.apk"
        warmup_body = "Synthetic warm-up notification."
        # First simple capture confirms the re-granted listener is delivering before the test rows.
        self.post(
            ident=1200,
            title="Warm-up",
            text=warmup_body,
        )
        short_body = "Are we still on for 7? I booked the window table."
        long_token = "A" * 500
        long_body = (
            "First paragraph starts the long screen message.\n\n"
            + ("Second paragraph with emoji 😀 and words. " * 180)
            + "\n\n"
            + long_token
            + " trailing end ✅"
        )
        remove_body = "Remove this synthetic message from Relay only."
        missing_body = "This notification came from an app that is now gone."

        self.post(
            ident=1201,
            conversation="Ada Lovelace",
            sender="Ada Lovelace",
            title="Dinner tonight",
            text=short_body,
        )
        long_created = self.post(
            ident=1202,
            conversation="Ada Lovelace",
            sender="Ada Lovelace",
            title="Long update",
            text=long_body,
        )
        remove_created = self.post(
            ident=1203,
            conversation="Grace Hopper",
            sender="Grace Hopper",
            title="Remove check",
            text=remove_body,
        )
        archived = next(row for row in self.db_rows() if row["id"] == long_created[-1]["id"])
        self.require(
            int(archived["byte_count"]) > len(long_body.encode("utf-8")),
            "message long stored whole",
            f"archive byte_count {archived['byte_count']} exceeds body bytes {len(long_body.encode('utf-8'))}",
        )
        self.relaunch_inbox()

        # 1. Basic message screen, installed app Open app, back navigation.
        detail = self.open_message_detail(short_body)
        for needle, name in (
            ("Ada Lovelace", "heading"),
            (short_body, "body"),
            ("Why Relay did this", "why card"),
            ("Remove from inbox", "remove action"),
            (
                "Removing takes this out of your Relay inbox only. The notification on your device is not touched, and nothing is deleted from the source.",
                "remove note",
            ),
        ):
            self.require(needle in detail, f"message screen {name}", f"message screen shows {name}")
        self.require("Mark done" not in detail, "message screen no mark done", "Mark done is not shown")
        self.require("Open app" in detail, "message open shown", "Open app is shown for installed fixture")
        self.require(
            "See what was disclosed" not in detail,
            "message no disclosure absent",
            "See what was disclosed is not shown without semantic filing",
        )
        self.snapshot("open-top")

        xml, open_node = self.scroll_detail_to(label="Open app", max_swipes=30)
        self.require(open_node is not None, "message open button", "Open app is visible and tappable")
        self.tap_node(open_node)
        resumed = self.foreground_contains(FIXTURE_PACKAGE, "Relay notification fixture", timeout=10)
        self.require(
            resumed is not None,
            "message open launches app",
            "Open app opens the fixture foreground activity with its launch screen",
        )
        self.snapshot("open-launched")
        self.shell("input keyevent 4")
        time.sleep(1.2)
        returned = self.wait_until(
            lambda x: x if short_body in x and "Remove from inbox" in x else None,
            10,
            overlay=False,
        )
        self.require(returned is not None, "message open returns", "Back returns to the message screen")
        self.snapshot("open-returned")
        self.back_to_inbox()

        # 2. Very long message: full saved text, no clamp, scroll to the end.
        detail = self.open_message_detail("First paragraph starts the long screen message.")
        self.snapshot("long-top")
        node = self.message_text_node(detail, "First paragraph starts the long screen message.")
        self.require(node is not None, "message long node", "full body node is present")
        body_text = node.attrib.get("text", "") if node is not None else ""
        self.require(
            body_text.startswith("First paragraph starts the long screen message.")
            and body_text.endswith("trailing end ✅"),
            "message long full text",
            f"body node has {len(body_text)} chars and ends with trailing end ✅",
        )
        self.require("Show more" not in detail, "message long no clamp", "no Show more control")
        bottom, remove_node = self.scroll_detail_to(label="Remove from inbox", max_swipes=100)
        self.require(remove_node is not None, "message long reaches end", "scrolling reaches Remove from inbox")
        body_bounds = None
        for candidate in self.nodes(bottom):
            if candidate.attrib.get("text", "").startswith("First paragraph starts the long screen message."):
                body_bounds = parse_bounds(candidate)
                break
        _, height = self.screen_size()
        self.require(
            body_bounds is not None and body_bounds[3] <= height and body_bounds[3] > 0,
            "message long end visible",
            f"full body bottom is on screen at {body_bounds[3] if body_bounds else '?'}px of {height}px",
        )
        self.require("trailing end ✅" in bottom, "message long end marker", "end marker present after scrolling")
        self.snapshot("long-bottom")
        self.back_to_inbox()

        # 3. Large font (200%): content readable, controls stay on-screen and tappable.
        self.shell("settings put system font_scale 2.0")
        time.sleep(1.0)
        self.relaunch_inbox()
        try:
            detail = self.open_message_detail(warmup_body)
            self.snapshot("font200-top")
            width, _ = self.screen_size()
            clipped = []
            for candidate in self.nodes(detail):
                bounds = parse_bounds(candidate)
                if bounds is None:
                    continue
                label = candidate.attrib.get("text", "") or candidate.attrib.get("content-desc", "")
                if label and (bounds[0] < 0 or bounds[2] > width + 1):
                    clipped.append(f"{label[:40]!r} {bounds}")
            self.require(
                not clipped,
                "message font200 no overflow",
                f"no labelled node exceeds the {width}px width" if not clipped else f"overflow: {clipped[:3]}",
            )
            self.require(
                warmup_body in detail and "Remove from inbox" in detail and "Why Relay did this" in detail,
                "message font200 content",
                "body, Why card and Remove action present at 200% font",
            )
            xml, open_node = self.scroll_detail_to(label="Open app", max_swipes=40)
            self.require(open_node is not None, "message font200 open visible", "Open app visible at 200%")
            open_bounds = parse_bounds(open_node) if open_node is not None else None
            self.require(
                open_bounds is not None and open_bounds[3] - open_bounds[1] >= 90 and open_bounds[2] <= width + 1,
                "message font200 open target",
                f"Open app bounds {open_bounds}",
            )
            if open_node is not None:
                self.tap_node(open_node)
                resumed = self.foreground_contains(FIXTURE_PACKAGE, "Relay notification fixture", timeout=10)
                self.require(resumed is not None, "message font200 open launches", "Open app opens at 200%")
                self.shell("input keyevent 4")
                time.sleep(1.2)
                self.wait_until(
                    lambda x: x if warmup_body in x and "Remove from inbox" in x else None,
                    10,
                    overlay=False,
                )
            xml, remove_node = self.scroll_button_fully_visible("Remove from inbox", max_swipes=40)
            self.require(remove_node is not None, "message font200 remove visible", "Remove button fully visible at 200%")
            remove_bounds = parse_bounds(remove_node) if remove_node is not None else None
            _, screen_height = self.screen_size()
            self.require(
                remove_bounds is not None
                and remove_bounds[3] - remove_bounds[1] >= 90
                and remove_bounds[3] <= screen_height - 64
                and remove_bounds[2] <= width + 1,
                "message font200 remove target",
                f"Remove from inbox bounds {remove_bounds} inside the safe area",
            )
            self.snapshot("font200-bottom")
            if remove_node is not None:
                self.tap_node(remove_node)
                removed_font = self.wait_until(
                    lambda x: x if "Search the inbox" in x and warmup_body not in x else None,
                    12,
                    overlay=False,
                )
                self.require(
                    removed_font is not None,
                    "message font200 remove works",
                    "Remove from inbox works at 200% font and returns to the inbox without the row",
                )
                self.snapshot("font200-removed")
        finally:
            self.shell("settings put system font_scale 1.0")
            time.sleep(1.0)
            self.relaunch_inbox()

        # 4. Remove: hides from inbox, persists across relaunch, archive row stays.
        archive_before = self.db_rows()
        hidden_before = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT archive_id FROM hidden_archive_items ORDER BY hidden_at;\n",
        ).splitlines()
        detail = self.open_message_detail(remove_body)
        self.require(
            "Removing takes this out of your Relay inbox only. The notification on your device is not touched, and nothing is deleted from the source."
            in detail,
            "message remove note",
            "remove note is shown",
        )
        xml, remove_node = self.scroll_detail_to(label="Remove from inbox", max_swipes=30)
        self.require(remove_node is not None, "message remove button", "Remove from inbox is visible")
        self.snapshot("remove-before")
        self.tap_node(remove_node)
        returned = self.wait_until(
            lambda x: x if "Search the inbox" in x and remove_body not in x else None,
            12,
            overlay=False,
        )
        self.require(returned is not None, "message remove returns", "removing returns to inbox without the row")
        self.require(
            not any(remove_body in desc for desc in self.row_descs(returned or "")),
            "message remove row gone",
            "removed row is absent from the inbox list",
        )
        self.snapshot("remove-after")
        self.relaunch_inbox()
        after_restart = self.dump_xml()
        self.require(
            not any(remove_body in desc for desc in self.row_descs(after_restart)),
            "message remove persists",
            "removed row stays gone after relaunch",
        )
        archive_after = self.db_rows()
        self.require(
            len(archive_after) == len(archive_before)
            and any(row["id"] == remove_created[-1]["id"] for row in archive_after),
            "message remove archive intact",
            f"archive still has {len(archive_after)} rows including the removed capture",
        )
        hidden_after = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT archive_id FROM hidden_archive_items ORDER BY hidden_at;\n",
        ).splitlines()
        new_hidden = [row for row in hidden_after if row not in hidden_before]
        self.require(
            new_hidden == [remove_created[-1]["id"]],
            "message remove hidden row",
            f"hidden_archive_items gained exactly the removed archive id ({len(new_hidden)} row)",
        )

        # 5. Dark mode rendering (short message; include bottom/remove control).
        self.shell("cmd uimode night yes")
        time.sleep(1.0)
        self.relaunch_inbox()
        try:
            detail = self.open_message_detail(short_body)
            self.require(
                short_body in detail and "Remove from inbox" in detail,
                "message dark content",
                "message screen renders in dark mode with body and remove action",
            )
            self.snapshot("dark-top")
            xml, remove_node = self.scroll_detail_to(label="Remove from inbox", max_swipes=30)
            self.require(remove_node is not None, "message dark remove visible", "Remove visible in dark mode")
            self.snapshot("dark-bottom")
            self.back_to_inbox()
        finally:
            self.shell("cmd uimode night no")
            time.sleep(1.0)

        # 6. Missing source app: capture while installed, uninstall, then confirm button hidden.
        self.post(
            ident=1204,
            conversation="Ada Lovelace",
            sender="Ada Lovelace",
            title="Missing app note",
            text=missing_body,
        )
        self.adb("uninstall", FIXTURE_PACKAGE)
        try:
            self.relaunch_inbox()
            self.open_message_detail(missing_body)
            time.sleep(2.0)
            detail = self.dump_xml()
            self.require(
                missing_body in detail and "Remove from inbox" in detail,
                "message missing renders",
                "saved message still renders after the source app was uninstalled",
            )
            self.require(
                "Open app" not in detail,
                "message missing hides Open app",
                "Open app is hidden when the source app is not installed",
            )
            self.require(
                "This capture is not in your inbox" not in detail and "Couldn't open this message" not in detail,
                "message missing no error",
                "message screen shows the saved message instead of an error",
            )
            self.snapshot("missing-app")
        finally:
            self.adb_quiet("install", "-r", str(fixture_apk))

    # ---- inbox interactions ------------------------------------------------------------------
    def search(self, query: str) -> None:
        self.clear_search()
        xml = self.dump_xml()
        if not self.tap_desc("Search the inbox", xml):
            raise CheckFailure("search button not found")
        time.sleep(0.5)
        self.shell(f"input text {query.replace(' ', '%s')}")
        time.sleep(1.2)

    def clear_search(self) -> None:
        xml = self.dump_xml()
        if "Close search" in xml:
            self.tap_desc("Close search", xml)
            time.sleep(0.8)
        else:
            # search may be open but already closed; no-op
            pass

    def apply_filter(self, *, date_label: str | None = None, app_label: str | None = None) -> None:
        self.clear_filters()
        xml = self.dump_xml()
        if not self.tap_desc("Filter", xml):
            raise CheckFailure("filter button not found")
        sheet = self.wait_until(lambda x: x if "Close filter" in x else None, 8, overlay=False)
        if sheet is None:
            sheet = self.dump_xml()
        if app_label is not None:
            if not self.tap_text(app_label, sheet):
                raise CheckFailure(f"filter app option {app_label} not found")
            sheet = self.dump_xml()
        if date_label is not None:
            if not self.tap_text(date_label, sheet):
                raise CheckFailure(f"filter date option {date_label} not found")
            sheet = self.dump_xml()
        if not self.tap_text("Apply", sheet):
            raise CheckFailure("filter Apply not found")
        time.sleep(1.0)

    def clear_filters(self) -> None:
        xml = self.dump_xml()
        if "Close filter" in xml:
            self.tap_desc("Close filter", xml)
            time.sleep(0.5)
            return
        # Remove active chips if present
        while True:
            xml = self.dump_xml()
            removed = False
            for node in self.nodes(xml):
                desc = node.attrib.get("content-desc", "")
                if desc.startswith("Remove ") and desc.endswith(" filter"):
                    self.tap_node(node)
                    time.sleep(0.7)
                    removed = True
                    break
            if not removed:
                break
        xml = self.dump_xml()
        if "Clear filters" in xml:
            self.tap_text("Clear filters", xml)
            time.sleep(0.8)


    # ---- all-apps-on (ADR-0027) ---------------------------------------------------------------
    SECOND_APP_PACKAGE = "com.redsteadz.quietsender"

    def launch_fresh_no_seed(self, name: str, epoch: int, seed_args: list[str] | None = None) -> None:
        """Fresh install launch. seed_args None leaves capture prefs unseeded (new default-on)."""
        self.current_group = name
        self.log(f"=== group {name} ===")
        self.set_timezone()
        self.set_clock(epoch)
        self.wake_screen()
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.adb_quiet("shell", f"pm clear {PACKAGE}")
        self.shell(f"pm grant {PACKAGE} android.permission.POST_NOTIFICATIONS")
        self.device("listener", "grant")
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        if seed_args is not None:
            self.adb_quiet("shell", f"am force-stop {PACKAGE}")
            self.device("seed-capture", *seed_args)
            time.sleep(0.5)
            self.launch_direct() if self.bundled else self.launch_dev_url()
            self._finish_launch_to_inbox()
        time.sleep(2.5)

    def prefs_xml(self) -> str:
        return self.sanitized_prefs()

    def disabled_packages_from_prefs(self) -> list[str]:
        prefs = self.prefs_xml()
        block = re.search(r'<set name="disabled_packages">(.*?)</set>', prefs, re.S)
        if block is None:
            return []
        return re.findall(r"<string>([^<]+)</string>", block.group(1))

    def archive_row_ids(self) -> list[str]:
        return [row["id"] for row in self.db_rows()]

    def source_app_for_archive(self, archive_ids: list[str]) -> list[str]:
        if not archive_ids:
            return []
        quoted = ",".join("'" + row_id.replace("'", "''") + "'" for row_id in archive_ids)
        out = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT DISTINCT application_id FROM source_items "
            f"WHERE archive_id IN ({quoted});\n",
        )
        return [line.strip() for line in out.splitlines() if line.strip()]

    def wait_for_source_app(self, archive_id: str, package: str, timeout: float = 20) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            apps = self.source_app_for_archive([archive_id])
            if package in apps:
                return True
            time.sleep(0.8)
        return False

    def post_second_app(self, *, ident: int, title: str, text: str) -> list[dict[str, str]]:
        """Post from a second app (quietsender) with no spaces in title/text extras."""
        before = {row["id"] for row in self.db_rows()}
        created: list[dict[str, str]] = []
        for attempt in range(3):
            self.shell(
                f"am broadcast -a com.redsteadz.quietsender.POST "
                f"-n {self.SECOND_APP_PACKAGE}/.QuietSenderReceiver "
                f"--ei id {ident} --es title {title} --es text {text}"
            )
            deadline = time.time() + 9
            while time.time() < deadline:
                time.sleep(1.2)
                created = self.new_ids_for_app(before, self.SECOND_APP_PACKAGE)
                if created:
                    break
            if created:
                break
            self.shell(
                f"am broadcast -a com.redsteadz.quietsender.CLEAR "
                f"-n {self.SECOND_APP_PACKAGE}/.QuietSenderReceiver"
            )
            time.sleep(1.2 + attempt * 0.8)
        if not created:
            raise CheckFailure(f"second app notification {ident} was not archived")
        self.shell(
            f"am broadcast -a com.redsteadz.quietsender.CLEAR "
            f"-n {self.SECOND_APP_PACKAGE}/.QuietSenderReceiver"
        )
        return created

    def expect_not_captured(self, args: list[str], name: str, wait: float = 4.5) -> None:
        before = {row["id"] for row in self.db_rows()}
        notify_args = list(args[1:] if args and args[0] == "notify" else args)
        self.device("notify", *notify_args)
        time.sleep(wait)
        self.device("clear-notifications", timeout=30)
        created = self.new_ids_for_app(before, FIXTURE_PACKAGE)
        self.require(
            len(created) == 0,
            name,
            f"fixture notification created {len(created)} archive row(s), expected none",
        )

    def expect_fixture_captured(self, ident: int, title: str, text: str, name: str) -> list[dict[str, str]]:
        created = self.post(ident=ident, title=title, text=text)
        self.require(
            len(created) >= 1 and any(row["kind"] == "notification" for row in created),
            name,
            f"fixture notification {ident} archived ({len(created)} row(s))",
        )
        return created

    def open_manage_apps(self) -> str:
        current = self.dump_xml()
        if "Manage apps" in current and "Android notifications" in current:
            screen = current
        else:
            screen = self.open_notification_source()
        if not self.tap_text("Manage apps", screen):
            self.snapshot("manage-apps-button-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps button not found on Android notifications")
        selector = self.wait_until(
            lambda candidate: candidate if "Search apps" in candidate and "Save apps" in candidate else None,
            12,
            overlay=False,
        )
        if selector is None:
            self.snapshot("manage-apps-screen-miss", include_full_logcat=True)
            raise CheckFailure("Manage apps screen did not open")
        return selector

    def toggle_app_off_ui(self, package: str, label: str) -> None:
        """Turn an app off (or back on) through the current Settings UI."""
        settings = self.open_settings()
        if self.capture_rows_present(settings):
            query = "fixture" if package == FIXTURE_PACKAGE else label.split()[0]
            self.toggle_app_via_apps_screen(package, label, query, enabled=False)
            return
        self.open_manage_apps()
        self.select_app_in_manage_apps(package, label)
        screen = self.wait_until(
            lambda candidate: candidate if "Android notifications" in candidate and "Manage apps" in candidate else None,
            12,
            overlay=False,
        )
        if screen is None:
            self.snapshot("managed-apps-return-miss", include_full_logcat=True)
            raise CheckFailure("did not return to Android notifications after Save apps")
        self.snapshot("managed-apps-returned")

    def type_field_clear(self, label: str, value: str, index: int = 0, clear: bool = False) -> None:
        self.dismiss_keyboard()
        time.sleep(0.25)
        xml = self.dump_xml()
        node = None
        for candidate in self.nodes(xml):
            if candidate.attrib.get("content-desc") == label:
                node = candidate
                break
        if node is None:
            edits = [n for n in self.nodes(xml) if n.attrib.get("class", "").endswith("EditText")]
            node = edits[index] if index < len(edits) else None
        if node is None:
            self.snapshot("type-field-miss", include_full_logcat=True)
            raise CheckFailure(f"input {label!r} not found")
        self.tap_node(node)
        time.sleep(0.35)
        if clear:
            self.shell("input keyevent 123")
            self.shell("for i in $(seq 1 220); do input keyevent 67; done")
            time.sleep(0.3)
        self.shell("input text " + value.replace(" ", "%s"))
        time.sleep(0.45)

    def tap_desc_prefix_ic(self, prefix: str, xml: str | None = None) -> bool:
        current = xml if xml is not None else self.dump_xml()
        for node in self.nodes(current):
            if node.attrib.get("content-desc", "").startswith(prefix):
                self.tap_node(node)
                return True
        return False

    def create_rule_builder(self, app_label: str, sentence: str, category: str) -> str:
        """Create an enabled rule from the Lagoon WHEN/THEN builder; returns its stored name."""
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found")
        rules_screen = self.wait_until(
            lambda candidate: candidate if "New rule" in candidate and "Rules" in candidate else None,
            15,
            overlay=False,
        )
        if rules_screen is None:
            self.snapshot("allapps-rules-miss", include_full_logcat=True)
            raise CheckFailure("Rules screen did not open")
        if not self.tap_desc("New rule", rules_screen) and not self.tap_text("New rule", rules_screen):
            raise CheckFailure("New rule button not found")
        editor = self.wait_until(
            lambda candidate: candidate
            if "WHEN" in candidate and "THEN" in candidate and "Save" in candidate and "What should match" in candidate
            else None,
            15,
            overlay=False,
        )
        if editor is None:
            self.snapshot("allapps-builder-miss", include_full_logcat=True)
            raise CheckFailure("New rule builder did not open")
        if not self.tap_desc_prefix_ic("Apps,", editor) and not self.tap_text("Choose apps", editor):
            raise CheckFailure("Apps row not found in WHEN block")
        apps_sheet = self.wait_until(
            lambda candidate: candidate if "Search apps" in candidate and "Done" in candidate else None,
            10,
            overlay=False,
        )
        if apps_sheet is None:
            self.snapshot("allapps-apps-sheet-miss", include_full_logcat=True)
            raise CheckFailure("Apps sheet did not open")
        app_node = self.find_visible(apps_sheet, desc=app_label) or self.find_visible(apps_sheet, text=app_label)
        if app_node is None:
            search = self.find_node(apps_sheet, desc="Search apps") or next(
                (n for n in self.nodes(apps_sheet) if n.attrib.get("class", "").endswith("EditText")),
                None,
            )
            if search is not None:
                self.tap_node(search)
                time.sleep(0.3)
                self.shell("input text " + app_label.split()[0])
                time.sleep(0.8)
                self.dismiss_keyboard()
                time.sleep(0.3)
                apps_sheet = self.dump_xml()
        app_node = self.find_visible(apps_sheet, desc=app_label) or self.find_visible(
            apps_sheet, text=app_label
        )
        if app_node is None:
            self.snapshot("allapps-app-miss", include_full_logcat=True)
            raise CheckFailure(f"app {app_label!r} not found in Apps sheet")
        self.tap_node(app_node)
        time.sleep(0.5)
        self.dismiss_keyboard()
        done = self.wait_until(
            lambda candidate: candidate if "Done" in candidate and "Search apps" in candidate else None,
            6,
            overlay=False,
        )
        if done is None or not self.tap_desc("Done", done):
            self.snapshot("allapps-apps-done-miss", include_full_logcat=True)
            raise CheckFailure("Apps sheet Done button not found")
        closed = self.wait_until(
            lambda candidate: candidate if "Search apps" not in candidate and "What should match" in candidate else None,
            10,
            overlay=False,
        )
        if closed is None:
            raise CheckFailure("Apps sheet did not close")
        self.require(
            "Apps, 1 chosen" in closed,
            "rule builder app chosen",
            "WHEN block shows one chosen app",
        )
        self.type_field_clear("What should match", sentence, 0, clear=True)
        self.dismiss_keyboard()
        time.sleep(0.5)
        typed = self.dump_xml()
        self.require(
            sentence.split()[0] in typed and "Apps, 1 chosen" in typed,
            "rule builder sentence typed",
            f"editor holds {sentence!r} and one chosen app",
        )
        if not self.tap_desc_prefix_ic("Category,"):
            raise CheckFailure("Category row not found in THEN block")
        cats = self.wait_until(
            lambda candidate: candidate if "Categories" in candidate and category in candidate else None,
            10,
            overlay=False,
        )
        if cats is None:
            self.snapshot("allapps-categories-miss", include_full_logcat=True)
            raise CheckFailure("Categories sheet did not open")
        cat_node = self.find_visible(cats, desc=category) or self.find_visible(cats, text=category)
        if cat_node is None:
            for _ in range(4):
                self.shell("input swipe 540 1750 540 750 260")
                time.sleep(0.45)
                cats = self.dump_xml()
                cat_node = self.find_visible(cats, desc=category) or self.find_visible(cats, text=category)
                if cat_node is not None:
                    break
        if cat_node is None:
            self.snapshot("allapps-category-miss", include_full_logcat=True)
            raise CheckFailure(f"category {category!r} not found in Categories sheet")
        self.tap_node(cat_node)
        chosen = self.wait_until(
            lambda candidate: candidate
            if "Categories" not in candidate and f"Category, {category}" in candidate and "What should match" in candidate
            else None,
            10,
            overlay=False,
        )
        if chosen is None:
            raise CheckFailure(f"category {category!r} was not selected")
        self.dismiss_keyboard()
        xml = self.dump_xml()
        if not self.tap_desc("Save", xml) and not self.tap_text("Save", xml):
            self.snapshot("allapps-rule-save-miss", include_full_logcat=True)
            raise CheckFailure("Save button not found on New rule")
        saved = self.wait_until(
            lambda candidate: candidate
            if "What should match" not in candidate and "Rules" in candidate and "New rule" in candidate
            else None,
            25,
            overlay=False,
        )
        if saved is None:
            self.snapshot("allapps-rule-saved-miss", include_full_logcat=True)
            raise CheckFailure("did not return to Rules list after Save")
        needle = sentence.replace("'", "''")
        row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT name || '~' || enabled FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND intent LIKE '%{needle}%' "
            "ORDER BY created_at DESC, rowid DESC LIMIT 1;\n",
        ).strip()
        parts = row.split("~")
        self.require(
            len(parts) == 2 and parts[1] == "1",
            "rule builder saved enabled",
            f"stored rule row: {row!r}",
        )
        return parts[0]

    def ensure_tabbar(self) -> None:
        """Back out of a detail screen until the bottom tab bar is visible."""
        for _ in range(4):
            xml = self.dump_xml()
            if self.find_node(xml, desc="Inbox", bottom_only=True) or self.find_node(
                xml, desc="Rules", bottom_only=True
            ):
                return
            if not self.tap_desc("Go back", xml):
                self.shell("input keyevent 4")
            time.sleep(0.6)

    def open_saved_rule(self, name: str) -> str:
        self.ensure_tabbar()
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found")
        rules_xml = self.wait_until(
            lambda candidate: candidate if name in candidate and "New rule" in candidate and "Rules" in candidate else None,
            12,
            overlay=False,
        )
        if rules_xml is None:
            self.snapshot("allapps-rule-row-miss", include_full_logcat=True)
            raise CheckFailure(f"saved rule {name!r} not shown on Rules list")
        if not self.tap_desc_prefix_ic(name, rules_xml) and not self.tap_text(name, rules_xml):
            raise CheckFailure(f"could not tap saved rule {name!r}")
        edit = self.wait_until(
            lambda candidate: candidate if "Pause rule" in candidate or "Turn rule on" in candidate else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("allapps-rule-edit-miss", include_full_logcat=True)
            raise CheckFailure(f"saved rule {name!r} editor did not open")
        return edit

    def group_allapps_fresh(self) -> None:
        """Fresh install of the all-apps-on build captures from any app with listener access only."""
        self.launch_fresh_no_seed("allapps-fresh", local_pkt(2027, 1, 2, 12, 0))
        prefs = self.prefs_xml()
        self.require(
            'name="tenant_id"' in prefs and 'name="paused" value="true"' not in prefs,
            "fresh tenant prepared without pause",
            f"capture prefs after onboarding: {prefs[:320]!r}",
        )
        self.require(
            'name="allowed_packages"' not in prefs and not self.disabled_packages_from_prefs(),
            "fresh no old allowlist or disabled apps",
            "no allowed_packages key and disabled_packages empty on fresh install",
        )
        self.snapshot("allapps-fresh-source-prefs")
        fixture_created = self.expect_fixture_captured(
            2001, "Fresh fixture message", "Fresh install fixture body saved.", "fresh fixture app captured"
        )
        self.require(
            any(row["id"] for row in fixture_created),
            "fresh fixture archive row",
            f"fixture capture id {fixture_created[0]['id']}",
        )
        other_created = self.post_second_app(ident=2002, title="AnyAppTitle", text="AnyAppBody")
        other_id = other_created[0]["id"]
        self.relaunch_inbox()
        self.require(
            self.wait_for_source_app(other_id, self.SECOND_APP_PACKAGE, timeout=12),
            "fresh second app captured",
            f"notification from {self.SECOND_APP_PACKAGE} archived as {other_id}",
        )
        inbox = self.wait_until(
            lambda candidate: candidate
            if "Fresh install fixture body saved." in candidate
            and ("AnyAppBody" in candidate or "Quiet" in candidate)
            else None,
            15,
            overlay=False,
        )
        self.require(
            inbox is not None,
            "fresh inbox shows both apps",
            "Inbox lists the fixture message and the second app message after a fresh install",
        )
        self.snapshot("allapps-fresh-inbox")
        (self.out / "fresh-state.json").write_text(
            json.dumps(
                {
                    "archive_ids": [row["id"] for row in fixture_created] + [other_id],
                    "second_app_archive_id": other_id,
                },
                indent=2,
            ),
            encoding="utf-8",
        )

    def group_allapps_old_seed(self) -> None:
        """Seed 8ef4d77 with an old allowlist holding only the fixture app."""
        self.launch_fresh_no_seed(
            "allapps-old-seed",
            local_pkt(2027, 1, 2, 12, 10),
            seed_args=[FIXTURE_PACKAGE],
        )
        version = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        prefs = self.prefs_xml()
        self.require(
            FIXTURE_PACKAGE in prefs
            and 'name="allowed_packages"' in prefs
            and 'name="paused" value="false"' in prefs,
            "old seed allowlist fixture only",
            f"old capture prefs: {prefs[:320]!r}",
        )
        created = self.expect_fixture_captured(
            2101,
            "Old allowlist message",
            "Old allowlist body saved before upgrade.",
            "old fixture app captured",
        )
        old_ids = [row["id"] for row in created]
        # Old allowlist must refuse the second app; proves the upgrade changes real behaviour.
        before = {row["id"] for row in self.db_rows()}
        self.shell(
            f"am broadcast -a com.redsteadz.quietsender.POST "
            f"-n {self.SECOND_APP_PACKAGE}/.QuietSenderReceiver "
            "--ei id 2102 --es title OldBlockedTitle --es text OldBlockedBody"
        )
        time.sleep(4.5)
        self.shell(
            f"am broadcast -a com.redsteadz.quietsender.CLEAR "
            f"-n {self.SECOND_APP_PACKAGE}/.QuietSenderReceiver"
        )
        self.require(
            len(self.new_ids_for_app(before, self.SECOND_APP_PACKAGE)) == 0,
            "old allowlist blocks second app",
            "8ef4d77 did not capture the app outside its allowlist",
        )
        rule_name = self.create_rule_builder(
            FIXTURE_LABEL, "A message about a parcel delivery", "Deliveries"
        )
        self.relaunch_inbox()
        rule_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
                "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
                f"WHERE tenant_id = '{TENANT}';\n",
            ).splitlines()
            if line.strip()
        )
        category_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || slug || '|' || name || '|' || is_system || '|' || "
                "COALESCE(sort_order, 'NULL') || '|' || COALESCE(description, '') || '|' || "
                "COALESCE(archived_at, 'NULL') FROM categories "
                f"WHERE tenant_id = '{TENANT}';\n",
            ).splitlines()
            if line.strip()
        )
        state = {
            "archive_ids": old_ids,
            "schema_version": version,
            "rule_rows": rule_rows,
            "rule_name": rule_name,
            "category_rows": category_rows,
            "old_prefs": prefs,
            "old_source_items": self.app_sql(
                "files/SQLite/relay-local.db", "SELECT COUNT(*) FROM source_items;\n"
            ).strip(),
        }
        (self.out / "seed-state.json").write_text(json.dumps(state, indent=2), encoding="utf-8")
        self.snapshot("allapps-old-seed-inbox")

    def group_allapps_upgrade(self) -> None:
        """Upgrade 8ef4d77 -> all-apps-on keeps data, turns every app on, keeps deliberate pause."""
        state_path = self.out / "seed-state.json"
        if not state_path.exists():
            raise CheckFailure("seed-state.json missing; run allapps-old-seed on 8ef4d77 first")
        state = json.loads(state_path.read_text(encoding="utf-8"))
        self.resume_session("allapps-upgrade", local_pkt(2027, 1, 2, 12, 20))
        prefs = self.prefs_xml()
        self.require(
            FIXTURE_PACKAGE in _xml_block(prefs, "allowed_packages"),
            "upgrade keeps legacy allowed_packages",
            "old allowed_packages key still lists the fixture app for rollback",
        )
        self.require(
            'name="paused" value="true"' not in prefs,
            "upgrade not paused",
            "active capture stays active after upgrade",
        )
        self.require(
            not self.disabled_packages_from_prefs(),
            "upgrade disabled list empty",
            f"disabled_packages after upgrade: {self.disabled_packages_from_prefs()!r}",
        )
        old_ids = state.get("archive_ids", [])
        quoted = ",".join("'" + row_id + "'" for row_id in old_ids)
        archive_present = self.app_sql(
            "databases/relay-capture.db",
            f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
        ).strip()
        source_present = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT COUNT(*) FROM source_items WHERE archive_id IN ({quoted});\n",
        ).strip()
        self.require(
            archive_present == str(len(old_ids)) and source_present == str(len(old_ids)),
            "upgrade keeps old messages",
            f"archive {archive_present}/{len(old_ids)}, source_items {source_present}/{len(old_ids)}",
        )
        rule_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
                "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
                f"WHERE tenant_id = '{TENANT}';\n",
            ).splitlines()
            if line.strip()
        )
        self.require(
            rule_rows == state.get("rule_rows", []),
            "upgrade keeps rule rows",
            f"rule rows byte-identical after upgrade ({len(rule_rows)})",
        )
        category_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || slug || '|' || name || '|' || is_system || '|' || "
                "COALESCE(sort_order, 'NULL') || '|' || COALESCE(description, '') || '|' || "
                "COALESCE(archived_at, 'NULL') FROM categories "
                f"WHERE tenant_id = '{TENANT}';\n",
            ).splitlines()
            if line.strip()
        )
        self.require(
            category_rows == state.get("category_rows", []),
            "upgrade keeps categories",
            f"all {len(category_rows)} category rows unchanged",
        )
        version = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        self.require(
            version == state.get("schema_version"),
            "upgrade keeps schema version",
            f"schema v{version} (was v{state.get('schema_version')})",
        )
        # A previously excluded app is now captured, on listener access alone.
        created = self.expect_fixture_captured(
            2201,
            "Upgraded fixture message",
            "Upgraded fixture body saved.",
            "upgrade fixture still captured",
        )
        new_other = self.post_second_app(ident=2202, title="UpgradeAnyTitle", text="UpgradeAnyBody")
        self.relaunch_inbox()
        self.require(
            self.wait_for_source_app(new_other[0]["id"], self.SECOND_APP_PACKAGE, timeout=15),
            "upgrade turns every app on",
            f"previously unlisted {self.SECOND_APP_PACKAGE} captured after upgrade ({new_other[0]['id']})",
        )
        inbox = self.wait_until(
            lambda candidate: candidate
            if "Old allowlist body saved before upgrade." in candidate
            and "Upgraded fixture body saved." in candidate
            else None,
            15,
            overlay=False,
        )
        self.require(
            "Old allowlist body saved before upgrade." in (inbox or ""),
            "upgrade old message visible",
            "Inbox shows the seeded message after upgrade",
        )
        self.snapshot("allapps-upgrade-inbox")
        state["upgrade_archive_ids"] = state.get("archive_ids", []) + [row["id"] for row in created] + [
            row["id"] for row in new_other
        ]
        (self.out / "seed-state.json").write_text(json.dumps(state, indent=2), encoding="utf-8")

    def group_allapps_features(self) -> None:
        """Turned-off apps stay off through pause and delete; enabled rule save turns them on;
        live/media/progress notifications are skipped."""
        self.resume_session("allapps-features", local_pkt(2027, 1, 2, 12, 30))
        # Capture settings copy and empty disabled list (new Settings rows or old Sources).
        screen = self.open_notification_source()
        new_ui = self.capture_rows_present(screen)
        if new_ui:
            self.require(
                "Notification access, On" in screen
                and re.match(r"Apps, \d+ on$", self.apps_count_desc(screen)) is not None,
                "all apps on UI",
                "Settings shows Notification access On and every app on",
            )
        else:
            self.require(
                "All apps on" in screen and "Manage apps" in screen,
                "all apps on UI",
                "Android notifications screen says All apps on with Manage apps",
            )
        self.snapshot("allapps-source-initial")
        # 1. Turn the fixture app off through Apps (new) or Manage apps (old).
        self.toggle_app_off_ui(FIXTURE_PACKAGE, FIXTURE_LABEL)
        prefs = self.prefs_xml()
        self.require(
            FIXTURE_PACKAGE in self.disabled_packages_from_prefs(),
            "turn app off stores disabled_packages",
            f"prefs after turning fixture off: {prefs[:360]!r}",
        )
        self.snapshot("allapps-one-app-off")
        if new_ui:
            screen = self.open_new_settings()
            desc = self.apps_count_desc(screen)
            self.require(
                "1 off" in desc,
                "turned-off app copy",
                f"Settings Apps row shows one off ({desc!r})",
            )
        else:
            screen = self.dump_xml()
            self.require(
                "1 app off" in screen or "one app off" in screen,
                "turned-off app copy",
                "Android notifications says 1 app off",
            )
        # Off app is not captured; another app still is.
        self.expect_not_captured(
            ["notify", "--id", "2301", "--title", "Off app message", "--text", "Off app body."],
            "turned-off app not captured",
        )
        other_mid = self.post_second_app(ident=2302, title="StillOnTitle", text="StillOnBody")
        self.relaunch_inbox()
        self.require(
            self.wait_for_source_app(other_mid[0]["id"], self.SECOND_APP_PACKAGE, timeout=12),
            "other apps stay on when one is off",
            "second app still captured while fixture is turned off",
        )
        # 2. Saving an enabled rule naming the turned-off app turns it on.
        rule_name = self.create_rule_builder(FIXTURE_LABEL, "A parcel delivery message", "Deliveries")
        self.dismiss_keyboard()
        prefs_after_enable = self.prefs_xml()
        self.require(
            FIXTURE_PACKAGE not in self.disabled_packages_from_prefs(),
            "enabled rule save turns named app on",
            f"disabled_packages after saving enabled {rule_name!r}: "
            f"{self.disabled_packages_from_prefs()!r}",
        )
        created = self.expect_fixture_captured(
            2303,
            "Turned back on message",
            "Enabled rule save turned fixture back on.",
            "fixture captured after enabled rule save",
        )
        self.snapshot("allapps-rule-enabled-app")
        # 3. Turn fixture off again, then pause the rule that names it: it must stay off.
        self.toggle_app_off_ui(FIXTURE_PACKAGE, FIXTURE_LABEL)
        self.require(
            FIXTURE_PACKAGE in self.disabled_packages_from_prefs(),
            "fixture off again before pausing rule",
            "disabled_packages again lists fixture",
        )
        edit = self.open_saved_rule(rule_name)
        if not self.tap_desc("Pause rule", edit):
            self.snapshot("allapps-pause-rule-miss", include_full_logcat=True)
            raise CheckFailure("Pause rule switch not found in saved rule editor")
        time.sleep(0.5)
        edit = self.dump_xml()
        if not self.tap_desc("Save", edit) and not self.tap_text("Save", edit):
            self.snapshot("allapps-pause-save-miss", include_full_logcat=True)
            raise CheckFailure("Save button not found while pausing rule")
        paused_rules = self.wait_until(
            lambda candidate: candidate
            if rule_name in candidate and "Rules" in candidate and "What should match" not in candidate
            else None,
            15,
            overlay=False,
        )
        if paused_rules is None:
            self.snapshot("allapps-paused-rule-list-miss", include_full_logcat=True)
            raise CheckFailure("did not return to Rules after pausing rule")
        enabled_flag = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT enabled FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND name = '{rule_name}' ORDER BY version DESC, rowid DESC LIMIT 1;\n",
        ).strip()
        self.require(
            enabled_flag == "0",
            "rule paused stored",
            f"stored enabled flag for {rule_name!r} is {enabled_flag!r}",
        )
        self.require(
            FIXTURE_PACKAGE in self.disabled_packages_from_prefs(),
            "off app stays off after pausing named rule",
            "disabled_packages still lists fixture after pausing the rule that names it",
        )
        self.expect_not_captured(
            ["notify", "--id", "2310", "--title", "Still off after pause", "--text", "Off after pause."],
            "fixture still off after pausing rule",
        )
        self.snapshot("allapps-rule-paused-app-off")
        # 4. Delete everything keeps the turned-off app off and capture does not restart for it.
        settings = self.open_settings()
        xml, delete_node = self.scroll_detail_to(
            label="Delete all data on this phone", max_swipes=15
        )
        self.require(delete_node is not None, "delete row visible", "Settings shows Delete all data on this phone")
        self.tap_node(delete_node)
        dialog = self.wait_until(
            lambda candidate: candidate if "Delete everything" in candidate and "Type DELETE" in candidate else None,
            10,
            overlay=False,
        )
        if dialog is None:
            self.snapshot("allapps-delete-dialog-miss", include_full_logcat=True)
            raise CheckFailure("Delete all data dialog did not open")
        dialog_xml = dialog
        edit_node = next(
            (n for n in self.nodes(dialog) if n.attrib.get("class", "").endswith("EditText")),
            None,
        )
        if edit_node is None:
            edit_node = self.find_node(dialog, contains="Type DELETE")
        if edit_node is None:
            raise CheckFailure("DELETE confirmation field not found")
        self.tap_node(edit_node)
        time.sleep(0.4)
        self.shell("input text DELETE")
        time.sleep(0.6)
        self.dismiss_keyboard()
        dialog = self.dump_xml()
        if not self.tap_text("Delete everything", dialog):
            self.snapshot("allapps-delete-confirm-miss", include_full_logcat=True)
            raise CheckFailure("Delete everything button not found after typing DELETE")
        success = self.wait_until(
            lambda candidate: candidate
            if "Deleted everything" in candidate or "Delete all data" not in candidate
            else None,
            25,
            overlay=False,
        )
        self.snapshot("allapps-after-delete")
        prefs_after_delete = self.prefs_xml()
        self.require(
            FIXTURE_PACKAGE in self.disabled_packages_from_prefs(),
            "off app stays off after Delete everything",
            f"disabled_packages after delete: {self.disabled_packages_from_prefs()!r}",
        )
        self.require(
            'name="paused" value="true"' not in prefs_after_delete,
            "global pause unchanged by Delete everything",
            "capture was not paused before delete and is not paused after",
        )
        native_counts = self.table_counts("databases/relay-capture.db", NATIVE_CAPTURE_TABLES)
        self.require(
            all(count == 0 for count in native_counts.values()),
            "Delete everything clears captures",
            f"native counting tables after delete: {native_counts}",
        )
        # Other apps still captured after delete, fixture stays off.
        self.relaunch_inbox()
        self.expect_not_captured(
            ["notify", "--id", "2320", "--title", "After delete off app", "--text", "Off after delete."],
            "fixture still off after Delete everything",
        )
        after_delete_other = self.post_second_app(ident=2321, title="AfterDeleteOn", text="AfterDeleteBody")
        self.relaunch_inbox()
        self.require(
            self.wait_for_source_app(after_delete_other[0]["id"], self.SECOND_APP_PACKAGE, timeout=12),
            "other apps still on after Delete everything",
            "second app captured after delete while fixture remains off",
        )
        # Copy checks: describe what delete keeps and removes (1d8ab0b wording).
        self.require(
            "Your app choices stay" in dialog_xml
            and "new notifications keep being saved unless saving is paused" in dialog_xml
            and "SMS capture stops until you choose contacts again" in dialog_xml,
            "delete dialog copy matches kept choices",
            "dialog says app choices stay, new notifications keep saving unless paused, SMS capture stops until contacts are chosen again",
        )
        self.require(
            "Your app choices were kept." in (success or ""),
            "delete success copy matches kept choices",
            "success message says app choices were kept",
        )
        self.check(
            "clears the apps you chose to save from" not in dialog_xml
            and "stops saving new messages" not in dialog_xml,
            "delete dialog omits old misleading copy",
            "dialog no longer claims chosen apps are cleared and saving stops",
        )
        self.check(
            "Chosen apps were cleared" not in (success or ""),
            "delete success omits old misleading copy",
            "success message no longer claims chosen apps were cleared",
        )
        # 5. Saving an enabled rule naming the turned-off app turns it on again.
        rule_after_delete = self.create_rule_builder(
            FIXTURE_LABEL, "A second parcel delivery message", "Deliveries"
        )
        self.dismiss_keyboard()
        self.require(
            FIXTURE_PACKAGE not in self.disabled_packages_from_prefs(),
            "enabled rule after delete turns named app on",
            f"disabled_packages after saving {rule_after_delete!r}: "
            f"{self.disabled_packages_from_prefs()!r}",
        )
        created_after_delete = self.expect_fixture_captured(
            2330,
            "On again after delete",
            "Rule save turned fixture on after delete.",
            "fixture captured after rule save post-delete",
        )
        screen = self.open_notification_source()
        if self.capture_rows_present(screen):
            desc = self.apps_count_desc(screen)
            self.require(
                re.match(r"Apps, \d+ on$", desc) is not None,
                "source screen all apps on after rule save",
                f"Settings Apps row shows all apps on again ({desc!r})",
            )
        else:
            self.require(
                "All apps on" in screen,
                "source screen all apps on after rule save",
                "Android notifications shows All apps on again",
            )
        self.snapshot("allapps-all-apps-on-again")
        # 6. Ongoing, media, foreground-service, navigation and progress notifications are skipped.
        self.expect_fixture_captured(
            2340,
            "Skip control normal",
            "Normal message before skipped kinds.",
            "normal notification captured before skip checks",
        )
        skip_cases = [
            ("ongoing", ["--ongoing", "--id", "2341", "--title", "Ongoing download", "--text", "Ongoing body."]),
            (
                "media template",
                ["--media", "--id", "2342", "--title", "Media player", "--text", "Song playing."],
            ),
            (
                "transport category",
                [
                    "--category", "transport", "--id", "2343",
                    "--title", "Transport controls", "--text", "Play controls.",
                ],
            ),
            (
                "progress max",
                [
                    "--progress", "100", "--progress-value", "40", "--id", "2344",
                    "--title", "Progress upload", "--text", "Uploading 40 percent.",
                ],
            ),
            (
                "indeterminate progress",
                [
                    "--indeterminate", "--id", "2345",
                    "--title", "Indeterminate spinner", "--text", "Working on it.",
                ],
            ),
            (
                "progress category",
                [
                    "--category", "progress", "--id", "2346",
                    "--title", "Progress category", "--text", "Progress category body.",
                ],
            ),
            (
                "foreground service",
                [
                    "--foreground-service", "--id", "2347",
                    "--title", "Foreground service", "--text", "Foreground service body.",
                ],
            ),
            (
                "navigation category",
                [
                    "--category", "navigation", "--id", "2348",
                    "--title", "Navigation turn", "--text", "Turn left in 200m.",
                ],
            ),
        ]
        for name, args in skip_cases:
            self.expect_not_captured(args, f"skips {name} notification")
        self.expect_fixture_captured(
            2350,
            "Skip control normal after",
            "Normal message after skipped kinds.",
            "normal notification still captured after skip checks",
        )
        self.snapshot("allapps-skip-kinds-done")
        # 7. Delete/rebind and stable-capture-identity checks for the next build
        #    (delete fix 9b8bd3f + stable capture identity). These count new archive rows across
        #    ALL apps, not only the fixture.
        self.device("clear-notifications", timeout=30)
        time.sleep(0.8)
        before_deleted_post = {row["id"] for row in self.db_rows()}
        self.device(
            "notify",
            "--id",
            "2360",
            "--title",
            "Deleted shade posting",
            "--text",
            "This deleted posting must not return.",
        )
        deleted_post = self.wait_new_archive_rows(before_deleted_post, 1, timeout=12)
        self.require(
            len(deleted_post) >= 1,
            "fixture posting left in shade for delete",
            f"new archive rows after posting from fixture: {[row['id'] for row in deleted_post]}",
        )
        listed = self.adb_quiet(
            "shell", "cmd notification list | grep -c com.redsteadz.notificationfixture"
        ).strip()
        self.require(
            listed.isdigit() and int(listed) >= 1,
            "deleted posting still listed in shade",
            f"shade lists {listed} fixture notification line(s) before Delete everything",
        )
        # The skip checks leave us on the Android notifications detail screen (no tab bar).
        xml_before_settings = self.dump_xml()
        if self.find_node(xml_before_settings, desc="Go back") is not None:
            self.tap_desc("Go back", xml_before_settings)
            time.sleep(1.0)
        settings = self.open_settings()
        xml, delete_node = self.scroll_detail_to(
            label="Delete all data on this phone", max_swipes=15
        )
        self.require(
            delete_node is not None,
            "delete row visible for reconnect check",
            "Settings shows Delete all data on this phone",
        )
        self.tap_node(delete_node)
        dialog = self.wait_until(
            lambda candidate: candidate
            if "Delete everything" in candidate and "Type DELETE" in candidate
            else None,
            10,
            overlay=False,
        )
        if dialog is None:
            self.snapshot("delete-rebind-dialog-miss", include_full_logcat=True)
            raise CheckFailure("Delete all data dialog did not open for reconnect check")
        edit_node = next(
            (n for n in self.nodes(dialog) if n.attrib.get("class", "").endswith("EditText")),
            None,
        )
        if edit_node is None:
            edit_node = self.find_node(dialog, contains="Type DELETE")
        if edit_node is None:
            raise CheckFailure("DELETE confirmation field not found for reconnect check")
        self.tap_node(edit_node)
        time.sleep(0.4)
        self.shell("input text DELETE")
        time.sleep(0.6)
        self.dismiss_keyboard()
        dialog = self.dump_xml()
        if not self.tap_text("Delete everything", dialog):
            self.snapshot("delete-rebind-confirm-miss", include_full_logcat=True)
            raise CheckFailure("Delete everything button not found for reconnect check")
        success = self.wait_until(
            lambda candidate: candidate
            if "Deleted everything" in candidate or "Delete all data" not in candidate
            else None,
            25,
            overlay=False,
        )
        if success is None:
            self.snapshot("delete-rebind-success-miss", include_full_logcat=True)
            raise CheckFailure("Delete everything success message did not appear for reconnect check")
        after_delete = {row["id"] for row in self.db_rows()}
        self.require(
            len(after_delete) == 0,
            "delete clears shade posting before listener rebind",
            f"archive rows still present after Delete everything: {self.archive_row_sources(list(after_delete))}",
        )
        # Rebind the listener without opening or relaunching Relay.
        self.device("listener", "revoke")
        time.sleep(1.2)
        self.device("listener", "grant")
        time.sleep(5.0)
        returned = self.new_ids(after_delete)
        self.require(
            len(returned) == 0,
            "deleted posting does not return on listener rebind (all apps)",
            f"rows saved after Delete everything + listener rebind across all apps: "
            f"{self.archive_row_sources([row['id'] for row in returned])}",
        )
        self.snapshot("delete-rebind-no-return")
        # An edited copy of the deleted posting (same notification id, later post time) and a
        # brand new notification must both be saved live after the delete.
        before_edit = {row["id"] for row in self.db_rows()}
        self.device(
            "notify",
            "--id",
            "2360",
            "--title",
            "Edited after delete",
            "--text",
            "Edited shade posting after delete.",
        )
        edited = self.wait_new_archive_rows(before_edit, 1, timeout=12, package=FIXTURE_PACKAGE)
        self.require(
            len(edited) >= 1,
            "edited posting saved after delete",
            f"new archive rows after editing deleted posting id 2360: "
            f"{self.archive_row_sources([row['id'] for row in edited])}",
        )
        before_brand_new = {row["id"] for row in self.db_rows()}
        self.device(
            "notify",
            "--id",
            "2361",
            "--title",
            "Brand new after delete",
            "--text",
            "Brand new posting after delete.",
        )
        brand_new = self.wait_new_archive_rows(before_brand_new, 1, timeout=12, package=FIXTURE_PACKAGE)
        self.require(
            len(brand_new) >= 1,
            "brand new posting saved after delete",
            f"new archive rows after posting new id 2361: "
            f"{self.archive_row_sources([row['id'] for row in brand_new])}",
        )
        time.sleep(1.0)
        listed_after = self.adb_quiet(
            "shell", "cmd notification list | grep -c com.redsteadz.notificationfixture"
        ).strip()
        self.require(
            listed_after.isdigit() and int(listed_after) >= 2,
            "edited and brand new postings both remain in shade",
            f"shade lists {listed_after} fixture notification line(s) before no-delete rebind",
        )
        # (3) Without a delete, rebind the listener with those same notifications in the shade:
        #     no duplicate rows across all apps.
        before_no_delete_rebind = {row["id"] for row in self.db_rows()}
        self.device("listener", "revoke")
        time.sleep(1.2)
        self.device("listener", "grant")
        time.sleep(5.0)
        duplicates = self.new_ids(before_no_delete_rebind)
        self.require(
            len(duplicates) == 0,
            "no duplicate rows on listener rebind without delete (all apps)",
            f"rows saved again on listener rebind with same notifications in shade: "
            f"{self.archive_row_sources([row['id'] for row in duplicates])}",
        )
        self.snapshot("delete-rebind-stable-identity")
        self.device("clear-notifications", timeout=30)
        ledger = {
            "archive_ids": self.archive_row_ids(),
            "message_texts": [
                "Old allowlist body saved before upgrade.",
                "Upgraded fixture body saved.",
                "Enabled rule save turned fixture back on.",
                "Rule save turned fixture on after delete.",
                "Normal message after skipped kinds.",
            ],
            "rule_name": rule_after_delete,
        }
        (self.out / "message-ledger.json").write_text(json.dumps(ledger, indent=2), encoding="utf-8")

    def group_allapps_paused_seed(self) -> None:
        """Seed 8ef4d77, capture one message, then deliberately pause capture through Sources."""
        self.launch_fresh_no_seed("allapps-paused-seed", local_pkt(2027, 1, 2, 12, 40), seed_args=[FIXTURE_PACKAGE])
        created = self.expect_fixture_captured(
            2401,
            "Before pause message",
            "Saved before the deliberate pause.",
            "paused seed message captured",
        )
        screen = self.open_notification_source()
        switch = self.find_switch(screen, "Capturing")
        self.require(switch is not None, "old capture switch", "Capturing switch shown")
        if switch is not None:
            self.tap_node(switch)
        deadline = time.time() + 15
        paused = False
        while time.time() < deadline:
            if 'name="paused" value="true"' in self.prefs_xml():
                paused = True
                break
            time.sleep(0.7)
        self.require(paused, "deliberate pause stored", "old build stored paused=true")
        self.snapshot("allapps-paused-seed-source")
        state = {
            "archive_ids": [row["id"] for row in created],
            "schema_version": self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip(),
            "old_prefs": self.prefs_xml(),
        }
        (self.out / "seed-state.json").write_text(json.dumps(state, indent=2), encoding="utf-8")

    def group_allapps_paused_upgrade(self) -> None:
        """Upgrade a deliberately paused 8ef4d77 install: pause stays paused and data stays."""
        state_path = self.out / "seed-state.json"
        if not state_path.exists():
            raise CheckFailure("seed-state.json missing; run allapps-paused-seed on 8ef4d77 first")
        state = json.loads(state_path.read_text(encoding="utf-8"))
        self.resume_session("allapps-paused-upgrade", local_pkt(2027, 1, 2, 12, 50))
        prefs = self.prefs_xml()
        self.require(
            'name="paused" value="true"' in prefs,
            "upgrade keeps deliberate pause",
            f"prefs after upgrading a paused install: {prefs[:320]!r}",
        )
        self.require(
            not self.disabled_packages_from_prefs(),
            "paused upgrade disabled list empty",
            "old allowlist ignored as turned-off list; every app on but capture paused",
        )
        self.require(
            FIXTURE_PACKAGE in _xml_block(prefs, "allowed_packages"),
            "paused upgrade keeps legacy allowlist",
            "old allowed_packages key untouched for rollback",
        )
        ids = state.get("archive_ids", [])
        quoted = ",".join("'" + row_id + "'" for row_id in ids)
        kept = self.app_sql(
            "databases/relay-capture.db",
            f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
        ).strip()
        self.require(
            kept == str(len(ids)),
            "paused upgrade keeps old messages",
            f"{kept}/{len(ids)} seeded messages remain after upgrade",
        )
        before = {row["id"] for row in self.db_rows()}
        self.device("notify", "--id", "2450", "--title", "Blocked by pause", "--text", "Must not save while paused.")
        time.sleep(5.0)
        self.device("clear-notifications", timeout=30)
        self.require(
            len(self.new_ids_for_app(before, FIXTURE_PACKAGE)) == 0,
            "paused upgrade saves nothing",
            "notification after upgrading paused install was not archived",
        )
        screen = self.open_notification_source()
        if self.capture_rows_present(screen):
            self.require(
                "Notification access, Paused" in screen,
                "paused upgrade UI",
                "Settings Notification access shows Paused after upgrade",
            )
        else:
            self.require(
                "Paused" in screen,
                "paused upgrade UI",
                "Android notifications screen shows Paused after upgrade",
            )
        self.snapshot("allapps-paused-upgrade-source")

    def group_allapps_rollback(self) -> None:
        """Rollback to 8ef4d77 still captures the apps its old allowlist had allowed."""
        self.current_group = "allapps-rollback"
        self.log("=== group allapps-rollback ===")
        self.set_timezone()
        self.set_clock(local_pkt(2027, 1, 2, 13, 0))
        self.wake_screen()
        prefs = self.prefs_xml()
        self.require(
            FIXTURE_PACKAGE in _xml_block(prefs, "allowed_packages"),
            "rollback old allowlist intact",
            f"allowed_packages after rollback: {_xml_block(prefs, 'allowed_packages')!r}",
        )
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        time.sleep(2.5)
        ledger_path = self.out / "message-ledger.json"
        ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else {}
        ids = ledger.get("archive_ids", [])
        if ids:
            quoted = ",".join("'" + row_id + "'" for row_id in ids)
            present = self.app_sql(
                "databases/relay-capture.db",
                f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
            ).strip()
            self.require(
                present == str(len(ids)),
                "rollback keeps every saved message row",
                f"{present}/{len(ids)} ledger archive rows remain after rollback",
            )
        seed_state = {}
        seed_path = self.out / "seed-state.json"
        if seed_path.exists():
            seed_state = json.loads(seed_path.read_text(encoding="utf-8"))
        old_ids = seed_state.get("archive_ids", [])
        if old_ids:
            quoted = ",".join("'" + row_id + "'" for row_id in old_ids)
            present = self.app_sql(
                "databases/relay-capture.db",
                f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
            ).strip()
            self.require(
                present == str(len(old_ids)),
                "rollback keeps original seed rows",
                f"{present}/{len(old_ids)} original seed rows remain after rollback",
            )
        upgrade_ids = seed_state.get("upgrade_archive_ids", [])
        if upgrade_ids:
            quoted = ",".join("'" + row_id + "'" for row_id in upgrade_ids)
            present = self.app_sql(
                "databases/relay-capture.db",
                f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
            ).strip()
            self.require(
                present == str(len(upgrade_ids)),
                "rollback keeps upgrade rows",
                f"{present}/{len(upgrade_ids)} rows saved on the new build remain after rollback",
            )
        inbox = self.wait_until(
            lambda candidate: candidate if "Search the inbox" in candidate and "All" in candidate else None,
            15,
            overlay=False,
        )
        self.require(inbox is not None, "rollback opens Inbox", "8ef4d77 opens to Inbox on downgraded data")
        # Allowed fixture app captured again by the old build.
        created = self.expect_fixture_captured(
            2501,
            "Rollback fixture message",
            "Captured by 8ef4d77 after rollback.",
            "rollback captures old allowed fixture app",
        )
        self.relaunch_inbox()
        self.require(
            self.wait_for_source_app(created[0]["id"], FIXTURE_PACKAGE, timeout=15),
            "rollback fixture source row",
            "archive row linked to fixture package after rollback capture",
        )
        # Not-allowed second app is refused again by the old allowlist.
        before = {row["id"] for row in self.db_rows()}
        self.shell(
            f"am broadcast -a com.redsteadz.quietsender.POST "
            f"-n {self.SECOND_APP_PACKAGE}/.QuietSenderReceiver "
            "--ei id 2502 --es title RollbackBlockedTitle --es text RollbackBlockedBody"
        )
        time.sleep(4.5)
        self.shell(
            f"am broadcast -a com.redsteadz.quietsender.CLEAR "
            f"-n {self.SECOND_APP_PACKAGE}/.QuietSenderReceiver"
        )
        self.require(
            len(self.new_ids_for_app(before, self.SECOND_APP_PACKAGE)) == 0,
            "rollback old allowlist blocks other apps",
            "8ef4d77 did not capture the app outside its old allowlist after rollback",
        )
        self.relaunch_inbox()
        self.snapshot("allapps-rollback-inbox")

    def _login_code_case(
        self,
        label: str,
        mode: str,
        ident: int,
        title: str,
        text: str,
        rule_id: str,
    ) -> dict:
        """Set appop/listener, post a login-code message, record saved fields and rule match."""
        self.adb_quiet("shell", "cmd notification disallow_listener com.redsteadz.relay/.RelayNotificationListenerService")
        self.adb_quiet(
            "shell", f"appops set com.redsteadz.relay RECEIVE_SENSITIVE_NOTIFICATIONS {mode}"
        )
        self.adb_quiet("shell", "cmd notification allow_listener com.redsteadz.relay/.RelayNotificationListenerService")
        time.sleep(2.0)
        appop = self.adb_quiet(
            "shell", "cmd appops get com.redsteadz.relay RECEIVE_SENSITIVE_NOTIFICATIONS"
        ).strip()
        self.pass_check(f"login code appop ({label})", f"mode requested={mode}: {appop!r}")
        self.relaunch_inbox()
        created = self.expect_fixture_captured(
            ident, title, text, f"login code notification archived ({label})"
        )
        created_ids = ",".join("'" + row["id"] + "'" for row in created)
        chosen = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT archive_id FROM source_items WHERE archive_id IN ({created_ids}) "
            f"AND application_id = '{FIXTURE_PACKAGE}' ORDER BY created_at DESC, rowid DESC LIMIT 1;\n",
        ).strip()
        archive_id = chosen or created[0]["id"]
        time.sleep(2.0)
        fields = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT COALESCE(subject, '') || ' | ' || COALESCE(application_id, '') || ' | ' || "
            "COALESCE(sender, '') || ' | ' || COALESCE(attributes, '') FROM source_items "
            f"WHERE archive_id = '{archive_id}' ORDER BY created_at LIMIT 1;\n",
        ).strip()
        self.pass_check(
            f"login code saved source fields ({label})",
            f"archive {archive_id}: {fields[:800]!r}",
        )
        self.relaunch_inbox()
        classification = ""
        deadline = time.time() + 15
        while time.time() < deadline:
            classification = self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT COALESCE(c.filter_rule_id, '') || '|' || COALESCE(cat.slug, '') || '|' || "
                "COALESCE(c.origin, '') FROM classifications c LEFT JOIN categories cat "
                "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
                "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
                f"WHERE si.archive_id = '{archive_id}' AND c.superseded_at IS NULL;\n",
            ).strip()
            if classification:
                break
            time.sleep(0.8)
        matched = classification == f"{rule_id}|delivery|device"
        self.pass_check(
            f"login code text rule match ({label})",
            f"classification={classification!r} matched_deliveries={matched} (rule {rule_id!r})",
        )
        self.snapshot(f"allapps-login-code-{label}-inbox")
        inbox = self.dump_xml()
        inbox_texts = sorted(
            {n.attrib.get("text", "") for n in self.nodes(inbox) if n.attrib.get("text", "")}
        )
        self.pass_check(f"login code inbox visible text ({label})", " | ".join(inbox_texts)[:1200])
        detail_texts: list[str] = []
        needle = None
        for candidate in (title, "Sensitive notification", "Relay Notification Fixture"):
            if candidate in inbox:
                needle = candidate
                break
        if needle is not None:
            detail = self.open_message_detail(needle)
            self.relaunch_inbox()
            time.sleep(0.5)
            self.snapshot(f"allapps-login-code-{label}-detail")
            detail_texts = sorted(
                {n.attrib.get("text", "") for n in self.nodes(detail) if n.attrib.get("text", "")}
            )
            self.pass_check(f"login code detail visible text ({label})", " | ".join(detail_texts)[:1200])
        return {
            "label": label,
            "appop_requested": mode,
            "appop": appop,
            "archive_id": archive_id,
            "source_fields": fields,
            "classification": classification,
            "rule_matched": matched,
            "inbox_texts": inbox_texts,
            "detail_texts": detail_texts,
        }

    def group_allapps_login_code(self) -> None:
        """Post a login-code message under default and allow appops and report what Relay saves and matches."""
        self.device("clear-notifications", timeout=30)
        time.sleep(0.6)
        self.launch_fresh_no_seed("allapps-login-code", local_pkt(2027, 1, 2, 14, 0))
        # Seed a deterministic text rule (the Lagoon builder only makes a semantic sentence
        # rule, which needs a model and would not prove text matching on the captured body).
        delivery_id = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT id FROM categories WHERE tenant_id = '{TENANT}' AND slug = 'delivery' LIMIT 1;\n",
        ).strip()
        rule_id = "11111111-2222-4333-8444-555555555555"
        plan = json.dumps(
            {
                "schemaVersion": 1,
                "compilerVersion": 1,
                "intent": "body contains 482913",
                "deterministic": {"field": "body", "operator": "contains", "value": "482913"},
            },
            separators=(",", ":"),
        )
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        time.sleep(0.5)
        self.write_app_sql(
            "files/SQLite/relay-local.db",
            "INSERT INTO filter_rules (tenant_id, id, series_id, version, name, intent, plan, enabled, "
            "category_id, compiler_version, created_at, supported_predicates, unsupported_clauses) VALUES "
            f"('{TENANT}', '{rule_id}', '{rule_id}', 1, 'Text rule 482913', 'body contains 482913', "
            f"'{plan}', 1, '{delivery_id}', 1, '2027-01-02T14:00:00.000Z', '[]', '[]');\n",
        )
        self.launch_direct() if self.bundled else self.launch_dev_url()
        self._finish_launch_to_inbox()
        time.sleep(1.5)
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT id || '|' || enabled || '|' || plan FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND id = '{rule_id}';\n",
        ).strip()
        self.pass_check(
            "login code text rule seeded",
            f"rule {rule_id!r} delivery={delivery_id!r} row={rule_row[:500]!r}",
        )
        results = {}
        try:
            results["default"] = self._login_code_case(
                "default",
                "default",
                2601,
                "Your login code",
                "482913 is your login code. Do not share it.",
                rule_id,
            )
            results["allow"] = self._login_code_case(
                "allow",
                "allow",
                2602,
                "Your sign-in code",
                "482913 is your sign-in code. Do not share it.",
                rule_id,
            )
        finally:
            self.adb_quiet("shell", "cmd notification disallow_listener com.redsteadz.relay/.RelayNotificationListenerService")
            self.adb_quiet(
                "shell", "appops set com.redsteadz.relay RECEIVE_SENSITIVE_NOTIFICATIONS default"
            )
            self.adb_quiet("shell", "cmd notification allow_listener com.redsteadz.relay/.RelayNotificationListenerService")
            time.sleep(1.5)
            reset_appop = self.adb_quiet(
                "shell", "cmd appops get com.redsteadz.relay RECEIVE_SENSITIVE_NOTIFICATIONS"
            ).strip()
            self.pass_check("login code appop reset", f"after allow case: {reset_appop!r}")
            results["reset_appop"] = reset_appop
        (self.out / "login-code-result.json").write_text(
            json.dumps(results, indent=2), encoding="utf-8"
        )


    # ---- cold wake (background sorting while Relay is closed) -------------------------------
    COLD_WAKE_WORK_NAMES = ("EXPO_BACKGROUND_WORKER", "relay-immediate-capture-delivery")

    def work_db(self, sql: str) -> str:
        return self.app_sql("no_backup/androidx.work.workdb", sql)

    def work_counts(self) -> dict[str, dict[int, int]]:
        """Count WorkSpec rows per unique work name and WorkInfo state (0 ENQUEUED, 1 RUNNING, 2 SUCCEEDED, 3 FAILED, 4 BLOCKED, 5 CANCELLED)."""
        counts: dict[str, dict[int, int]] = {}
        out = self.work_db(
            "SELECT n.name || '|' || ws.state || '|' || COUNT(*) FROM WorkName n "
            "JOIN WorkSpec ws ON ws.id = n.work_spec_id "
            "WHERE n.name IN ('EXPO_BACKGROUND_WORKER', 'relay-immediate-capture-delivery') "
            "GROUP BY n.name, ws.state ORDER BY n.name, ws.state;\n"
        )
        for line in out.splitlines():
            parts = line.strip().split("|")
            if len(parts) != 3:
                continue
            name, state, count = parts[0], int(parts[1]), int(parts[2])
            counts.setdefault(name, {})[state] = count
        return counts

    def work_waiting(self, name: str) -> int:
        states = self.work_counts().get(name, {})
        return states.get(0, 0) + states.get(4, 0)

    def work_format(self, counts: dict[str, dict[int, int]] | None = None) -> str:
        counts = self.work_counts() if counts is None else counts
        state_names = {0: "ENQUEUED", 1: "RUNNING", 2: "SUCCEEDED", 3: "FAILED", 4: "BLOCKED", 5: "CANCELLED"}
        parts = []
        for name in self.COLD_WAKE_WORK_NAMES:
            entries = counts.get(name, {})
            rendered = ", ".join(
                f"{state_names.get(state, state)}={count}" for state, count in sorted(entries.items())
            )
            parts.append(f"{name}[{rendered or 'none'}]")
        return "; ".join(parts)

    def write_group_log(self, filename: str, text: str) -> None:
        directory = self.out / "evidence" / self.current_group / "logs"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / filename).write_text(text, encoding="utf-8")

    def clear_shade(self) -> int:
        """Dismiss every notification already in the shade so only fixture posts are tested."""
        self.adb_quiet("shell", "cmd statusbar expand-notifications")
        time.sleep(1.2)
        xml = self.dump_xml()
        node = self.find_node(xml, desc="Clear all notifications.")
        if node is None:
            node = self.find_node(xml, text="Clear all")
        if node is not None:
            self.tap_node(node)
            time.sleep(1.0)
            xml2 = self.dump_xml()
            node2 = self.find_node(xml2, text="Clear all")
            if node2 is not None:
                self.tap_node(node2)
                time.sleep(1.0)
        self.adb_quiet("shell", "cmd statusbar collapse")
        time.sleep(0.5)
        remaining_text = self.adb_quiet("shell", "cmd notification list | wc -l").strip()
        remaining = int(remaining_text or "0") if remaining_text.isdigit() else -1
        self.log(f"shade cleared before group: {remaining} notification line(s) remain")
        return remaining

    def seed_coldwake_rule(self, token: str, name: str) -> str:
        """Seed an enabled deterministic text rule (body contains token -> Deliveries)."""
        delivery_id = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT id FROM categories WHERE tenant_id = '{TENANT}' AND slug = 'delivery' LIMIT 1;\n",
        ).strip()
        if not delivery_id:
            raise CheckFailure("Deliveries category not found before seeding a cold-wake rule")
        rule_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"orion-coldwake-rule:{token}"))
        plan = json.dumps(
            {
                "schemaVersion": 1,
                "compilerVersion": 1,
                "intent": f"body contains {token}",
                "deterministic": {"field": "body", "operator": "contains", "value": token},
            },
            separators=(",", ":"),
        )
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        time.sleep(0.5)
        self.write_app_sql(
            "files/SQLite/relay-local.db",
            "INSERT INTO filter_rules (tenant_id, id, series_id, version, name, intent, plan, enabled, "
            "category_id, compiler_version, created_at, supported_predicates, unsupported_clauses) VALUES "
            f"('{TENANT}', '{rule_id}', '{rule_id}', 1, '{name}', 'body contains {token}', "
            f"'{plan}', 1, '{delivery_id}', 1, '2027-01-02T01:50:00.000Z', '[]', '[]');\n",
        )
        return rule_id

    def wait_expo_waiting(self, target: int, timeout: float = 12.0) -> int:
        deadline = time.time() + timeout
        waiting = self.work_waiting("EXPO_BACKGROUND_WORKER")
        while time.time() < deadline and waiting != target:
            time.sleep(0.8)
            waiting = self.work_waiting("EXPO_BACKGROUND_WORKER")
        return waiting

    def stop_for_cold_wake(self) -> dict[str, str]:
        """Force-stop Relay, wait, and record that no Relay Activity is resumed."""
        before_pid = self.adb_quiet("shell", f"pidof {PACKAGE}").strip()
        self.adb_quiet("shell", f"am force-stop {PACKAGE}")
        time.sleep(2.0)
        after_pid = self.adb_quiet("shell", f"pidof {PACKAGE}").strip()
        top = self.adb_quiet(
            "shell", "dumpsys activity activities | grep -E 'topResumedActivity' | head -1"
        ).strip()
        activities = self.adb_quiet(
            "shell",
            "dumpsys activity activities | grep -E 'com.redsteadz.relay/.MainActivity' | head -5",
        ).strip()
        return {
            "pid_before": before_pid,
            "pid_after": after_pid,
            "top": top,
            "activities": activities,
        }

    def fixture_rule_row(self, archive_id: str) -> str:
        return self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT COALESCE(si.id, '') || '~' || COALESCE(c.filter_rule_id, '') || '~' || "
            "COALESCE(cat.slug, '') || '~' || COALESCE(c.method, '') || '~' || COALESCE(c.origin, '') "
            "FROM source_items si LEFT JOIN classifications c "
            "ON c.source_item_id = si.id AND c.superseded_at IS NULL "
            "LEFT JOIN categories cat ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            f"WHERE si.archive_id = '{archive_id}' AND si.application_id = '{FIXTURE_PACKAGE}' LIMIT 1;\n",
        ).strip()

    def wait_new_archive_rows(
        self, before: set[str], expected: int, timeout: float = 18.0, package: str | None = None
    ) -> list[dict[str, str]]:
        deadline = time.time() + timeout
        created: list[dict[str, str]] = []
        while time.time() < deadline:
            created = self.new_ids_for_app(before, package) if package else self.new_ids(before)
            if len(created) >= expected:
                break
            time.sleep(0.5)
        return created

    def wait_coldwake_filing(
        self, archive_ids: list[str], rule_id: str, timeout: float = 45.0
    ) -> dict:
        """Poll the local store for deterministic filing while never opening Relay."""
        deadline = time.time() + timeout
        timeline: list[str] = []
        max_expo_waiting = self.work_waiting("EXPO_BACKGROUND_WORKER")
        max_immediate_active = sum(
            count
            for state, count in self.work_counts().get("relay-immediate-capture-delivery", {}).items()
            if state in (0, 1, 4)
        )
        max_immediate_waiting = sum(
            count
            for state, count in self.work_counts().get("relay-immediate-capture-delivery", {}).items()
            if state in (0, 4)
        )
        top_values: set[str] = set()
        rows: dict[str, str] = {}
        while True:
            fixture_ids: list[str] = []
            if archive_ids:
                quoted = ",".join("'" + archive_id + "'" for archive_id in archive_ids)
                fixture_out = self.app_sql(
                    "files/SQLite/relay-local.db",
                    "SELECT archive_id FROM source_items WHERE application_id = "
                    f"'{FIXTURE_PACKAGE}' AND archive_id IN ({quoted});\n",
                )
                fixture_ids = [line.strip() for line in fixture_out.splitlines() if line.strip()]
            target_ids = fixture_ids or archive_ids
            counts = self.work_counts()
            expo_waiting = counts.get("EXPO_BACKGROUND_WORKER", {}).get(0, 0) + counts.get(
                "EXPO_BACKGROUND_WORKER", {}
            ).get(4, 0)
            max_expo_waiting = max(max_expo_waiting, expo_waiting)
            imm = counts.get("relay-immediate-capture-delivery", {})
            max_immediate_active = max(
                max_immediate_active, sum(c for s, c in imm.items() if s in (0, 1, 4))
            )
            max_immediate_waiting = max(
                max_immediate_waiting, sum(c for s, c in imm.items() if s in (0, 4))
            )
            rows = {archive_id: self.fixture_rule_row(archive_id) for archive_id in target_ids}
            top = self.adb_quiet(
                "shell", "dumpsys activity activities | grep -E 'topResumedActivity' | head -1"
            ).strip()
            top_values.add(top)
            line = (
                f"t={int(timeout - max(0.0, deadline - time.time()))}s "
                f"work={self.work_format(counts)} rows={rows} top={top}"
            )
            timeline.append(line)
            all_filed = bool(target_ids) and all(
                (row and row.split("~")[1] == rule_id and row.split("~")[2] == "delivery")
                for row in rows.values()
            )
            if all_filed or time.time() >= deadline:
                break
            time.sleep(1.5)
        return {
            "timeline": timeline,
            "rows": rows,
            "filed": bool(rows)
            and all(
                (row and row.split("~")[1] == rule_id and row.split("~")[2] == "delivery")
                for row in rows.values()
            ),
            "target_ids": list(rows),
            "max_expo_waiting": max_expo_waiting,
            "max_immediate_active": max_immediate_active,
            "max_immediate_waiting": max_immediate_waiting,
            "top_values": sorted(top_values),
            "final_work": self.work_format(),
        }

    def logcat_relay_headless(self) -> str:
        log = self.adb_quiet("logcat", "-d", "-v", "threadtime")
        interesting = ("BackgroundTask", "WM-", "ReactNativeJS", "RelayNotification", "AndroidRuntime", "FATAL")
        lines = [line for line in log.splitlines() if any(marker in line for marker in interesting)]
        return "\n".join(lines[-300:]) + "\n"

    def finish_coldwake_evidence(self, label: str, result: dict) -> None:
        self.write_group_log(f"{label}-timeline.txt", "\n".join(result["timeline"]) + "\n")
        self.write_group_log(f"{label}-work.txt", result["final_work"] + "\n")
        self.write_group_log(f"{label}-rows.txt", json.dumps(result["rows"], indent=2) + "\n")
        self.write_group_log(f"{label}-relay-log.txt", self.logcat_relay_headless())
        self.snapshot(f"{label}-evidence", include_full_logcat=True)

    def group_coldwake_registration(self) -> None:
        """Saving an enabled rule registers the background task; pausing and deleting unregister it."""
        self.clear_shade()
        self.launch_fresh_no_seed("coldwake-registration", local_pkt(2027, 1, 2, 7, 0))
        time.sleep(1.5)
        initial = self.work_waiting("EXPO_BACKGROUND_WORKER")
        self.require(
            initial == 0,
            "no background sorting task before any rule",
            f"EXPO_BACKGROUND_WORKER waiting={initial}; work={self.work_format()}",
        )
        rule_name = self.create_rule_builder(FIXTURE_LABEL, "A parcel delivery message", "Deliveries")
        self.dismiss_keyboard()
        saved_waiting = self.wait_expo_waiting(1, timeout=12)
        self.require(
            saved_waiting == 1,
            "rule save registers background sorting task",
            f"EXPO_BACKGROUND_WORKER waiting={saved_waiting} after saving enabled rule {rule_name!r}; work={self.work_format()}",
        )
        self.snapshot("coldwake-rule-saved-registered")
        edit = self.open_saved_rule(rule_name)
        if not self.tap_desc("Pause rule", edit):
            raise CheckFailure("Pause rule switch not found in saved rule editor")
        time.sleep(0.5)
        edit = self.dump_xml()
        if not self.tap_desc("Save", edit) and not self.tap_text("Save", edit):
            raise CheckFailure("Save button not found while pausing rule")
        paused_waiting = self.wait_expo_waiting(0, timeout=12)
        self.require(
            paused_waiting == 0,
            "rule pause unregisters background sorting task",
            f"EXPO_BACKGROUND_WORKER waiting={paused_waiting} after pausing {rule_name!r}; work={self.work_format()}",
        )
        self.snapshot("coldwake-rule-paused-unregistered")
        # Turn it back on and save: registration must come back.
        edit = self.open_saved_rule(rule_name)
        if not self.tap_desc("Turn rule on", edit):
            raise CheckFailure("Turn rule on switch not found in saved rule editor")
        time.sleep(0.5)
        edit = self.dump_xml()
        if not self.tap_desc("Save", edit) and not self.tap_text("Save", edit):
            raise CheckFailure("Save button not found while enabling rule")
        reenabled_waiting = self.wait_expo_waiting(1, timeout=12)
        self.require(
            reenabled_waiting == 1,
            "rule re-enable registers background sorting task",
            f"EXPO_BACKGROUND_WORKER waiting={reenabled_waiting} after re-enabling {rule_name!r}; work={self.work_format()}",
        )
        # Delete the rule through its editor menu: registration must be removed.
        edit = self.open_saved_rule(rule_name)
        if not self.tap_desc("Rule menu", edit):
            raise CheckFailure("Rule menu button not found in saved rule editor")
        menu = self.wait_until(
            lambda candidate: candidate if "Delete rule" in candidate else None, 8, overlay=False
        )
        if menu is None or not self.tap_desc("Delete rule", menu):
            raise CheckFailure("Delete rule menu item not found")
        confirm = self.wait_until(
            lambda candidate: candidate if "Delete this rule?" in candidate else None, 8, overlay=False
        )
        if confirm is None:
            raise CheckFailure("Delete rule confirmation sheet did not open")
        if not self.tap_text("Delete rule", confirm) and not self.tap_desc("Delete rule", confirm):
            raise CheckFailure("Delete rule confirm button not found")
        deleted_waiting = self.wait_expo_waiting(0, timeout=12)
        self.require(
            deleted_waiting == 0,
            "rule delete unregisters background sorting task",
            f"EXPO_BACKGROUND_WORKER waiting={deleted_waiting} after deleting {rule_name!r}; work={self.work_format()}",
        )
        self.snapshot("coldwake-rule-deleted-unregistered")

    def group_coldwake_fresh(self) -> None:
        """Process killed, text rule files a matching message with Relay never opened."""
        self.clear_shade()
        self.launch_fresh_no_seed("coldwake-fresh", local_pkt(2027, 1, 2, 7, 5))
        rule_id = self.seed_coldwake_rule("COLDWAKE", "Cold wake text rule")
        self.launch_direct()
        self._finish_launch_to_inbox()
        time.sleep(2.5)
        waiting = self.wait_expo_waiting(1, timeout=12)
        self.require(
            waiting == 1,
            "cold wake task registered after rule launch reconciliation",
            f"EXPO_BACKGROUND_WORKER waiting={waiting}; work={self.work_format()}",
        )
        kill = self.stop_for_cold_wake()
        self.require(
            kill["pid_before"] != kill["pid_after"]
            and "com.redsteadz.relay" not in kill["top"]
            and "com.redsteadz.relay/.MainActivity" not in kill["activities"],
            "app process killed with no Relay Activity",
            f"force-stop: pid {kill['pid_before']!r} -> {kill['pid_after']!r}; top={kill['top']!r}; activities={kill['activities']!r}",
        )
        before = {row["id"] for row in self.db_rows()}
        self.device("notify", "--id", "9401", "--title", "Cold wake probe", "--text", "COLDWAKE headless filing test")
        created = self.wait_new_archive_rows(before, 1, timeout=12)
        self.require(
            len(created) >= 1,
            "notification captured while Relay process was killed",
            f"new archive rows after post: {[row['id'] for row in created]}",
        )
        archive_ids = [row["id"] for row in created]
        result = self.wait_coldwake_filing(archive_ids, rule_id, timeout=45.0)
        self.finish_coldwake_evidence("coldwake-fresh", result)
        filed_row = next(iter(result["rows"].values()), "")
        self.check(
            result["filed"],
            "text rule files message without opening Relay",
            f"source_items+classification row={filed_row!r} rule={rule_id!r}; final work={result['final_work']}; "
            f"opened_relay_during_wait={[top for top in result['top_values'] if 'com.redsteadz.relay' in top]}",
        )
        self.check(
            not any("com.redsteadz.relay" in top for top in result["top_values"]),
            "Relay Activity never opened during cold wake",
            f"topResumedActivity values seen: {result['top_values']!r}",
        )
        self.check(
            result["max_expo_waiting"] <= 1,
            "at most one waiting EXPO_BACKGROUND_WORKER after single wake",
            f"max waiting EXPO_BACKGROUND_WORKER={result['max_expo_waiting']}; final work={result['final_work']}",
        )
        self.device("clear-notifications", timeout=30)

    def group_coldwake_airplane(self) -> None:
        """Same cold wake in airplane mode; a deterministic text rule must sort offline."""
        self.clear_shade()
        self.launch_fresh_no_seed("coldwake-airplane", local_pkt(2027, 1, 2, 7, 10))
        rule_id = self.seed_coldwake_rule("AIRWAKE", "Airplane cold wake rule")
        self.launch_direct()
        self._finish_launch_to_inbox()
        time.sleep(2.5)
        waiting = self.wait_expo_waiting(1, timeout=12)
        self.require(
            waiting == 1,
            "airplane test task registered",
            f"EXPO_BACKGROUND_WORKER waiting={waiting}; work={self.work_format()}",
        )
        try:
            self.device("airplane", "on")
            time.sleep(2.0)
            state = self.device("airplane", "status").strip()
            self.require(
                state == "1",
                "airplane mode on for cold wake",
                f"airplane_mode_on={state!r}",
            )
            kill = self.stop_for_cold_wake()
            self.require(
                kill["pid_before"] != kill["pid_after"]
                and "com.redsteadz.relay" not in kill["top"]
                and "com.redsteadz.relay/.MainActivity" not in kill["activities"],
                "app process killed in airplane mode",
                f"pid {kill['pid_before']!r} -> {kill['pid_after']!r}; top={kill['top']!r}",
            )
            before = {row["id"] for row in self.db_rows()}
            self.device("notify", "--id", "9411", "--title", "Airplane cold wake", "--text", "AIRWAKE offline filing test")
            created = self.wait_new_archive_rows(before, 1, timeout=12)
            self.require(
                len(created) >= 1,
                "notification captured in airplane mode while process killed",
                f"new archive rows: {[row['id'] for row in created]}",
            )
            archive_ids = [row["id"] for row in created]
            result = self.wait_coldwake_filing(archive_ids, rule_id, timeout=45.0)
            self.finish_coldwake_evidence("coldwake-airplane", result)
            filed_row = next(iter(result["rows"].values()), "")
            self.check(
                result["filed"],
                "text rule files message in airplane mode without opening Relay",
                f"airplane_mode_on={state}; row={filed_row!r} rule={rule_id!r}; work={result['final_work']}; "
                f"opened_relay_during_wait={[top for top in result['top_values'] if 'com.redsteadz.relay' in top]}",
            )
            self.check(
                not any("com.redsteadz.relay" in top for top in result["top_values"]),
                "Relay Activity never opened during airplane cold wake",
                f"topResumedActivity values seen: {result['top_values']!r}",
            )
        finally:
            self.device("airplane", "off")
            time.sleep(1.0)
            self.device("clear-notifications", timeout=30)

    def group_coldwake_burst(self) -> None:
        """Burst of 10 messages while closed: all captured, all filed, one waiting periodic worker."""
        self.clear_shade()
        self.launch_fresh_no_seed("coldwake-burst", local_pkt(2027, 1, 2, 7, 15))
        rule_id = self.seed_coldwake_rule("BURSTWAKE", "Burst cold wake rule")
        self.launch_direct()
        self._finish_launch_to_inbox()
        time.sleep(2.5)
        waiting = self.wait_expo_waiting(1, timeout=12)
        self.require(
            waiting == 1,
            "burst test task registered",
            f"EXPO_BACKGROUND_WORKER waiting={waiting}; work={self.work_format()}",
        )
        baseline_work = self.work_format()
        kill = self.stop_for_cold_wake()
        self.require(
            kill["pid_before"] != kill["pid_after"]
            and "com.redsteadz.relay" not in kill["top"]
            and "com.redsteadz.relay/.MainActivity" not in kill["activities"],
            "app process killed before burst",
            f"pid {kill['pid_before']!r} -> {kill['pid_after']!r}; top={kill['top']!r}",
        )
        before = {row["id"] for row in self.db_rows()}
        for index in range(10):
            self.device(
                "notify",
                "--id",
                str(9501 + index),
                "--title",
                f"Burst cold wake {index + 1}",
                "--text",
                f"BURSTWAKE burst message {index + 1}",
            )
        # Android adds its own auto group summary (group_summary=1) to a burst. Only the 10 real
        # fixture rows (group_summary=0) whose titles are "Burst cold wake 1".."10" are targets.
        expected_titles = [f"Burst cold wake {index + 1}" for index in range(10)]
        expected_set = set(expected_titles)
        deadline = time.time() + 30.0
        all_new: list[dict[str, str]] = []
        item_info: dict[str, dict[str, list[str]]] = {}
        targets: list[dict[str, str]] = []
        while time.time() < deadline:
            all_new = self.new_ids(before)
            item_info = self.archive_item_info([row["id"] for row in all_new])
            fixture_real: list[dict[str, str]] = []
            for row in all_new:
                info = item_info.get(row["id"], {"apps": [], "titles": []})
                if (
                    row["group_summary"] == "0"
                    and FIXTURE_PACKAGE in info["apps"]
                    and any(title in expected_set for title in info["titles"])
                ):
                    fixture_real.append(row)
            seen = {
                title
                for row in fixture_real
                for title in item_info.get(row["id"], {}).get("titles", [])
                if title in expected_set
            }
            if seen == expected_set:
                targets = fixture_real
                break
            time.sleep(0.5)
        new_row_log = []
        for row in all_new:
            info = item_info.get(row["id"], {"apps": [], "titles": []})
            new_row_log.append(
                {
                    "id": row["id"],
                    "title": "; ".join(info["titles"]),
                    "group_summary": row["group_summary"],
                    "apps": info["apps"],
                    "captured_at": row["captured_at"],
                    "kind": row["kind"],
                }
            )
        self.write_group_log(
            "coldwake-burst-new-rows.txt",
            "\n".join(json.dumps(entry, ensure_ascii=False) for entry in new_row_log) + "\n",
        )
        self.log(
            "burst new archive rows: "
            + " | ".join(
                f"id={entry['id']} title={entry['title']!r} group_summary={entry['group_summary']}"
                for entry in new_row_log
            )
        )
        target_titles = sorted(
            title
            for row in targets
            for title in item_info.get(row["id"], {}).get("titles", [])
            if title in expected_set
        )
        missing_titles = sorted(expected_set - set(target_titles))
        captured_ok = len(targets) == 10 and target_titles == sorted(expected_set)
        self.check(
            captured_ok,
            "burst of 10 real notifications captured while process killed",
            f"captured {len(targets)} of 10 real fixture rows (group_summary=0, titles 1..10); "
            f"missing={missing_titles}; new_rows={json.dumps(new_row_log, ensure_ascii=False)}",
        )
        archive_ids = [row["id"] for row in targets]
        result = self.wait_coldwake_filing(archive_ids, rule_id, timeout=45.0)
        result["timeline"].insert(0, f"work before burst: {baseline_work}")
        self.write_group_log(
            "coldwake-burst-targets.txt",
            "\n".join(
                json.dumps(
                    {
                        "id": row["id"],
                        "title": "; ".join(item_info.get(row["id"], {}).get("titles", [])),
                        "group_summary": row["group_summary"],
                        "filing": result["rows"].get(row["id"], ""),
                    },
                    ensure_ascii=False,
                )
                for row in targets
            )
            + "\n",
        )
        self.finish_coldwake_evidence("coldwake-burst", result)
        filed_count = sum(
            1
            for row in result["rows"].values()
            if row and row.split("~")[1] == rule_id and row.split("~")[2] == "delivery"
        )
        target_count = len(result.get("target_ids", []))
        filed_ok = captured_ok and filed_count == 10 and target_count == 10
        self.check(
            filed_ok,
            "burst of 10 real notifications all filed by text rule without opening Relay",
            f"filed {filed_count} of {target_count} real captured (expected 10, group_summary=0); "
            f"report={json.dumps(result['rows'])}; final work={result['final_work']}",
        )
        if not captured_ok or not filed_ok:
            self.keep_databases("coldwake-burst-failure")
        self.check(
            not any("com.redsteadz.relay" in top for top in result["top_values"]),
            "Relay Activity never opened during burst",
            f"topResumedActivity values seen: {result['top_values']!r}",
        )
        self.check(
            result["max_expo_waiting"] <= 1,
            "at most one waiting EXPO_BACKGROUND_WORKER during burst",
            f"max waiting EXPO_BACKGROUND_WORKER={result['max_expo_waiting']}; final work={result['final_work']}",
        )
        self.check(
            result["max_immediate_active"] <= 2 and result["max_immediate_waiting"] <= 1,
            "immediate requests stay at one running plus one waiting",
            f"max active immediate={result['max_immediate_active']}, max waiting immediate={result['max_immediate_waiting']}; final work={result['final_work']}",
        )
        self.device("clear-notifications", timeout=30)

    def group_coldwake_update_seed(self) -> None:
        """Seed the previous build with an enabled deterministic rule before the update."""
        self.clear_shade()
        self.launch_fresh_no_seed("coldwake-update-seed", local_pkt(2027, 1, 2, 7, 20))
        rule_id = self.seed_coldwake_rule("UPDATEWAKE", "Update cold wake rule")
        self.launch_direct()
        self._finish_launch_to_inbox()
        time.sleep(2.0)
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT id || '|' || enabled || '|' || plan FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND id = '{rule_id}';\n",
        ).strip()
        self.require(
            rule_row.startswith(rule_id + "|1|") and "UPDATEWAKE" in rule_row,
            "old build seeded with enabled update rule",
            f"rule row: {rule_row[:300]!r}; work={self.work_format()}",
        )
        archive_count = len(self.db_rows())
        ledger = {
            "rule_id": rule_id,
            "rule_row": rule_row,
            "archive_rows": archive_count,
            "work": self.work_format(),
        }
        (self.out / "update-seed-ledger.json").write_text(json.dumps(ledger, indent=2), encoding="utf-8")
        self.snapshot("coldwake-update-seeded-old-build")

    def group_coldwake_update_first_wake(self) -> None:
        """Update 2b97d85 -> new, post before first open: captured and kept, then filed on first open."""
        self.current_group = "coldwake-update-first-wake"
        self.log("=== group coldwake-update-first-wake ===")
        self.clear_shade()
        top = self.adb_quiet(
            "shell", "dumpsys activity activities | grep -E 'topResumedActivity' | head -1"
        ).strip()
        self.require(
            "com.redsteadz.relay" not in top,
            "updated app not opened before first wake",
            f"topResumedActivity before posting: {top!r}",
        )
        ledger_path = self.out / "update-seed-ledger.json"
        if not ledger_path.exists():
            # seed ledger may be in parent wrapper dir; look in sibling seed directory
            sibling = self.out.parent / "update-seed" / "update-seed-ledger.json"
            if sibling.exists():
                ledger_path = sibling
        if not ledger_path.exists():
            raise CheckFailure("update seed ledger not found")
        seed_ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        rule_id = seed_ledger["rule_id"]
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT id || '|' || enabled || '|' || plan FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND id = '{rule_id}';\n",
        ).strip()
        self.require(
            rule_row.startswith(rule_id + "|1|") and "UPDATEWAKE" in rule_row,
            "rule kept across update before first open",
            f"rule row after update: {rule_row[:300]!r}; work={self.work_format()}",
        )
        before = {row["id"] for row in self.db_rows()}
        self.device("notify", "--id", "9601", "--title", "Update cold wake", "--text", "UPDATEWAKE message before first open")
        created = self.wait_new_archive_rows(before, 1, timeout=12)
        self.require(
            len(created) >= 1,
            "notification captured after update before first open",
            f"new archive rows: {[row['id'] for row in created]}",
        )
        archive_ids = [row["id"] for row in created]
        # The one-time update limit is accepted: the new build has no headless consumer before
        # its first open. The message must still be captured and kept while Relay stays closed.
        time.sleep(8.0)
        present_closed = {row["id"] for row in self.db_rows()}
        missing_closed = [archive_id for archive_id in archive_ids if archive_id not in present_closed]
        self.require(
            not missing_closed,
            "message captured before first open is kept while Relay stays closed",
            f"captured {archive_ids}; missing after 8s closed: {missing_closed}; work={self.work_format()}",
        )
        pre_open = self.fixture_rule_row(archive_ids[0])
        pre_open_filed = bool(pre_open) and pre_open.split("~")[1] == rule_id and pre_open.split("~")[2] == "delivery"
        self.log(
            f"before first open: captured kept, classification row={pre_open!r} filed={pre_open_filed}; "
            f"work={self.work_format()}"
        )
        # First open with no other action: launch normally and stop at Inbox. The kept capture
        # must then be derived and filed by the seeded rule.
        self.launch_direct()
        self._finish_launch_to_inbox()
        result = self.wait_coldwake_filing(archive_ids, rule_id, timeout=45.0)
        self.finish_coldwake_evidence("coldwake-update-first-wake", result)
        filed_row = next(iter(result["rows"].values()), "")
        self.check(
            result["filed"],
            "message captured before first open is filed after first open without other action",
            f"row={filed_row!r} rule={rule_id!r}; pre_open_row={pre_open!r}; "
            f"work={result['final_work']}",
        )
        present_open = {row["id"] for row in self.db_rows()}
        missing_open = [archive_id for archive_id in archive_ids if archive_id not in present_open]
        self.check(
            not missing_open,
            "message captured before first open is not lost after first open",
            f"captured {archive_ids}; missing after first open: {missing_open}",
        )
        inbox = self.wait_for_inbox_text("UPDATEWAKE message before first open", timeout=15) or self.dump_xml()
        self.check(
            "UPDATEWAKE message before first open" in inbox,
            "Inbox shows message captured before first open after update",
            f"Inbox contains the update-stage message text: "
            f"{'UPDATEWAKE message before first open' in inbox}",
        )
        self.device("clear-notifications", timeout=30)

    def group_coldwake_update_registered_seed(self) -> None:
        """Seed cc6c00d, open with an enabled rule so the background task is registered."""
        self.clear_shade()
        self.launch_fresh_no_seed("coldwake-update-registered-seed", local_pkt(2027, 1, 2, 7, 25))
        rule_id = self.seed_coldwake_rule("REGWAKE", "Update registered cold wake rule")
        self.launch_direct()
        self._finish_launch_to_inbox()
        time.sleep(2.5)
        waiting = self.wait_expo_waiting(1, timeout=12)
        self.require(
            waiting == 1,
            "old build task registered after opening with enabled rule",
            f"EXPO_BACKGROUND_WORKER waiting={waiting}; work={self.work_format()}",
        )
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT id || '|' || enabled || '|' || plan FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND id = '{rule_id}';\n",
        ).strip()
        self.require(
            rule_row.startswith(rule_id + "|1|") and "REGWAKE" in rule_row,
            "registered seed has enabled update rule",
            f"rule row: {rule_row[:300]!r}; work={self.work_format()}",
        )
        ledger = {
            "rule_id": rule_id,
            "rule_row": rule_row,
            "archive_rows": len(self.db_rows()),
            "work": self.work_format(),
        }
        (self.out / "update-registered-ledger.json").write_text(json.dumps(ledger, indent=2), encoding="utf-8")
        self.snapshot("coldwake-update-registered-seeded-old-build")

    def group_coldwake_update_registered(self) -> None:
        """Update cc6c00d with task registered; do not open, kill, post: must file headless."""
        self.current_group = "coldwake-update-registered"
        self.log("=== group coldwake-update-registered ===")
        self.clear_shade()
        top = self.adb_quiet(
            "shell", "dumpsys activity activities | grep -E 'topResumedActivity' | head -1"
        ).strip()
        self.require(
            "com.redsteadz.relay" not in top,
            "updated app not opened after registered update",
            f"topResumedActivity before posting: {top!r}",
        )
        ledger_path = self.out / "update-registered-ledger.json"
        if not ledger_path.exists():
            sibling = self.out.parent / "update-registered-seed" / "update-registered-ledger.json"
            if sibling.exists():
                ledger_path = sibling
        if not ledger_path.exists():
            raise CheckFailure("update registered seed ledger not found")
        seed_ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        rule_id = seed_ledger["rule_id"]
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT id || '|' || enabled || '|' || plan FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND id = '{rule_id}';\n",
        ).strip()
        self.require(
            rule_row.startswith(rule_id + "|1|") and "REGWAKE" in rule_row,
            "registered rule kept across update before first open",
            f"rule row after update: {rule_row[:300]!r}; work={self.work_format()}",
        )
        waiting_before = self.wait_expo_waiting(1, timeout=12)
        self.check(
            waiting_before == 1,
            "registered task remains waiting after update before first open",
            f"EXPO_BACKGROUND_WORKER waiting={waiting_before}; work={self.work_format()}",
        )
        kill = self.stop_for_cold_wake()
        self.require(
            kill["pid_before"] != kill["pid_after"]
            and "com.redsteadz.relay" not in kill["top"]
            and "com.redsteadz.relay/.MainActivity" not in kill["activities"],
            "updated app process killed with no Relay Activity before registered wake",
            f"force-stop: pid {kill['pid_before']!r} -> {kill['pid_after']!r}; top={kill['top']!r}; activities={kill['activities']!r}",
        )
        before = {row["id"] for row in self.db_rows()}
        self.device(
            "notify",
            "--id",
            "9651",
            "--title",
            "Registered update cold wake",
            "--text",
            "REGWAKE message after registered update",
        )
        created = self.wait_new_archive_rows(before, 1, timeout=12)
        self.require(
            len(created) >= 1,
            "notification captured after registered update without opening Relay",
            f"new archive rows after post: {[row['id'] for row in created]}",
        )
        archive_ids = [row["id"] for row in created]
        result = self.wait_coldwake_filing(archive_ids, rule_id, timeout=45.0)
        self.finish_coldwake_evidence("coldwake-update-registered", result)
        filed_row = next(iter(result["rows"].values()), "")
        self.check(
            result["filed"],
            "registered update then message before first open is filed headless",
            f"row={filed_row!r} rule={rule_id!r}; final work={result['final_work']}; "
            f"opened_relay_during_wait={[top for top in result['top_values'] if 'com.redsteadz.relay' in top]}",
        )
        self.check(
            not any("com.redsteadz.relay" in t for t in result["top_values"]),
            "updated Relay Activity never opened during registered cold wake",
            f"topResumedActivity values seen: {result['top_values']!r}",
        )
        self.device("clear-notifications", timeout=30)

    def group_coldwake_rollback(self) -> None:
        """Rollback build opens, keeps seeded rule and captures, and drops the background task."""
        self.current_group = "coldwake-rollback"
        self.log("=== group coldwake-rollback ===")
        self.clear_shade()
        self.resume_session("coldwake-rollback", local_pkt(2027, 1, 2, 7, 30))
        time.sleep(2.0)
        ledger = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT id || '|' || enabled || '|' || name FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND intent LIKE '%UPDATEWAKE%' ORDER BY created_at DESC LIMIT 1;\n",
        ).strip()
        self.require(
            ledger.endswith("|1|Update cold wake rule"),
            "rollback build keeps seeded rule",
            f"rule after rollback: {ledger!r}",
        )
        archive_count = len(self.db_rows())
        self.require(
            archive_count >= 1,
            "rollback build keeps archived captures",
            f"capture_archive rows after rollback: {archive_count}",
        )
        inbox = self.wait_for_inbox_text("UPDATEWAKE message before first open", timeout=15) or self.dump_xml()
        self.check(
            "UPDATEWAKE message before first open" in inbox,
            "rolled back Inbox shows message captured before first open",
            f"Inbox contains the update-stage message text: {'UPDATEWAKE message before first open' in inbox}",
        )
        cancelled = self.wait_expo_waiting(0, timeout=12)
        self.require(
            cancelled == 0,
            "rollback launch unregisters background sorting task",
            f"EXPO_BACKGROUND_WORKER waiting={cancelled}; work={self.work_format()}",
        )
        self.snapshot("coldwake-rollback-opened")

    def run(self, groups: list[str]) -> int:
        mapping = {
            "titles": self.group_titles,
            "longtext": self.group_longtext,
            "repeats": self.group_repeats,
            "midnight": self.group_midnight,
            "page": self.group_page,
            "mixedtags": self.group_mixed_tags,
            "unknown": self.group_unknown,
            "message-screen": self.group_message_screen,
            "settings-dark": self.group_settings_dark,
            "settings-capture": self.group_settings_capture,
            "settings-onboarding": self.group_settings_onboarding,
            "timing-seed": self.group_timing_seed,
            "delete-all": self.group_delete_all,
            "tab-probe": self.group_tab_probe,
            "today-probe": self.group_today_probe,
            "downgrade-check": self.group_downgrade_check,
            "category-seed": self.group_category_seed,
            "category-update": self.group_category_update,
            "update-seed": self.group_update_seed,
            "phone-update": self.group_phone_update,
            "saving-notice": self.group_saving_notice,
            "filing-rules": self.group_filing_rules,
            "category-screen": self.group_category_screen,
            "allapps-fresh": self.group_allapps_fresh,
            "allapps-old-seed": self.group_allapps_old_seed,
            "allapps-upgrade": self.group_allapps_upgrade,
            "allapps-features": self.group_allapps_features,
            "allapps-paused-seed": self.group_allapps_paused_seed,
            "allapps-paused-upgrade": self.group_allapps_paused_upgrade,
            "allapps-rollback": self.group_allapps_rollback,
            "allapps-login-code": self.group_allapps_login_code,
            "coldwake-registration": self.group_coldwake_registration,
            "coldwake-fresh": self.group_coldwake_fresh,
            "coldwake-airplane": self.group_coldwake_airplane,
            "coldwake-burst": self.group_coldwake_burst,
            "coldwake-update-seed": self.group_coldwake_update_seed,
            "coldwake-update-first-wake": self.group_coldwake_update_first_wake,
            "coldwake-update-registered-seed": self.group_coldwake_update_registered_seed,
            "coldwake-update-registered": self.group_coldwake_update_registered,
            "coldwake-rollback": self.group_coldwake_rollback,
        }
        for name in groups:
            self.run_group(name, mapping[name])
        summary = (
            f"summary: {len(self.lines) - len(self.failures)} log lines, "
            f"{len(self.failures)} failure(s), {len(self.crashes)} crash(es)"
        )
        result = "pass" if not self.failures else "fail"
        self.log(summary)
        for failure in self.failures:
            self.log(f"FAILED {failure}")
        (self.out / "RESULT").write_text(
            f"RESULT {result}\n" + ("\n".join(self.failures) + "\n" if self.failures else ""),
            encoding="utf-8",
        )
        if self.crashes:
            (self.out / "CRASHES").write_text("\n".join(self.crashes) + "\n", encoding="utf-8")
        return 0 if not self.failures else 1


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--device-sh", required=True)
    parser.add_argument(
        "--groups",
        default="titles,longtext,repeats,mixedtags,midnight,page,unknown",
        help="comma-separated groups to run",
    )
    parser.add_argument(
        "--bundled",
        action="store_true",
        help="launch the installed APK directly instead of through a development-client Metro URL",
    )
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    checks = out / "checks.log"
    if checks.exists():
        checks.unlink()
    runner = InboxRunner(out, Path(args.device_sh), bundled=args.bundled)
    groups = [part.strip() for part in args.groups.split(",") if part.strip()]
    return runner.run(groups)


if __name__ == "__main__":
    sys.exit(main())
