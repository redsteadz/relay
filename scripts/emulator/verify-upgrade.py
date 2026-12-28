#!/usr/bin/env python3
"""Verify a Relay archive-migration upgrade from database snapshots.

Used by scripts/emulator/upgrade-check.sh. The verifier is deliberately independent of the new
archive table names: it compares schemas before and after the upgrade, then requires every seeded
capture id to exist in a table that did not exist before, with no duplicate rows per table. That
keeps the check useful while slice 1 is still moving, and catches a migration that leaves old rows
in place without copying them.

Exit status 0 means every required check passed.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import sqlite3
import sys
from collections import defaultdict


OLD_TABLES = {
    "capture_queue",
    "capture_content",
    "silence_outcome",
    "source_items",
    "source_facts",
    "relay_events",
    "classifications",
    "categories",
    "filter_rules",
    "hidden_inbox_events",
    "ai_disclosures",
}


def load_snapshot(directory: str) -> dict[str, sqlite3.Connection]:
    databases: dict[str, sqlite3.Connection] = {}
    for path in sorted(glob.glob(os.path.join(directory, "*.db"))):
        name = os.path.basename(path)
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        databases[name] = conn
    return databases


def schema(conn: sqlite3.Connection) -> dict[str, list[str]]:
    tables: dict[str, list[str]] = {}
    rows = conn.execute(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'"
    ).fetchall()
    for (name,) in rows:
        columns = [row[1] for row in conn.execute(f'PRAGMA table_info("{name}")')]
        tables[name] = columns
    return tables


def all_table_names(databases: dict[str, sqlite3.Connection]) -> dict[str, set[str]]:
    return {name: set(schema(conn)) for name, conn in databases.items()}


def new_table_names(
    pre: dict[str, sqlite3.Connection], post: dict[str, sqlite3.Connection]
) -> dict[str, set[str]]:
    pre_tables = all_table_names(pre)
    result: dict[str, set[str]] = {}
    for name, conn in post.items():
        before = pre_tables.get(name, set())
        result[name] = set(schema(conn)) - before
    return result


def text_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    columns = []
    for row in conn.execute(f'PRAGMA table_info("{table}")'):
        column_name, declared = row[1], (row[2] or "").upper()
        if "TEXT" in declared or "CHAR" in declared or "CLOB" in declared or "JSON" in declared:
            columns.append(column_name)
    # A few SQLite schemas declare no type on a text column; include untyped columns too.
    for row in conn.execute(f'PRAGMA table_info("{table}")'):
        if not (row[2] or "").strip() and row[1] not in columns:
            columns.append(row[1])
    return columns


def find_id_rows(conn: sqlite3.Connection, table: str, wanted: str) -> list[tuple]:
    columns = text_columns(conn, table)
    if not columns:
        return []
    clauses = " OR ".join(f'"{column}" = ?' for column in columns)
    return conn.execute(
        f'SELECT * FROM "{table}" WHERE {clauses}', [wanted] * len(columns)
    ).fetchall()


def find_rows(databases: dict[str, sqlite3.Connection], wanted: str) -> dict[tuple[str, str], list[tuple]]:
    found: dict[tuple[str, str], list[tuple]] = {}
    for db_name, conn in databases.items():
        for table in schema(conn):
            rows = find_id_rows(conn, table, wanted)
            if rows:
                found[(db_name, table)] = rows
    return found


def count_matching_prefix(databases: dict[str, sqlite3.Connection], prefix: str) -> dict[tuple[str, str], int]:
    counts: dict[tuple[str, str], int] = {}
    for db_name, conn in databases.items():
        for table in schema(conn):
            columns = text_columns(conn, table)
            if not columns:
                continue
            clauses = " OR ".join(f'"{column}" LIKE ?' for column in columns)
            row = conn.execute(
                f'SELECT COUNT(*) FROM "{table}" WHERE {clauses}',
                [prefix + "%"] * len(columns),
            ).fetchone()
            if row and row[0]:
                counts[(db_name, table)] = row[0]
    return counts


def table_rows(conn: sqlite3.Connection, table: str) -> list[tuple]:
    return conn.execute(f'SELECT * FROM "{table}"').fetchall()


def column_values(conn: sqlite3.Connection, table: str, wanted_id: str) -> dict[str, object]:
    rows = find_id_rows(conn, table, wanted_id)
    if not rows:
        return {}
    columns = [row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')]
    return dict(zip(columns, rows[0]))


class Result:
    def __init__(self) -> None:
        self.failures: list[str] = []
        self.warnings: list[str] = []
        self.lines: list[str] = []

    def ok(self, message: str) -> None:
        self.lines.append(f"PASS {message}")

    def fail(self, message: str) -> None:
        self.failures.append(message)
        self.lines.append(f"FAIL {message}")

    def warn(self, message: str) -> None:
        self.warnings.append(message)
        self.lines.append(f"WARN {message}")

    def report(self) -> None:
        print("\n".join(self.lines))
        print(
            f"summary: {len(self.lines) - len(self.failures) - len(self.warnings)} pass, "
            f"{len(self.warnings)} warn, {len(self.failures)} fail"
        )


def require_complete(
    pre: dict[str, sqlite3.Connection],
    post: dict[str, sqlite3.Connection],
    manifest: dict,
    result: Result,
) -> None:
    new_tables = new_table_names(pre, post)
    archive_hits: dict[str, list[tuple[str, str]]] = {}
    post_totals = {
        (db_name, table): len(table_rows(conn, table))
        for db_name, conn in post.items()
        for table in schema(conn)
    }
    result.lines.append(
        "new tables: "
        + json.dumps(
            {
                db_name: sorted(tables)
                for db_name, tables in new_tables.items()
                if tables
            },
            sort_keys=True,
        )
    )

    for capture in manifest["captures"]:
        capture_id = capture["id"]
        hits: list[tuple[str, str]] = []
        for db_name, conn in post.items():
            for table in new_tables.get(db_name, set()):
                rows = find_id_rows(conn, table, capture_id)
                if len(rows) > 1:
                    result.fail(
                        f"capture {capture_id} ({capture['kind']}) appears {len(rows)} times in "
                        f"{db_name}:{table}"
                    )
                if rows:
                    hits.append((db_name, table))
        if hits:
            archive_hits[capture_id] = hits
            result.ok(
                f"capture {capture_id} ({capture['kind']}) in new table(s) "
                + ", ".join(f"{db}:{table}" for db, table in hits)
            )
        else:
            result.fail(
                f"capture {capture_id} ({capture['kind']}, tenant {capture['tenant']}) not found "
                f"in any new table in {sorted(post)}"
            )

    for derived in manifest["derived"]:
        wanted = derived["id"]
        found = find_rows(post, wanted)
        if not found:
            result.fail(f"derived {derived['table']} row {wanted} is missing after upgrade")
            continue
        new_hits = [
            (db_name, table)
            for (db_name, table) in found
            if table in new_tables.get(db_name, set())
        ]
        old_table = derived["table"]
        linked_by_new_column = False
        if not new_hits:
            # A migration may keep the row where it is and add a foreign key column to the archive.
            for db_name, conn in post.items():
                if old_table not in schema(conn):
                    continue
                pre_columns = (
                    schema(pre[db_name]).get(old_table, []) if db_name in pre else []
                )
                post_columns = schema(conn)[old_table]
                added = [column for column in post_columns if column not in pre_columns]
                if not added:
                    continue
                row = column_values(conn, old_table, wanted)
                pre_row = column_values(pre[db_name], old_table, wanted) if db_name in pre else {}
                if any(row.get(column) is not None and row.get(column) != "" for column in added):
                    if any(row.get(column) != pre_row.get(column) for column in post_columns):
                        linked_by_new_column = True
                        break
        if new_hits or linked_by_new_column:
            where = ", ".join(sorted({f"{db}:{table}" for db, table in found}))
            result.ok(f"derived row {wanted} kept and linked ({where})")
        else:
            where = ", ".join(sorted({f"{db}:{table}" for db, table in found}))
            result.fail(
                f"derived row {wanted} still in old table {old_table} but not linked to a new "
                f"archive table or new column ({where})"
            )

    expected_outcomes = int(manifest.get("quiet_outcome_count", 0))
    if expected_outcomes:
        matches = count_matching_prefix(post, "legacy-outcome-")
        total = sum(matches.values())
        new_matches = sum(
            count
            for (db_name, table), count in matches.items()
            if table in new_tables.get(db_name, set())
        )
        if total < expected_outcomes:
            result.fail(f"quiet outcomes kept {total}, expected at least {expected_outcomes}: {matches}")
        elif new_matches >= expected_outcomes:
            result.ok(f"quiet outcomes copied to permanent history: {new_matches}/{expected_outcomes}")
        else:
            result.warn(
                f"quiet outcomes total {total} but only {new_matches} are in new tables "
                f"(old silence_outcome may be the only copy): {matches}"
            )

    for other in manifest.get("schema_markers", []):
        found = find_rows(post, other)
        if found:
            result.ok(f"marker {other} kept in {sorted(found)}")
        else:
            result.fail(f"marker {other} missing after upgrade")


def parse_iso_ms(value: object) -> int | None:
    if not isinstance(value, str) or not value.endswith("Z"):
        return None
    try:
        from datetime import datetime, timezone

        parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(
            tzinfo=timezone.utc
        )
    except ValueError:
        return None
    return int(parsed.timestamp() * 1000)


def iso_from_ms(value: int) -> str:
    from datetime import datetime, timezone

    return datetime.fromtimestamp(value / 1000, tz=timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%S."
    ) + f"{value % 1000:03d}Z"


def capture_captured_ms(pre: dict[str, sqlite3.Connection]) -> dict[str, int]:
    times: dict[str, int] = {}
    for conn in pre.values():
        tables = set(schema(conn))
        if "capture_queue" not in tables:
            continue
        columns = [row[1] for row in conn.execute('PRAGMA table_info("capture_queue")')]
        if "envelope_id" not in columns or "captured_at" not in columns:
            continue
        for envelope_id, captured_at in conn.execute(
            'SELECT envelope_id, captured_at FROM "capture_queue"'
        ):
            if isinstance(captured_at, int):
                times[envelope_id] = captured_at
    return times


def require_old_rows_intact(
    pre: dict[str, sqlite3.Connection],
    post: dict[str, sqlite3.Connection],
    manifest: dict,
    result: Result,
) -> None:
    """Before or after a failed/interrupted migration, every old source row must still be there.

    A legacy ``source_items`` row that came from a saved capture may have its subject and capture
    times refreshed from that capture. It must then carry that capture's test title and capture
    time, and every other old column must stay exact. Rows with no saved original must match the
    pre-upgrade row exactly in every old column.
    """
    post_tables = all_table_names(post)
    captures_by_id = {capture["id"]: capture for capture in manifest.get("captures", [])}
    captured_ms = capture_captured_ms(pre)
    for table in ("capture_queue", "capture_content", "silence_outcome",
                  "source_items", "source_facts", "relay_events", "classifications",
                  "categories", "filter_rules", "hidden_inbox_events"):
        for db_name, pre_conn in pre.items():
            if table not in schema(pre_conn):
                continue
            if db_name not in post or table not in post_tables[db_name]:
                result.fail(f"{db_name}:{table} disappeared during migration")
                continue
            pre_columns = schema(pre_conn)[table]
            post_columns = schema(post[db_name])[table]
            missing_columns = [column for column in pre_columns if column not in post_columns]
            if missing_columns:
                result.fail(f"{db_name}:{table} lost columns {missing_columns}")
                continue
            pre_rows = table_rows(pre_conn, table)
            post_rows = table_rows(post[db_name], table)

            if table != "source_items":
                post_index = {column: index for index, column in enumerate(post_columns)}
                post_projected = defaultdict(int)
                for row in post_rows:
                    post_projected[tuple(row[post_index[column]] for column in pre_columns)] += 1
                pre_expected = defaultdict(int)
                for row in pre_rows:
                    pre_expected[tuple(row)] += 1
                lost = sum(
                    max(0, count - post_projected[key]) for key, count in pre_expected.items()
                )
                if lost:
                    result.fail(
                        f"{db_name}:{table} changed or lost {lost} old row(s) during migration"
                    )
                else:
                    result.ok(
                        f"{db_name}:{table} old rows unchanged ({len(pre_rows)} -> {len(post_rows)})"
                    )
                continue

            pre_index = {column: index for index, column in enumerate(pre_columns)}
            post_index = {column: index for index, column in enumerate(post_columns)}
            post_by_key = {
                (row[post_index["tenant_id"]], row[post_index["id"]]): row
                for row in post_rows
            }
            refreshable = {"subject", "occurred_at", "captured_at"}
            refreshed = 0
            problems: list[str] = []
            for pre_row in pre_rows:
                key = (pre_row[pre_index["tenant_id"]], pre_row[pre_index["id"]])
                tenant, row_id = key
                post_row = post_by_key.get(key)
                if post_row is None:
                    problems.append(f"old row {row_id} is missing")
                    continue
                changed = {
                    column: (pre_row[pre_index[column]], post_row[post_index[column]])
                    for column in pre_columns
                    if pre_row[pre_index[column]] != post_row[post_index[column]]
                }
                if not changed:
                    continue
                capture = captures_by_id.get(row_id)
                if capture is None or capture["tenant"] != tenant:
                    problems.append(
                        f"row {row_id} with no saved original changed "
                        + ", ".join(sorted(changed))
                    )
                    continue
                unexpected = sorted(set(changed) - refreshable)
                if unexpected:
                    problems.append(
                        f"linked row {row_id} changed non-derived columns "
                        + ", ".join(unexpected)
                    )
                    continue
                new_subject = post_row[post_index["subject"]]
                if new_subject != capture["title"]:
                    problems.append(
                        f"linked row {row_id} subject {new_subject!r} does not match "
                        f"capture title {capture['title']!r}"
                    )
                    continue
                expected_ms = captured_ms.get(row_id)
                new_captured = post_row[post_index["captured_at"]]
                new_occurred = post_row[post_index["occurred_at"]]
                if expected_ms is None:
                    problems.append(f"linked row {row_id} has no capture time in the pre snapshot")
                    continue
                if new_captured != iso_from_ms(expected_ms):
                    problems.append(
                        f"linked row {row_id} captured_at {new_captured!r} does not match "
                        f"capture time {iso_from_ms(expected_ms)!r}"
                    )
                    continue
                occurred_ms = parse_iso_ms(new_occurred)
                if occurred_ms is None or not (0 <= expected_ms - occurred_ms <= 30000):
                    problems.append(
                        f"linked row {row_id} occurred_at {new_occurred!r} is not within "
                        "30 seconds of its capture"
                    )
                    continue
                if "profile_id" in post_columns and post_row[post_index["profile_id"]] != tenant:
                    problems.append(f"linked row {row_id} has the wrong profile_id")
                    continue
                if "archive_id" in post_columns and post_row[post_index["archive_id"]] != row_id:
                    problems.append(f"linked row {row_id} has the wrong archive_id")
                    continue
                refreshed += 1
            if problems:
                for problem in problems:
                    result.fail(f"{db_name}:{table} {problem}")
            else:
                result.ok(
                    f"{db_name}:{table} old rows intact ({len(pre_rows)} -> {len(post_rows)}, "
                    f"{refreshed} refreshed from their saved capture match title and capture time)"
                )


def require_idempotent(
    first: dict[str, sqlite3.Connection],
    second: dict[str, sqlite3.Connection],
    pre: dict[str, sqlite3.Connection],
    result: Result,
) -> None:
    new_tables = new_table_names(pre, second)
    changed = False
    for db_name, conn in second.items():
        for table in new_tables.get(db_name, set()):
            first_rows = table_rows(first[db_name], table) if db_name in first else []
            second_rows = table_rows(conn, table)
            if sorted(map(repr, first_rows)) != sorted(map(repr, second_rows)):
                changed = True
                result.fail(
                    f"second launch changed {db_name}:{table}: "
                    f"{len(first_rows)} -> {len(second_rows)} rows"
                )
    if not changed:
        result.ok("second launch changed no rows in any new table")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pre", required=True)
    parser.add_argument("--post", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--expect", choices=["complete", "intact", "idempotent"], required=True)
    parser.add_argument("--first")
    args = parser.parse_args()

    with open(args.manifest, encoding="utf-8") as handle:
        manifest = json.load(handle)
    pre = load_snapshot(args.pre)
    post = load_snapshot(args.post)
    result = Result()
    if args.expect == "complete":
        require_complete(pre, post, manifest, result)
    elif args.expect == "intact":
        require_old_rows_intact(pre, post, manifest, result)
    elif args.expect == "idempotent":
        first = load_snapshot(args.first)
        require_idempotent(first, post, pre, result)
    result.report()
    return 1 if result.failures else 0


if __name__ == "__main__":
    sys.exit(main())
