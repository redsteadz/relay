#!/usr/bin/env python3
"""Forced-Doze timing through a real model rule on the Relay emulator (cc6a730+).

Assumes inbox-check.py --groups timing-seed has installed Relay and the fixture app, and
model-check.py --groups model-timing-setup has configured Jev via OpenRouter and saved the
fixture-app model rule "A parcel delivery message" -> Deliveries. For each permission (off then
on) the script forces Relay stopped, turns the screen off, forces Doze IDLE, unplugs the battery,
posts five made-up parcel messages from the fixture app, and measures arrival to the semantic
classification. Battery power state is logged per message and the battery is reset afterwards.
No API key is read, typed or logged by this script.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SOT = load_module("screen_off_timing", "screen-off-timing.py")
INBOX = load_module("inbox_check", "inbox-check.py")

PACKAGE = INBOX.PACKAGE
FIXTURE_PACKAGE = INBOX.FIXTURE_PACKAGE
TENANT = INBOX.TENANT
RULE_NAME = "A parcel delivery message"
MESSAGES = [
    "Your parcel is out for delivery today.",
    "The courier will deliver your parcel this afternoon.",
    "Your package is arriving today between two and four.",
    "Delivery update: your parcel is with the courier now.",
    "Your parcel has been handed to the courier for delivery.",
]


class ModelTiming:
    def __init__(self, args):
        self.args = args
        self.t = SOT.Timing(args)
        self.out = self.t.out
        self.d = self.t.d
        self.device_sh = str(HERE / "device.sh")
        self.records: list[dict] = []
        self.failures: list[str] = []
        self.base_id = 70000 + (int(time.time() * 1000) % 200000)
        self.seq = 0
        self.tag = self.t.letters(int(time.time()) % 100000)
        self.rule_id = ""

    def log(self, message: str) -> None:
        self.t.log(message)

    def device(self, *args: str, timeout: int = 90) -> str:
        result = subprocess.run(
            ["bash", self.device_sh, *args],
            text=True,
            capture_output=True,
            timeout=timeout,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"device.sh {' '.join(args)} failed: {result.stderr.strip() or result.stdout.strip()}"
            )
        return result.stdout

    def db(self, sql: str) -> str:
        return self.d.sql("files/SQLite/relay-local.db", sql).strip()

    def preconditions(self) -> None:
        self.d.sh(f"pm grant {FIXTURE_PACKAGE} android.permission.POST_NOTIFICATIONS >/dev/null 2>&1")
        if "package:" not in self.d.sh_q(f"pm path {FIXTURE_PACKAGE}"):
            raise RuntimeError("notification fixture is not installed")
        if "package:" not in self.d.sh_q(f"pm path {PACKAGE}"):
            raise RuntimeError("Relay is not installed")
        self.rule_id = self.db(
            "SELECT id FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND name = '{RULE_NAME}' AND enabled = 1 "
            "ORDER BY version DESC, rowid DESC LIMIT 1;"
        )
        if not self.rule_id:
            raise RuntimeError(f"model rule {RULE_NAME!r} is missing; run model-timing-setup first")
        self.t.original_stay_on = self.d.sh_q("settings get global stay_on_while_plugged_in")
        self.t.original_exempt = self.t.battery_exempt()
        self.d.sh("settings put global stay_on_while_plugged_in 0 >/dev/null 2>&1")
        self.t.screen_on()
        self.t.battery_unplug()
        battery = self.t.battery_state()
        if not self.t.battery_unplugged(battery):
            raise RuntimeError(
                f"battery did not unplug before model timing: {self.t.battery_power_summary(battery)}"
            )
        self.log(
            f"preconditions: rule={self.rule_id}; stay_on_was={self.t.original_stay_on}; "
            f"battery unplugged {self.t.battery_power_summary(battery)}"
        )

    def wait_item(self, title: str, timeout: float) -> dict[str, str] | None:
        escaped = title.replace("'", "''")
        sql = (
            "SELECT COALESCE(archive_id,'') || '~' || COALESCE(id,'') || '~' || "
            "COALESCE(occurred_at,'') || '~' || COALESCE(captured_at,'') || '~' || "
            "COALESCE(created_at,'') FROM source_items "
            f"WHERE tenant_id = '{TENANT}' AND application_id = '{FIXTURE_PACKAGE}' "
            f"AND subject = '{escaped}' ORDER BY created_at DESC LIMIT 1;"
        )
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            row = self.db(sql)
            if row:
                parts = (row + "~~~~").split("~")[:5]
                return {
                    "archive_id": parts[0],
                    "source_id": parts[1],
                    "occurred_at": parts[2],
                    "captured_at": parts[3],
                    "item_created_at": parts[4],
                }
            time.sleep(0.25)
        return None

    def wait_classification(self, archive_id: str, timeout: float) -> dict[str, str] | None:
        escaped = archive_id.replace("'", "''")
        sql = (
            "SELECT COALESCE(c.filter_rule_id,'') || '~' || COALESCE(cat.slug,'') || '~' || "
            "COALESCE(c.method,'') || '~' || COALESCE(c.origin,'') || '~' || "
            "COALESCE(c.model,'') || '~' || COALESCE(c.created_at,'') || '~' || "
            "COALESCE(c.confidence,'') "
            "FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{escaped}' AND c.superseded_at IS NULL "
            "ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1;"
        )
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            row = self.db(sql)
            if row:
                parts = (row + "~~~~~~").split("~")[:7]
                meta = {
                    "filter_rule_id": parts[0],
                    "category_slug": parts[1],
                    "method": parts[2],
                    "origin": parts[3],
                    "model": parts[4],
                    "classification_created_at": parts[5],
                    "confidence": parts[6],
                }
                if meta["method"] == "semantic":
                    return meta
            time.sleep(0.25)
        return None

    def run_case(self, permission: str) -> None:
        case = f"doze-model-{permission}"
        self.log(f"=== case {case}: forced Doze, real model rule, permission={permission} ===")
        self.t.unforce_idle()
        self.t.set_bucket("active")
        self.t.set_battery_exempt(permission == "on")
        self.t.screen_off()
        self.t.set_bucket("active")
        self.t.force_idle()
        battery = self.t.battery_state()
        state_info = {
            "group": "case-start",
            "case": case,
            "permission": permission,
            "battery_exempt": self.t.battery_exempt(),
            "bucket": self.t.standby_bucket(),
            "doze": self.t.doze_state(),
            "screen": self.t.screen_state(),
            "battery_power_state": self.t.battery_power_summary(battery),
            "battery": battery,
            "rule_id": self.rule_id,
        }
        self.log(f"case {case} state: {state_info}")
        if state_info["screen"] != "Asleep":
            raise RuntimeError(f"screen did not stay off for {case}: {state_info}")
        if "IDLE" not in state_info["doze"]:
            raise RuntimeError(f"Doze did not reach IDLE for {case}: {state_info}")
        if not self.t.battery_unplugged(battery):
            raise RuntimeError(f"battery is powered for {case}: {state_info['battery_power_state']}")
        if (permission == "on") != state_info["battery_exempt"]:
            raise RuntimeError(f"battery exemption mismatch for {case}: {state_info}")
        self.records.append(state_info)

        for i in range(1, self.args.messages + 1):
            if self.t.screen_state() != "Asleep":
                self.t.screen_off()
            pid, top = self.t.stop_relay()
            if "IDLE" not in self.t.doze_state():
                self.t.force_idle()
            bucket_before = self.t.standby_bucket()
            doze_before = self.t.doze_state()
            screen_before = self.t.screen_state()
            battery_before = self.t.battery_state()
            if not self.t.battery_unplugged(battery_before):
                raise RuntimeError(
                    f"battery became powered before {case} rep {i}: "
                    f"{self.t.battery_power_summary(battery_before)}"
                )
            self.device("clear-notifications", timeout=30)
            nid = self.base_id + self.seq + 1
            self.seq += 1
            word = self.t.letters(self.seq)
            title = f"Parcel delivery update {self.tag} {word}"
            text = f"{MESSAGES[(self.seq - 1) % len(MESSAGES)]} Order {self.tag}{word}."
            post_before = int(self.d.sh_q("date +%s%3N") or "0")
            self.device(
                "notify",
                "--id",
                str(nid),
                "--title",
                title,
                "--text",
                text,
                "--sender",
                "Parcel Shop",
            )
            post_after = int(self.d.sh_q("date +%s%3N") or "0")
            rec: dict = {
                "group": "message",
                "case": case,
                "permission": permission,
                "rep": i,
                "id": nid,
                "title": title,
                "text": text,
                "post_before_wall_ms": post_before,
                "post_after_wall_ms": post_after,
                "relay_pid_before": pid,
                "relay_top_before": top,
                "bucket_before_post": bucket_before,
                "doze_before_post": doze_before,
                "screen_before_post": screen_before,
                "battery_power_state": self.t.battery_power_summary(battery_before),
                "battery": battery_before,
                "filed": False,
            }
            item = self.wait_item(title, timeout=min(self.args.timeout, 20.0))
            if item is not None:
                rec.update(item)
                occurred_ms = SOT.parse_iso_ms(item.get("occurred_at", ""))
                captured_ms = SOT.parse_iso_ms(item.get("captured_at", ""))
                if occurred_ms is not None and captured_ms is not None:
                    rec["arrival_to_captured_ms"] = captured_ms - occurred_ms
                meta = self.wait_classification(item["archive_id"], timeout=self.args.timeout)
            else:
                meta = None
            if meta is not None:
                rec.update(meta)
                class_ms = SOT.parse_iso_ms(meta.get("classification_created_at", ""))
                occurred_ms = SOT.parse_iso_ms(rec.get("occurred_at", ""))
                if occurred_ms is not None and class_ms is not None:
                    rec["arrival_to_sorted_ms"] = class_ms - occurred_ms
                rec["filed"] = (
                    meta.get("filter_rule_id") == self.rule_id
                    and meta.get("category_slug") == "delivery"
                    and meta.get("method") == "semantic"
                )
            rec["bucket_now"] = self.t.standby_bucket()
            rec["doze_now"] = self.t.doze_state()
            rec["screen_now"] = self.t.screen_state()
            self.records.append(rec)
            self.log(
                f"{case} {i}/{self.args.messages}: filed={rec['filed']} "
                f"method={rec.get('method')} category={rec.get('category_slug')} "
                f"arrival_to_sorted_ms={rec.get('arrival_to_sorted_ms')} "
                f"arrival_to_captured_ms={rec.get('arrival_to_captured_ms')} "
                f"power={rec['battery_power_state']} "
                f"relay_pid_before={pid!r} top_ok={'redsteadz.relay' not in top}"
            )
            if not rec["filed"]:
                self.failures.append(f"{case} rep {i} was not filed by the model rule: {rec}")
            self.device("clear-notifications", timeout=30)
            time.sleep(0.3)
        self.log(f"case {case} done")

    def write_outputs(self) -> None:
        payload = {
            "started": datetime.now(timezone.utc).isoformat(),
            "serial": self.args.serial,
            "messages_per_permission": self.args.messages,
            "timeout_s": self.args.timeout,
            "rule_id": self.rule_id,
            "rule_name": RULE_NAME,
            "records": self.records,
            "failures": self.failures,
        }
        (self.out / "results.json").write_text(json.dumps(payload, indent=2) + "\n")
        lines = [
            "# Forced-Doze timing through a real model rule (Relay closed)",
            "",
            f"Device: {self.args.serial}. Messages per permission: {self.args.messages}. "
            f"Per-message wait timeout: {self.args.timeout} s. Rule {RULE_NAME!r} ({self.rule_id}) "
            "bound to the fixture app, model Jev via OpenRouter. Battery unplugged for the whole "
            "run (`dumpsys battery unplug`) and reset afterwards; power state is logged for every "
            "message in results.json.",
            "",
        ]
        for permission in ("off", "on"):
            case = f"doze-model-{permission}"
            rows = [
                r for r in self.records if r.get("group") == "message" and r.get("case") == case
            ]
            start = next(
                (r for r in self.records if r.get("group") == "case-start" and r.get("case") == case),
                {},
            )
            filed = [r for r in rows if r.get("filed")]
            vals = [r["arrival_to_sorted_ms"] for r in rows if r.get("arrival_to_sorted_ms") is not None]
            captured_vals = [r["arrival_to_captured_ms"] for r in rows if r.get("arrival_to_captured_ms") is not None]
            lines.append(f"## {case}")
            lines.append("")
            lines.append(
                f"- Setup: permission={permission} exempt={start.get('battery_exempt')} "
                f"bucket={start.get('bucket')!r} doze={start.get('doze')!r} screen={start.get('screen')} "
                f"power={start.get('battery_power_state')}"
            )
            lines.append(f"- Filed by model rule into Deliveries: {len(filed)}/{len(rows)}")
            if vals:
                lines.append(
                    f"- Arrival->sorted: min={min(vals)} ms median={statistics.median(vals)} ms "
                    f"mean={sum(vals)/len(vals):.1f} ms worst={max(vals)} ms"
                )
            if captured_vals:
                lines.append(
                    f"- Arrival->captured: min={min(captured_vals)} ms "
                    f"median={statistics.median(captured_vals)} ms worst={max(captured_vals)} ms"
                )
            methods = sorted({str(r.get("method")) for r in rows})
            cats = sorted({str(r.get("category_slug")) for r in rows})
            lines.append(f"- Methods: {methods}; categories: {cats}")
            if any(not r.get("filed") for r in rows):
                lines.append(
                    "- Not filed: " + ", ".join(f"rep {r['rep']}" for r in rows if not r.get("filed"))
                )
            lines.append("")
        status = "pass" if not self.failures and all(
            r.get("filed") for r in self.records if r.get("group") == "message"
        ) else "fail"
        lines.append(f"Status: **{status}**")
        lines.append("")
        (self.out / "SUMMARY.md").write_text("\n".join(lines) + "\n")
        (self.out / "RESULT").write_text(
            f"RESULT {status}\n" + ("\n".join(self.failures) + "\n" if self.failures else "")
        )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--serial", default="emulator-5554")
    parser.add_argument("--out", required=True)
    parser.add_argument("--messages", type=int, default=5)
    parser.add_argument("--timeout", type=float, default=90)
    args = parser.parse_args(argv)
    timing = ModelTiming(args)
    try:
        timing.preconditions()
        for permission in ("off", "on"):
            timing.run_case(permission)
    except Exception as error:  # noqa: BLE001 - always restore and write evidence
        timing.failures.append(f"harness error: {error!r}")
        timing.log(f"FAIL model timing: {error!r}")
    finally:
        timing.t.restore()
        timing.write_outputs()
        timing.t.log_file.close()
    return 0 if not timing.failures else 1


if __name__ == "__main__":
    sys.exit(main())
