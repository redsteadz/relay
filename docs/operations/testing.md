---
status: accepted
owner: qa
last_verified: 2026-12-28
---

# Testing The App

The aim is to see the real app misbehave before a person does. Use the lowest layer that can show the
problem.

| Layer            | Proves                                                            | Status                                                                                      |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Unit (Vitest)    | Pure rules, presentation, the local store on real SQLite          | Runs in CI                                                                                  |
| Web preview      | Layout, copy and overflow, with demo data                         | Works, run by hand (`.claude/skills/web-preview`)                                           |
| Android unit     | Capture policy, identity, text extraction, native storage         | Tests exist, run by hand, not in CI ([#199](https://github.com/redsteadz/relay/issues/199)) |
| Emulator journey | Real notifications through the real listener, storage and screens | Not built yet                                                                               |
| Physical phone   | Manufacturer behavior, battery limits, real apps                  | By hand ([wireless ADB](mobile-wireless-adb.md))                                            |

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
     whole; a body over 4,096 characters is kept whole. Three expected failures, one per loss.
   - `apps/mobile/modules/relay-device-ingress/android/src/test/.../CaptureQueueLossesTest.kt`: text
     survives a store restart (guard), 31 days (expected failure), 2,001 newer captures (expected
     failure), and a failed decrypt keeps the row instead of deleting it (expected failure).
   - `apps/mobile/modules/relay-device-ingress/android/src/test/.../QueueReachabilityLossesTest.kt`:
     a waiting capture survives eight days without upload (expected failure); a capture that fails
     eight uploads remains readable (expected failure); a capture whose decrypt fails once is read
     again on the next pass (expected failure).
   - `apps/mobile/lib/local-store/durability.test.ts`: derived rows survive 31 days and 2,001 newer
     captures on real SQLite. Both are expected failures.
2. **Capture continues past 500 notifications with no network.**
   - `CaptureQueueLossesTest.kt`: 500 queued notifications then a 501st is queued and counted. Expected
     failure today, because `CaptureQueueStore.enqueue` throws `capture_queue_limit`.
   - `QueueReachabilityLossesTest.kt`: 51 waiting captures are all reachable across passes; today only
     the oldest 50 ever are, so the 51st never reaches the inbox. Expected failure.
3. **A notification that could not be saved is never cleared.**
   - `QuietLossesTest.kt`: with the queue full so capture fails, an enforcing dismiss rule for the same
     application records nothing and clears nothing. Expected failure today.
4. **An app update keeps every row.**
   - `apps/mobile/lib/local-store/durability.test.ts`: a version 1 store with a capture, its fact,
     event, classification, category, rule and hidden row upgrades to the current schema with every
     row intact, and a repeated migration changes nothing.
   - `CaptureQueueUpgradeTest.kt`: a version 1 encrypted queue upgrades to version 4 with its queued
     row still decryptable and readable.
   - Still to cover on the emulator: signing out and preparing another account currently clear every
     row (`lib/auth-context.tsx`, `RelayDeviceIngressModule.kt`).
5. **A fresh install in airplane mode can capture, read, sort, write a rule and quiet.**
   - `apps/mobile/features/inbox/api/localInbox.test.ts`: 201 derived captures are all reachable from
     the inbox read; today it stops at the newest 200 with no way to load older ones. Expected failure.
   - Emulator journey, not built yet. Start with airplane mode on before first launch. Grant the real
     notification listener, capture synthetic notifications including long expanded ones, read them
     from the inbox, file/sort them, write a rule, publish and exercise a quiet rule, all with network
     off. Today sign-in, the inbox primary read, categories, rule saving and quiet publication still
     reach Supabase or the hosted API; these are listed in
     [`docs/product/direction.md`](../product/direction.md).
6. **Every screen is reachable, has no clipped control, and works in light, dark and large text.**
   - Emulator journey plus the web preview by hand. Sweep every route from the app shell, saving a
     screenshot and the UI tree for each. Check every interactive control is inside its parent bounds
     and at least 48 dp, then repeat in light and dark (`cmd uimode night no` / `yes`) and large text
     (`settings put system font_scale 1.5`). The receipt screens and the spread of settings across
     Sources, Quiet, Rules, Categories, Settings and Your data are the first places to expect failures.
