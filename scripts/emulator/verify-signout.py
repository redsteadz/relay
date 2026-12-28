#!/usr/bin/env python3
"""Verify a sign-out after an upgrade leaves every local message row untouched."""
import argparse
import json
import re
import sqlite3
import xml.etree.ElementTree as ET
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


def prefs_values(directory):
    """Read the string values in a SharedPreferences XML file."""
    path = Path(directory) / "SecureStore.xml"
    if not path.exists():
        return {}
    try:
        root = ET.fromstring(path.read_text(encoding="utf-8"))
    except (ET.ParseError, UnicodeDecodeError):
        return {}
    values = {}
    for child in root:
        name = child.attrib.get("name")
        if name:
            values[name] = (child.text or "").strip()
    return values


def session_key_names(values, fragment):
    return [
        name
        for name, value in values.items()
        if value and (name == fragment or name.endswith(f"-{fragment}"))
    ]


def ui_texts(path):
    try:
        root = ET.fromstring(Path(path).read_text(encoding="utf-8"))
    except (OSError, ET.ParseError, UnicodeDecodeError):
        return []
    texts = []
    for node in root.iter("node"):
        for attr in ("text", "content-desc"):
            value = node.attrib.get(attr)
            if value:
                texts.append(value)
    return texts


def check_signed_out(args):
    passed = 0
    failures = 0

    before_keys = session_key_names(
        prefs_values(args.before_prefs), args.session_key
    )
    if before_keys:
        print(f"PASS session key present before sign-out ({args.session_key})")
        passed += 1
    else:
        print(f"FAIL session key {args.session_key} not present before sign-out")
        failures += 1

    after_values = prefs_values(args.after_prefs)
    after_keys = session_key_names(after_values, args.session_key)
    if not after_keys:
        print(f"PASS session key removed after sign-out ({args.session_key})")
        passed += 1
    else:
        print(
            "FAIL session key still present after sign-out: "
            + ", ".join(sorted(after_keys))
        )
        failures += 1

    logout = re.search(
        r"^POST /auth/v1/logout\?scope=local -> .* 204",
        Path(args.mock_log).read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    token = re.search(
        r"^POST /auth/v1/token\?grant_type=pkce -> .* 200",
        Path(args.mock_log).read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    if token:
        print("PASS synthetic sign-in exchanged a PKCE session")
        passed += 1
    else:
        print("FAIL synthetic sign-in never exchanged a PKCE session")
        failures += 1
    if logout:
        print("PASS synthetic account logout returned 204")
        passed += 1
    else:
        print("FAIL synthetic account logout was not recorded")
        failures += 1

    texts = ui_texts(args.after_ui)
    if any("Sign in to manage categories" in text for text in texts):
        print("PASS Settings shows the signed-out state (Sign in to manage categories)")
        passed += 1
    else:
        print("FAIL Settings does not show the signed-out state after sign-out")
        failures += 1
    if not any(text.strip() == "Sign out" for text in texts):
        print("PASS Settings no longer offers Sign out")
        passed += 1
    else:
        print("FAIL Settings still offers Sign out after sign-out")
        failures += 1

    return passed, failures


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", required=True)
    parser.add_argument("--after", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--new-capture-id", default="")
    parser.add_argument("--before-prefs", required=True)
    parser.add_argument("--after-prefs", required=True)
    parser.add_argument("--after-ui", required=True)
    parser.add_argument("--mock-log", required=True)
    parser.add_argument("--session-key", default="sb-127-auth-token")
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

    signed_out_passed, signed_out_failures = check_signed_out(args)
    passed += signed_out_passed
    failures += signed_out_failures

    print(f"summary: {passed} pass, 0 warn, {failures} fail")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
