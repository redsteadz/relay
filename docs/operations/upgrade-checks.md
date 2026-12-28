---
status: accepted
owner: qa
last_verified: 2026-12-28
---

# Upgrade Checks

Step 1 replaces the phone's queue with a permanent archive and copies existing rows once on the
first launch of the new build. The acceptance check is an emulator upgrade from the last old build
(`01d5139`) to the slice under test. Every message that existed on the old phone must still exist
after the upgrade, exactly once, including when the process is killed during the copy or the phone
has no space left.

Run the checks with:

```bash
scripts/emulator/upgrade-check.sh --old-apk OLD.apk --new-apk NEW.apk --scenario all
```

The script installs the old build, seeds synthetic data with the real notification listener and
direct legacy-row inserts, upgrades with `adb install -r`, and verifies SQLite snapshots with
`scripts/emulator/verify-upgrade.py`. It saves all snapshots, logs, raw database files and a
`RESULT` file under the run directory.

## Seeded Old Install

The seed is deterministic and synthetic. Every capture is posted by the fixture application through
the real listener under the default synthetic tenant (6 captures in the normal scenario, 12 with
long bodies in the full scenario, and 30 in the killed scenario unless `--seed-count` changes it).
Two more captures sit under a second legacy tenant to cover the two-tenant migration rule.

| Old row or state                        | How it is seeded                                                                              | What the upgrade must keep                                  |
| --------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Pending queue row with retained content | Fixture notification                                                                          | Capture id, envelope, retained content and text             |
| Failed queue row                        | `state = failed`, `attempts = 8` on a captured row                                            | Capture and text, not discarded                             |
| Expired queue and content rows          | `captured_at` and `expires_at` 40 days ago                                                    | Capture and text, not expired by the upgrade                |
| Queue row without retained content      | Delete the `capture_content` row                                                              | Capture envelope, marked incomplete if needed               |
| Content-only row                        | Delete the `capture_queue` row, keep content                                                  | Capture content, never dropped                              |
| Multi-line and long fixture             | Fixture notification with lines and expanded text                                             | Whatever the old build stored is retained                   |
| Second legacy tenant                    | Captures posted under another tenant id                                                       | Both tenants' captures kept under the new profile           |
| Derived rows linked to a capture        | `relay-local.db` v2 fixture rows for the linked capture id                                    | Source item, fact, event and classification carried forward |
| Derived-only rows                       | `relay-local.db` v2 fixture rows with no queue row                                            | Kept, with its own archive link for slice 3 reading         |
| Categories, rule and hidden row         | `relay-local.db` v2 fixture rows                                                              | Every row kept                                              |
| Quiet outcomes                          | 1,005 default-tenant rows, including rows past the old 30-day expiry; 2 secondary-tenant rows | All 1,007 kept without the old 1,000-row or 30-day trim     |

Captures live in the native database `databases/relay-capture.db`; the derived store lives where
expo-sqlite puts it on Android, `files/SQLite/relay-local.db`. Snapshots and raw copies cover both
directories, and the full-storage check mounts its tmpfs over both.

The verifier compares schemas before and after the upgrade and requires every capture id in a table
that did not exist before, with no duplicate row in any one table. Legacy derived rows must either
appear in a new table or gain a link column; capture ciphertext and nonce in the old queue and
content tables must remain byte-for-byte identical whenever old rows remain.

## Checks

### 1. Normal upgrade (offline data, app upgrade online)

1. Seed the old install, snapshot both databases, install the new APK with `adb install -r`.
2. Launch the new build, wait for the app to settle, stop it and verify every seeded capture is in
   the new archive and every derived, quiet-outcome and settings row is kept.
3. Relaunch the new build and compare every new table row to the first snapshot; a second launch
   must add no rows or duplicates.

Expected: every item in the table above survives; a repeat launch changes nothing.

### 2. Killed during copying

1. Seed 30 captures plus the edge states, install the new APK and watch for the first non-empty
   SQLite journal or WAL during launch.
2. Send `SIGKILL` to the app process as soon as that write starts. Save the raw databases, then
   snapshot copies of them so the journal is recovered only on the copies, leaving the app to
   recover its own database on relaunch.
3. Verify every old queue, content, quiet-outcome and derived row is still present and unchanged.
4. Relaunch the new build normally and verify every capture arrives in the archive exactly once.

Expected: kill leaves the old rows intact, never removes a row before it is copied, and the next
launch completes the copy without duplicates. The check retries with a fresh seed if no interrupted
write was observed.

### 3. Phone full during copying

1. Seed 12 captures, including 1,400-character bodies, and save the raw old databases.
2. Mount tmpfs filesystems over the app's `databases` and `files/SQLite` directories, each sized
   to its old files plus 64 KiB (`--full-margin-kb`), keeping the old files inside them. This makes
   SQLite writes fail with ENOSPC without allocating a multi-gigabyte fill file on the workstation
   disk.
3. Install and launch the new build. The migration attempt must fail, leave every old row intact,
   and not delete anything. A completed migration here is a failure of the test volume sizing, not a
   pass.
4. Save the failed-state databases, unmount the tmpfs, restore that failed state into normal
   storage, and relaunch.
5. Verify every capture, derived row, quiet outcome and settings row survives exactly once.

Expected: no data loss on a failed copy, and a later launch with free space completes it.

## Not Yet Covered

- Showing the free-space warning at 500 MB and the 64 MB write reserve belongs to slice 3's UI; this
  check only drives the database write to ENOSPC.
- Reading full text through the inbox UI belongs to slice 3. Until then the emulator check proves
  row, identity, ciphertext preservation and migration completion; the Kotlin tests for the archive
  store hold the decrypt-and-compare-text assertions.
- Signing out after an upgrade needs the synthetic local Supabase endpoint used for the earlier
  sign-out check; rerun it once slice 1 is on the emulator.
- The development APK still loads JavaScript from Metro; a release APK can be checked with
  `--no-metro` once one exists.
