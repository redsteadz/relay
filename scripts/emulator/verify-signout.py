#!/usr/bin/env python3
"""Verify a sign-out after an upgrade leaves every local message row untouched."""
import argparse
import json
import sqlite3
from pathlib import Path

TABLES = {
    "relay-capture.db": [
        "capture_queue",
        "capture_content",
        "silence_outcome",
        "capture_archive",
        "silence_outcome_history",
    ],
    "relay-local.db": [
        "source_items",
        "source_facts",
        "relay_events",
        "classifications",
        "categories",
        "filter_rules",
        "hidden_inbox_events",
        "ai_disclosures",
    ],
}


def rows(path, table):
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        exists = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
        ).fetchone()
        if exists is None:
            return None
        return sorted(connection.execute(f"SELECT * FROM {table}").fetchall(), key=repr)
    finally:
        connection.close()


def table_count(path, table):
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    finally:
        connection.close()


def archive_ids(path):
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return {
            row[0]: row[1]
            for row in connection.execute(
                "SELECT envelope_id, completeness FROM capture_archive"
            )
        }
    finally:
        connection.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", required=True)
    parser.add_argument("--after", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--new-capture-id", default="")
    args = parser.parse_args()

    before = Path(args.before)
    after = Path(args.after)
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    failures = 0
    passed = 0

    for database, tables in TABLES.items():
        for table in tables:
            left = rows(before / database, table)
            right = rows(after / database, table)
            if left is None or right is None:
                print(f"FAIL {database}:{table} missing before or after sign-out")
                failures += 1
                continue
            if left == right:
                print(f"PASS {database}:{table} unchanged across sign-out ({len(right)} rows)")
                passed += 1
            else:
                print(
                    f"FAIL {database}:{table} changed across sign-out "
                    f"({len(left)} -> {len(right)} rows)"
                )
                failures += 1

    archive_after = archive_ids(after / "relay-capture.db")
    expected_ids = [capture["id"] for capture in manifest["captures"]]
    if args.new_capture_id:
        expected_ids.append(args.new_capture_id)
    for capture_id in expected_ids:
        if capture_id in archive_after:
            print(f"PASS capture {capture_id} still in capture_archive ({archive_after[capture_id]})")
            passed += 1
        else:
            print(f"FAIL capture {capture_id} missing from capture_archive after sign-out")
            failures += 1

    expected_quiet = manifest.get("quiet_outcome_count", 0)
    history = table_count(after / "relay-capture.db", "silence_outcome_history")
    if history == expected_quiet:
        print(f"PASS quiet history still has {history}/{expected_quiet} rows")
        passed += 1
    else:
        print(f"FAIL quiet history has {history}/{expected_quiet} rows")
        failures += 1

    print(f"summary: {passed} pass, 0 warn, {failures} fail")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
