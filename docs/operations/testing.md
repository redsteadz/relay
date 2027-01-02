---
status: accepted
owner: qa
last_verified: 2027-01-01
---

# Testing The App

The aim is to see the real app misbehave before a person does. Use the lowest layer that can show the
problem.

| Layer            | Proves                                                            | Status                                                                       |
| ---------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Unit (Vitest)    | Pure rules, presentation, the local store on real SQLite          | Runs in CI                                                                   |
| Web preview      | Layout, copy and overflow, with demo data                         | Works, run by hand (`.claude/skills/web-preview`)                            |
| Android unit     | Capture policy, identity, text extraction, native storage         | Runs in its own CI job as `pnpm test:android` ([#199][issue-199])            |
| Server E2E       | Ingress, persistence, facts, dedupe, DLQ and retention end to end | By hand (`pnpm e2e:local`) or manual Database workflow dispatch              |
| Device E2E       | Mobile code across the listener, store and inbox boundary         | Opt-in by hand (`pnpm e2e:local --device`), not in CI                        |
| Emulator journey | Real notifications through the real listener, storage and screens | Local: `scripts/emulator/run.sh` ([runbook](android-emulator.md)), not in CI |
| Physical phone   | Manufacturer behavior, battery limits, real apps                  | By hand ([wireless ADB](mobile-wireless-adb.md))                             |

[issue-199]: https://github.com/redsteadz/relay/issues/199

`pnpm test` stays JavaScript only (Vitest and Node tests). The Android runner
(`pnpm test:android`) generates the native project with `expo prebuild --platform android --clean`
(about one second and under 1 MB) and runs `:relay-device-ingress:testDebugUnitTest` with JDK 17 and
Android SDK platform 36. Expo's generated app module checks for an NDK even though the unit-test
task compiles no native code, so the runner writes a minimal stub NDK (`source.properties` only)
and points Gradle at it; no NDK download is needed. CI runs `pnpm test:android` in its own Android
job. Emulator journeys, device E2E and server E2E (`pnpm e2e:local`) stay manual; the server is
being removed.

## Rules

- Tests use synthetic notifications only.
- A known bug gets a test that reproduces it, marked as an expected failure with its issue number. The
  fix removes the mark.
- A journey runs with the network off, because the product must work that way.
- Every emulator run saves screenshots, the UI tree and a filtered log for each step.
- Android time and storage can be controlled in tests. Do not wait for real days to pass.

## What Must Always Be Covered

Each check below names the lowest-layer test that holds it today. Expected failures are marked
`it.fails` in Vitest or wrapped in `expectKnownLoss` in the Android unit tests; both fail the moment
the bug is fixed so the mark is removed with the fix. These reproduce ADR-0024 and are waiting for
issue numbers to be attached.

1. **A notification's full text, including expanded text, is readable after a restart, after 31 days,
   and after 2,001 newer ones.**
   - `apps/mobile/modules/relay-device-ingress/android/src/test/.../NotificationTextLossTest.kt`:
     expanded `EXTRA_BIG_TEXT` is kept, not only `EXTRA_TEXT`; a title over 4,096 characters is kept
     whole; a body over 4,096 characters is kept whole. Normal guards now that slice 2 captures
     every text field whole.
   - `SliceTwoCaptureTest.kt`: the device record keeps title, short and expanded text, text lines,
     conversation and historic messages, subtext, summary, sender list, group metadata and times
     whole while uploads keep today's fields and bounds; SMS keeps a 40,000-character body. Built
     with `NotificationCompat.Builder` so Android populates its default progress extras, a repeated
     message gets a new post time and identity, and a real progress bar keeps identity between
     ticks until its text changes.
   - `GroupSummaryCaptureTest.kt`: a summary is archived without upload, listed when no child was
     captured, and hidden from the listing once a child from the same group is archived.
   - `apps/mobile/modules/relay-device-ingress/android/src/test/.../CaptureQueueLossesTest.kt`: text
     survives a store restart, 31 days, 2,001 newer captures, and a failed decrypt keeps the archived
     row instead of deleting it. All are normal guards now that the permanent archive exists.
   - `apps/mobile/modules/relay-device-ingress/android/src/test/.../CaptureArchiveMigrationTest.kt`:
     upgrading a v4 store copies every queue, content and quiet row into the archive and history;
     reopening adds no duplicates; archived pages include incomplete, unreadable and derived-only
     rows; acknowledging or deleting a queue row leaves the archive untouched.
   - `apps/mobile/modules/relay-device-ingress/android/src/test/.../QueueReachabilityLossesTest.kt`:
     the upload queue loads in batches of 50, oldest first, and every waiting capture reaches a pass
     across the batches. The old upload queue still reproduces the waiting-capture 7-day expiry and
     the failed-upload/decrypt reachability losses, which leave with the upload queue in step 3.
   - `apps/mobile/lib/local-store/durability.test.ts`: derived rows survive 31 days and 2,001 newer
     captures on real SQLite, and a v2 store upgrades to v3 with archive/profile link columns filled.
     All are normal guards.
   - `NotificationIdentityLossesTest.kt`: two messages differing only in expanded text are separate
     captures; a repeat of the same notification is stored as a new arrival. Normal guards now that
     slice 2 amends ADR-0011; `SliceTwoCaptureTest.kt` also covers conversation history, group
     metadata, post time and ongoing/progress reposts.
   - `GroupSummaryLossTest.kt`: a group summary from an allowed application is stored. Normal guard.
   - Emulator run 2026-12-28 (current app before fixes,
     `~/.bloks/relay-emulator/runs/orion-check-clock-31d`): after three captures, advancing the
     device clock 31 days and reopening the queue left it empty. The queue screen polled and showed
     "Queue is empty"; all three pending captures were gone.
2. **Capture continues past 500 notifications with no network.**
   - `CaptureQueueLossesTest.kt`: 500 queued notifications then a 501st is queued and counted. Normal
     guard now that the legacy queue no longer stops at 500.
   - `QuietLossesTest.kt`: with the legacy upload queue full, a notification is still archived and
     quieting may proceed. Normal guard.
   - `QueueReachabilityLossesTest.kt`: 51 waiting captures load in one batch of 50 and the 51st
     reaches the next pass. Normal guard for the restored 50-row batch.
3. **A notification that could not be saved is never cleared.**
   - `QuietLossesTest.kt`: with an archive write failure (a SQLite trigger raising ABORT), an
     enforcing dismiss rule records no outcome and clears nothing. With a trigger corrupting the
     archived content, neither a live quiet rule nor a deferred one acts, including when an
     existing archive row is unreadable. After a failed save, calling
     `retryPendingCaptures` records the notification once saving works, without reconnecting the
     listener. Built with `NotificationCompat.Builder`, an ordinary message is quieted while an
     ongoing one is still left alone. Normal guards for slice 2.
4. **An app update keeps every row.**
   - `apps/mobile/lib/local-store/durability.test.ts`: a version 1 store with a capture, its fact,
     event, classification, category, rule and hidden row upgrades to the current schema with every
     row intact, a version 2 store gains archive/profile links, and a repeated migration changes
     nothing.
   - `apps/mobile/lib/local-store/categories.test.ts`: a version 4 store upgrades to the current
     schema keeping categories and classifications; built-ins seed per profile and return after rows
     are cleared; built-ins are read-only; create, edit, reorder, archive and delete work with no
     session; deleting a category in use moves its classifications to Unfiled and clears rule
     targets in the same transaction; device semantic filing is accepted and manual device filing
     refused.
   - `apps/mobile/lib/local-store/seeding.test.ts`: launch seeds the built-ins for a fresh profile
     and `clearLocalStoreForTenant` clears rules, classifications and import markers and seeds the
     ten built-ins again.
   - `apps/mobile/lib/local-store/clear-all.test.ts`: `clearAllLocalStore` clears every profile's
     rows and puts the ten built-in categories back for each profile it cleared.
   - `apps/mobile/lib/local-store/filterRules.test.ts`: local rule saves compile with
     `@relay/domain` against local categories, append versions only on the expected version, honour
     creation-key retries and conflicts, accept semantic rules, and refuse invalid or foreign
     references.
   - `apps/mobile/lib/local-store/classifications.test.ts`: device filings supersede the previous
     current row, semantic filings keep their method and model without a fabricated confidence, and
     server-authored classifications are never overwritten or withdrawn.
   - `apps/mobile/lib/local-filing.test.ts`: a local rule files a capture and an unchanged pass
     writes nothing; editing and disabling a rule re-files and withdraws; server rows stay; a body
     rule reads the archived envelope, reads only new captures on later passes and reads the whole
     archive once more when the rule changes; a semantic clause records method and model after the
     phone's model answers; text-rule results are saved and announced before a model call can hang,
     each model answer is saved before the next call finishes, captures are asked newest first and
     arrivals saved between calls are asked next (a derivation failure in that re-check does not
     stop filing); a match or Not sure row keeps the model that answered it across a config switch
     and rule pause/enable; source facts are queried only for the rows being filed;
     model no-matches are remembered per capture and rule revision so the ninth capture is asked on
     the next pass, and failed requests move behind captures never asked instead of blocking the
     queue; a revision with an identical plan copies settled answers so pause, enable and rename
     keep model filings and do not re-ask, while an edited plan copies nothing; captures waiting on
     a model are not reopened when no endpoint is configured and later model passes open only the
     captures they ask about; an unreadable envelope leaves the capture unmarked until a later pass
     can read it.
   - `apps/mobile/lib/local-store/import.test.ts` and `apps/mobile/lib/account-import.test.ts`: the
     one-time signed-in copy keeps existing local categories and maps server ids by id, slug or
     normalized name; rules and current classifications point at the mapped ids; retries are
     idempotent; a completed profile makes no further reads; a failed page leaves the marker unset
     for the next foreground.
   - `CaptureQueueUpgradeTest.kt`: a version 1 encrypted queue upgrades to version 5 with its queued
     row still decryptable and readable.
   - `CaptureArchiveMigrationTest.kt`: a version 4 store copies every queue, content and quiet row
     into the permanent archive and quiet history once, and a reopen adds nothing.
   - `ArchiveV5UpgradeTest.kt`: a version 5 archive gains the group metadata columns and keeps its
     rows readable.
   - `NotificationCaptureUpgradeTest.kt`: an old `allowed_packages` capture configuration upgrades
     to every app on (old allowlist left in place and ignored, new apps captured), a deliberate pause
     stays paused, a never-configured phone captures once listener access is granted and the tenant
     is prepared, a turned-off app is skipped, and ongoing, foreground-service, media, navigation
     and progress notifications are skipped while an ordinary message is archived.
   - `ClearAllCaptureDataTest.kt`: delete all clears every profile's captures while keeping the
     turned-off apps and the capture pause.
   - `StableCaptureIdentityTest.kt`: app group key matches Android's group key without an override
     for no group, group, sort key only, group plus sort key and group summary, and before API 26
     uses the priority fallback; an override group key set after capture does not duplicate on
     reconnect sweep or unchanged live re-send, `postedKey` and `postedEnvelopeIds` still find the
     regrouped notification, captures under override keep the stable id and app group key, and a
     real edit with a later post time is still a new row.
   - `DeleteKeepsDeletedTest.kt`: a deleted notification still in the shade is skipped on reconnect
     and on an unchanged live re-send, including after an override group key; a new or edited
     notification with a later post time posted after the delete or while unbound is saved;
     remembered markers are pruned once dismissed; failed-capture retries are cleared; one
     unreadable notification does not lose other markers; an unreadable shade still deletes and logs.
   - `ArchiveReadTest.kt`: archive pages walk every profile without a prepared tenant; an oversized
     row is reported as `too-large`, separate from `unreadable`, without stopping its page or being
     deleted; derived-only placeholders list without overwriting a real capture; quiet comes only
     from recorded `dismissed` or `snoozed` decisions and a quiet-only page filters those in SQL
     before decrypting any other row; date bounds narrow the scan with inclusive lower and exclusive
     upper limits; metadata pages read no blobs and envelope decryption only runs for chosen rows;
     a single item reads by profile and id with no prepared tenant; inbox metadata applies date,
     quiet and source-kind conditions without reading content and hides group summaries with a
     captured child, and the visible count matches and honours date/source filters; archive reads
     do not synchronize on the capture lock.
   - `ApplicationIconsTest.kt`: a package's real icon comes back as a PNG data URI and an uninstalled
     package is omitted for the letter fallback; the default SMS package is read from the phone.
   - `SourceAppLauncherTest.kt`: a notification's installed app resolves and opens its launcher;
     a missing package, an installed package with no launch screen, a missing default SMS app and
     unsupported source kinds return clear unavailable reasons without starting anything; texts open
     the default SMS app; a missing activity returns `launch-failed` while a `SecurityException`
     propagates to the JavaScript wrapper; the wrapper logs unexpected native failures and returns
     `launch-failed`.
   - `DeviceStorageTest.kt`: the low-space threshold warns below 500 MB and a wrapped full-storage
     migration failure is recognised.
   - `BackgroundRunTest.kt`: Android's real battery-optimization exemption is read per package, the
     allow prompt targets Relay's package first, an unavailable prompt falls back to the battery
     list, and no settings screen reports unavailable without throwing.
   - `useFilterRules.test.ts` and `lib/demo/device-ingress.test.ts`: a local rule saves, registers
     sorting and files while the battery exemption is off and is never gated on it; the demo records
     the run-in-background state across Delete all data.
   - Emulator runs 2026-12-28 (current app before fixes,
     `~/.bloks/relay-emulator/runs/orion-check-sign-out` and `orion-check-prepare-switch`): signing
     out after capturing under a signed-in account cleared all 4 queue rows, 4 retained content rows
     and all derived local rows for that tenant; launching while prepared for another tenant cleared
     the previous tenant's 4 queue and content rows. This reproduces the loss in
     `lib/auth-context.tsx` and `RelayDeviceIngressModule.kt`. Sign-in used a local synthetic
     Supabase auth endpoint because the development build has no account.
   - Upgrade checks for step 1: [`scripts/emulator/upgrade-check.sh`](../../scripts/emulator/upgrade-check.sh)
     and [upgrade-checks.md](upgrade-checks.md). Seeds an old install, upgrades with `adb install -r`,
     and requires every row to survive a normal upgrade, a kill during migration and a full database
     volume. Pending an old and a slice 1 APK.
5. **A fresh install in airplane mode can capture, read, sort, write a rule and quiet.**
   - `apps/mobile/features/inbox/api/localInbox.test.ts`: 201 derived captures are all reachable from
     the inbox read. Normal guard now that the 200-item cap is gone.
   - `apps/mobile/features/inbox/api/archiveInbox.test.ts`: the archive read pages across every
     profile with no account; derived category and reason merge into one Needs you list; Quiet lists
     only recorded quiet decisions and a message can be in both Needs you and Quiet; app, category,
     date and reason filters scan the archive past hundreds of non-matching rows; a rare match stops
     at the per-call message cap and continues from its cursor; date limits are passed into the
     archive scan; an unfiltered page asks the archive for only its page size and the Quiet list
     asks the archive for quiet rows only; app and category filters narrow from local metadata
     before decrypting and keep unprocessed rows; a single item reads by profile and id and can be
     removed or restored without an account, including before derivation; derived-only placeholders
     are recorded once and skipped on the next launch, rows skipped for a bad date are not marked
     sent, and a row written while placeholders are sent is offered on the next launch; exact
     category counts, unfiled count and the full app list include unprocessed rows, exclude hidden
     rows and hidden group summaries without subtracting one twice, and survive 33,000 hidden
     summaries; filtered totals narrow counts and apps by app, source and date; the Removed list
     looks up hidden ids directly instead of scanning the archive; `too-large` stays separate from
     `unreadable`; low storage is reported; demo reads nothing.
   - `apps/mobile/index.test.ts`: the mobile entry declared by `package.json` defines
     `relay.background-capture-sync` before `expo-router/entry` loads, with nothing rendered.
   - `apps/mobile/lib/background-capture-sync.integration.test.ts`: the headless task runs the real
     derivation and filing passes; an arrival placed only in the archive during the first model call
     is derived, files its text rule and is visible before the next model call, and the model names
     from the answered rows stay intact.
   - `apps/mobile/lib/device-derivation.test.ts`: derivation pages archive metadata across profiles
     with no session, skips already-derived rows before asking for envelopes, decrypts only the
     rest, skips unreadable envelopes, stops a background wake at the first page with nothing new
     while a full pass walks on, resumes with a queued follow-up pass that joining callers also
     await, and reports one incident without leaking content when the archive cannot be read.
   - `apps/mobile/modules/relay-device-ingress/errors.test.ts`: the storage-full wrapper error and
     native `ERR_STORAGE_FULL` code are recognised while other failures are not.
   - Emulator run 2026-12-28 (current app before fixes,
     `~/.bloks/relay-emulator/runs/orion-check-fresh-offline`): started with airplane mode on before
     first launch, allowlisted the fixture app through the UI, acknowledged consent and posted three
     synthetic notifications (including 5,000-character expanded text). The real listener captured
     all three into the queue offline, but Inbox said "Sign in to see your inbox" with 0 items,
     Rules said "Sign-in required", and Quiet was behind "Sign in to set up quiet rules". Capture
     worked; reading, filing/sorting, writing a rule and quieting did not. Today sign-in, the inbox
     primary read, categories, rule saving and quiet publication still reach Supabase or the hosted
     API; these are listed in [`docs/product/direction.md`](../product/direction.md). The
     development APK also needs Metro over `adb reverse`; a release build does not.
6. **Every screen is reachable, has no clipped control, and works in light, dark and large text.**
   - Emulator journey plus the web preview by hand. Sweep every route from the app shell, saving a
     screenshot and the UI tree for each. Check every interactive control is inside its parent bounds
     and at least 48 dp, then repeat in light and dark (`cmd uimode night no` / `yes`) and large text
     (`settings put system font_scale 1.5`). The receipt screens and the spread of settings across
     Sources, Quiet, Rules, Categories, Settings and Your data are the first places to expect failures.
