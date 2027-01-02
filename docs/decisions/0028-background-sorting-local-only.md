---
status: accepted
date: 2027-01-02
owners: maintainers
---

# ADR-0028: Background Sorting In Local-Only Builds

## Context

[ADR-0024](0024-local-only-keep-everything.md) made the phone the only place Relay stores and decides.
Capture already survives a closed app: `RelayNotificationListenerService` is bound by Android and
writes the encrypted archive row before anything else. Sorting did not. Local filing ran on open, on
resume, and after an SMS inbox read; a message that arrived while Relay was closed stayed unfiled
until someone opened the app.

Step 4's quiet hold will ask for a decision within a bounded window while the app is closed. That
needs local sorting to run without an Activity, without an account, and without a Relay server.

[ADR-0018](0018-background-capture-delivery.md) already accepted a WorkManager-backed headless
JavaScript task for hosted upload, and [ADR-0019](0019-device-semantic-evaluation.md) accepted model
calls on the device from the reader's own endpoint configuration. Neither runs in local-only builds:
the background task was unregistered there because there was nothing to upload, and the local-only
build flag existed only in JavaScript.

## Decision

- **The listener wakes Relay; the existing headless task sorts.** In a local-only build,
  `relay.background-capture-sync` is registered whenever the local profile has an enabled rule (its
  latest revision) or pending filing work. The listener's immediate request enqueues the same
  expedited `BackgroundTaskWork` that `expo-background-task` schedules. The headless task runs the
  same two passes as the foreground: `deriveArchivedCaptures()` then `runLocalFilingPass()`. No model
  logic moves to Kotlin; the allowlist, redaction, confidence and thresholds stay in TypeScript.
  The SMS sync job requests the same immediate pass after it saves texts.
- **The app entry defines the task, not a screen.** `apps/mobile` uses its own entry file
  (`index.ts`, set as `main` in `package.json`) that imports the task module before
  `expo-router/entry`. `expo-router/entry` only registers the root component, and
  `app/_layout.tsx`, which also imports the task module, is not evaluated until a screen renders.
  A headless start renders no screen, so without the entry import TaskManager reports no task
  registered for `relay.background-capture-sync`.
- **Registration follows the rules.** Launch reconciliation, rule save (including pause and resume),
  rule delete and Delete all data all reconcile registration. Android restricting background work is
  logged and swallowed, never thrown into a rule save. Unreadable storage leaves the existing
  registration alone rather than unregistering on a transient failure.
- **The build flag is native.** `EXPO_PUBLIC_RELAY_LOCAL_ONLY` is not visible to the listener, so
  `app.config.ts` writes manifest meta-data `com.redsteadz.relay.localOnly=true` for local-only
  builds only. `ImmediateDelivery` reads it through
  `packageManager.getApplicationInfo(packageName, GET_META_DATA)`; Android 15 leaves
  `context.applicationInfo.metaData` null in a process started for a service. A lookup failure is
  treated as hosted and the request still enqueues. `build-config:check` asserts the meta-data is
  present only in the local-only manifest.
- **Local requests sort offline and allow one running plus one waiting pass.** A local-only
  immediate request drops `NetworkType.CONNECTED`: deterministic rules must sort in airplane mode,
  and a missing network for a model call is a model failure handled in JavaScript. If work is
  already waiting (`ENQUEUED` or `BLOCKED`), the request is skipped; otherwise it uses
  `ExistingWorkPolicy.APPEND_OR_REPLACE`. `KEEP` would drop an arrival that lands during a pass, and
  plain `APPEND` would inherit a failed predecessor. Hosted delivery is unchanged: it keeps
  `CONNECTED` and `KEEP`.
- **The headless process reads the same local data and model key.** The task runs in the same app
  process with the same autolinked Expo modules: the encrypted archive through the native archive
  APIs, `relay-local.db` for rules, classifications, semantic decisions, filing marks/waiting rows
  and local disclosures, and the model configuration from Keystore-backed `expo-secure-store` under
  `relay-semantic.<profile>`. No session, no Relay API, no new key store and no schema change.
- **`expo-background-task`'s periodic chain is patched.** Expo's 15-minute worker appends another
  delayed worker every time `runTasks` finishes, including runs started by our immediate request, so
  every message would grow a chain that drains one run per interval. A pnpm patch
  (`patches/expo-background-task@57.0.21.patch`) makes that append skip when the unique chain already
  has a waiting worker (`ENQUEUED` or `BLOCKED`), with the check and enqueue serialized. The same
  patch makes Expo's startup and running checks inspect every work entry in the chain rather than
  only the first, because after one cycle the chain can be `[SUCCEEDED, RUNNING]` and a cold start
  by the periodic worker would otherwise enqueue `REPLACE` and cancel itself. Expo SDK 57
  ships a prebuilt Android AAR for this module, so `apps/mobile/package.json` sets
  `expo.autolinking.android.buildFromSource` for `expo-background-task` (and `build-config:check`
  checks it); otherwise the patch would not reach the APK. Its worker has `NetworkType.CONNECTED`
  hard-coded, so in local-only it is the retry when the network returns, not an offline fallback.
- **Model calls can now happen with the app closed.** This amends
  [ADR-0019](0019-device-semantic-evaluation.md): a semantic rule may be evaluated by the headless
  task using the same minimized disclosure, endpoint checks and local disclosure rows. It also
  amends [ADR-0018](0018-background-capture-delivery.md): the background task is no longer hosted
  upload only. The sorting pass keeps its advisory behaviour; failures never produce a guessed match.
  In step 4, no verdict before the hold expires rings.
- **Migrations run from the headless start.** Both stores are opened through their normal migration
  paths by the first headless pass, so a wake after an app update can migrate before the app is
  opened. Reusing the existing task name means rolling back to the previous build unregisters it on
  launch, and the old handler returns `unsupported` if one run slips through. An update from a build
  that unregistered the task (for example `2b97d85`) leaves messages that arrive before the first open
  with no background consumer: they are kept and filed on first open, and since Expo's TaskService
  restores a registration made by the new build from SharedPreferences, later updates should not
  have that gap.

- **Text rules settle before a model can hold them up.** The filing pass records deterministic
  classifications and withdrawals before making any model request. Each model answer is recorded as
  soon as it arrives, before the next request starts; pending captures are asked newest first, and
  between requests the pass derives archive arrivals (stopping at the first unchanged metadata page;
  a derivation failure is logged and does not stop filing), looks for captures saved since it
  loaded, classifies and records their text-rule results, and asks about the new arrivals before
  older waiting ones. Each stage that changes rows announces an archive change immediately, so an
  open inbox shows a text-rule result while a model call is still running. A slow or hung model
  therefore cannot delay deterministic filing, and an answer already received is not lost if the
  wake is cut short. A semantic row and a Not sure row keep the model recorded with the answer that
  produced them, even if the configured model has changed before the rule is re-applied.
- **A raced pass is followed up before anyone reports done.** Both `deriveArchivedCaptures` and
  `runLocalFilingPass` share an in-flight pass with a caller and queue one follow-up pass when that
  caller arrived during it. The promise returned to every caller resolves only after the follow-up
  finishes, so the headless task awaits the follow-up instead of reporting done while a capture
  saved during the first pass is still pending.
- **Background wakes pay for what arrived; app open keeps the full walk.** The background task
  stops derivation at the first archive metadata page with nothing new; opening the app still walks
  every page, which catches rows left behind by a version bump or earlier failure. Filing loads
  `source_facts` only for the rows selected for that pass, in bounded id chunks, never the whole
  profile's facts.

Timing figures are targets until measured on the emulator; deep Doze still defers expedited
WorkManager work, which step 4 must handle by ringing when the hold expires.

## Consequences

- A local-only phone sorts captures with Relay closed, including in airplane mode for deterministic
  rules, using the one filing implementation already tested in TypeScript.
- Background wakes add cost proportional to what arrived, not to the archive: derivation stops at
  the first unchanged page and filing reads facts only for the rows selected. The periodic worker
  stays one waiting request rather than growing with each message.
- Rolling back to the previous build needs no data cleanup: classifications written in the
  background are ordinary local rows, there is no schema migration, and the old build's launch
  reconciliation removes the task.
- A model endpoint that is slow, unreachable or misconfigured leaves a semantic capture pending; it
  is retried on the next wake or open, and any quiet hold expires by ringing rather than waiting.

## References

- [ADR-0018: Background capture delivery](0018-background-capture-delivery.md)
- [ADR-0019: Device semantic evaluation](0019-device-semantic-evaluation.md)
- [ADR-0024: Local only, and keep everything](0024-local-only-keep-everything.md)
- [Android notifications and SMS](../integrations/android.md)
- [Testing the app](../operations/testing.md)
