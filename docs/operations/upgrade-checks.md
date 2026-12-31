---
status: accepted
owner: qa
last_verified: 2026-12-31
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
long bodies in the full scenario, and 30 with long bodies in the killed scenario unless
`--seed-count` changes it; the slice 1+2 run used 60). After seeding, the fixture notifications are
cleared so the upgraded listener's connect sweep does not enqueue new captures, and the aged queue
row is not expired, before the archive copy under test starts. Two more captures sit under a
second legacy tenant to cover the two-tenant migration rule.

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

## Development Client Launch

The development APK loads JavaScript from Metro in the checkout under test. On a fresh install
Expo's developer client shows its own developer-menu onboarding over Relay; pressing Android Back
only hides that overlay without saving the acknowledgement and can finish Relay back to Expo's
development launcher, where the check cannot see the app. Both wait helpers tap `Continue` and
then `Close` on the developer menu, reopen the development-client URL if the launcher home is
showing, and never use Back to dismiss it. Sign-out stops the run with a screenshot and UI dump
when the expected screen (`Get started`, `Today`, or `Your data`) does not appear after one
retry. Whenever a launch that should show `Today` misses it, even if the retry succeeds, the
scenario saves a screenshot, UI tree, filtered and full logcat, and a copy of Metro's log under
that scenario's `screenshots`, `ui`, and `logs` folders. A failed Maestro flow also fails the
scenario instead of continuing to the row checks, and the synthetic Supabase log must contain the
logout request, so `--scenario all` cannot pass with an incomplete sign-out.

## Checks

### 1. Normal upgrade (offline data, app upgrade online)

1. Seed the old install, snapshot both databases, install the new APK with `adb install -r`.
2. Launch the new build, wait for the app to settle, stop it and verify every seeded capture is in
   the new archive and every derived, quiet-outcome and settings row is kept.
3. Relaunch the new build and compare every new table row to the first snapshot; a second launch
   must add no rows or duplicates.

Expected: every item in the table above survives; a repeat launch changes nothing.

For a standalone local-only release APK, first re-sign a copy of the old `01d5139` APK with
`~/.config/relay/android/relay-local.keystore` (`apksigner sign --ks ... --ks-key-alias
androiddebugkey --ks-pass pass:android --key-pass pass:android`) so its signature matches the new
build, then run:

```bash
scripts/emulator/upgrade-check.sh --old-apk OLD-LOCAL-SIGNED.apk --new-apk NEW.apk \
  --scenario normal --no-metro --check-inbox
```

`--no-metro` launches the standalone APK with its bundled JavaScript and no mock server.
`--check-inbox` then opens Inbox after onboarding, scrolls until all eight seeded message bodies are
visible in the UI, and requires identical legacy rows to appear grouped after the `repeat_key`
backfill; screenshots, UI trees and the list of visible old messages are saved under
`normal/inbox-check`.

For an upgrade whose old build already contains the permanent archive (the `b33fa17` local-only
release), make a copy of that old APK re-signed with the same signer as the new build (for the
`b2deba0` development APK, the template debug keystore) and run `--scenario normal --check-inbox`
without `--no-metro`. The verifier detects `capture_archive` in the pre-upgrade snapshot and checks
the archive baseline instead of requiring new tables: every old `capture_archive` row must survive
exactly once with every pre-existing column byte-for-byte unchanged, every seeded capture must be
present exactly once, all old queue/content/quiet/derived rows stay intact under the same
`source_items` refresh rule, pre-existing quiet history rows are kept, migrated link columns are
populated, and the second launch changes no rows in any table.

### 2. Killed during copying

1. Seed captures plus the edge states, clear the fixture notifications, install the new APK and
   watch for the first non-empty SQLite journal or WAL during launch.
2. Freeze the app with `SIGSTOP` as soon as that write starts, copy the raw database and journal
   files on the device into a frozen snapshot, then send `SIGKILL`. The snapshot is pulled and
   backed up on the host so SQLite recovers the journal only on the copy; the app's next process
   cannot finish the interrupted transaction before the snapshot is taken.
3. Verify every old queue, content, quiet-outcome and derived row is still present and unchanged.
4. Restore the frozen post-kill raw files onto the device so relaunch starts from the exact crash
   state, then launch the new build normally and verify every capture arrives in the archive
   exactly once.

Expected: kill leaves the old rows intact, never removes a row before it is copied, and the next
launch completes the copy without duplicates. Slice 3 derivation may refresh a legacy capture-linked
`source_items` row's subject, occurred_at and captured_at from its saved capture before the next
launch. Such a row must carry the seeded test title and that capture's exact capture time (with
occurred_at within 30 seconds before it), and every other old column must stay exact. A
`source_items` row with no saved original must match the pre-upgrade row exactly in every old
column. Capture queue, content, quiet history, facts, events, classifications and settings stay
exact. The check retries with a fresh seed if no interrupted write was observed or if the kill
landed after copying had already finished (inconclusive).

### 3. Phone full during copying

1. Seed 12 captures, including 1,400-character bodies, and save the raw old databases.
2. Mount tmpfs filesystems over the app's `databases` and `files/SQLite` directories, each sized
   to its old files plus 64 KiB (`--full-margin-kb`), keeping the old files inside them. This makes
   SQLite writes fail with ENOSPC without allocating a multi-gigabyte fill file on the workstation
   disk.
3. Install and launch the new build. The migration attempt must fail, leave every old row intact,
   and not delete anything. A completed migration here is a failure of the test volume sizing, not a
   pass. Save the screenshot, UI tree, full logcat and filtered `full-attempt.log`. The UI tree must
   contain "Phone storage is full" or the scenario fails; at `6983cae` the UI showed the older
   generic "Could not prepare secure device capture" message, and SQLite logs error 13
   (`SQLITE_FULL`) on `CREATE TABLE silence_outcome_history`.
4. Save the failed-state databases, unmount the tmpfs, restore that failed state into normal
   storage, and relaunch.
5. Verify every capture, derived row, quiet outcome and settings row survives exactly once.

Expected: no data loss on a failed copy, and a later launch with free space completes it.

### 4. Sign out after an upgrade

1. Run the normal seed and upgrade checks, then direct the app to Settings and sign in through a
   synthetic local Supabase endpoint (`scripts/emulator/fixtures/mock-supabase.py`, which returns
   synthetic OTP, token and logout responses). Synthetic reads to `/rest/v1/*` return empty
   arrays so the dev LogBox error toast does not cover the tab bar.
2. Capture one new notification under the signed-in tenant and settle the app, then snapshot both
   databases and the app's `shared_prefs` (including `SecureStore.xml`) before signing out.
3. Sign out through Settings using the Maestro flows (`04-signin-request.yaml`,
   `05-signout-settings.yaml`) and snapshot both databases and `shared_prefs` after the UI returns
   to signed out.
4. Verify with `scripts/emulator/verify-signout.py` that every row in every table is byte-for-byte
   unchanged across sign-out (queue, content, archive, quiet history, derived tables), that every
   seeded capture and the new post-upgrade capture remain in `capture_archive`, and that quiet
   history still has all 1,007 rows. The verifier also proves the account actually signed out: the
   `sb-127-auth-token` session key is in `SecureStore.xml` before sign-out and absent after, the
   synthetic Supabase log records the PKCE token exchange and the 204 logout, and the captured
   Settings UI tree shows `Sign in to manage categories` with no `Sign out` action.

Expected: signing out removes only the session; every old and new message stays on the phone.

### 5. Signed-in relaunches

`--scenario relaunch` upgrades and signs in the same way as the sign-out scenario, then stops and
relaunches the signed-in app 10 times. Each launch must reach `Today` within 90 seconds. A launch
that misses it saves `miss-relaunch-<n>` screenshot, UI tree, filtered and full logcat, and Metro
log; any miss fails the scenario after all 10 launches have been recorded.

Expected: all 10 signed-in relaunches reach `Today` within 90 seconds.

## Not Yet Covered

- Showing the free-space warning at 500 MB and the 64 MB write reserve belongs to slice 3's UI; this
  check only drives the database write to ENOSPC.
- Reading full text through the inbox UI belongs to slice 3. Until then the emulator check proves
  row, identity, ciphertext preservation and migration completion; the Kotlin tests for the archive
  store hold the decrypt-and-compare-text assertions.
- The full-storage screen at `6983cae` still uses the generic "Could not prepare secure device
  capture" error; slice 3 adds the specific "Phone storage is full" copy.
- The development APK still loads JavaScript from Metro; standalone release APKs use `--no-metro`,
  and the local-only build also uses `--check-inbox` to confirm old messages show in Inbox.
