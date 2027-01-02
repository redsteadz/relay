---
status: accepted
owner: mobile
last_verified: 2027-01-02
sources:
  - https://docs.expo.dev/modules/overview/
  - https://developer.android.com/training/package-visibility/declaring
  - https://developer.android.com/reference/android/view/WindowManager.LayoutParams#FLAG_SECURE
  - https://support.google.com/googleplay/android-developer/answer/10208820
  - https://developer.android.com/reference/android/service/notification/NotificationListenerService
  - https://developer.android.com/reference/android/provider/Settings#ACTION_APP_NOTIFICATION_SETTINGS
  - https://docs.expo.dev/versions/latest/sdk/background-task/
  - https://developer.android.com/training/monitoring-device-state/doze-standby
  - https://developer.android.com/reference/android/provider/Settings#ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
  - https://developer.android.com/reference/android/provider/Settings#ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS
  - https://developer.android.com/reference/android/os/PowerManager#isIgnoringBatteryOptimizations(java.lang.String)
---

# Android Notifications And SMS

> [Product direction](../product/direction.md) overrides this page. Step 1 keeps the temporary
> upload queue while the permanent encrypted archive is the source of truth; uploads, sign-in and
> the queue are removed in later steps under
> [ADR-0024](../decisions/0024-local-only-keep-everything.md).

Expo local modules provide Kotlin access unavailable in Expo Go. Relay uses a custom development or
sideload APK and Continuous Native Generation.

`NotificationListenerService` can observe posted notifications after user grants system listener
access. Capture is on for every app by default and stores only apps turned off (ADR-0027), with
field minimization, encrypted offline archive, and explicit revocation. Source cancellation is
irreversible from Relay's point of view and follows the stronger gates in
[action model](../architecture/action-model.md).

Every app is captured unless the person turned it off. `NotificationCaptureSettings` stores
`disabled_packages` and the prepared tenant id; with no stored configuration capture is not paused,
so `prepareNotificationCaptureState` persisting the active profile plus Android listener access is
enough for capture to start. Upgrading ignores the old `allowed_packages` preference and leaves it
in place for a rollback, so every app turns on, while a deliberate `paused` preference stays paused.
Saving an enabled rule that positively names a turned-off app removes it from `disabled_packages`
(without resuming a global pause; paused rules and negative matches are ignored, and a capture
settings failure is logged without failing the save), and deleting all data clears saved messages
and quiet state while keeping
`disabled_packages`, `paused` and the old allowlist key. Ongoing, foreground-service, media,
navigation and progress notifications are skipped on both capture routes so live updates do not fill
the archive; group summaries remain captured. See
[ADR-0027](../decisions/0027-all-apps-on.md).

Relay cannot stop a notification ringing; it can only clear one that has already rung. See
[Acting On A Notification](#acting-on-a-notification).

Relay captures a notification carrying `FLAG_GROUP_SUMMARY` and archives it without queueing it for
upload. Listing hides a summary while a child from the same group was captured, and shows it when no
child was captured, so an application that posts only a summary is not lost.

The notification envelope UUID is deterministic over the posting package, Android's notification
key, every stored text field, group metadata, and post time (except for ongoing and progress
notifications). Package name namespaces the key so equal keys from different apps cannot collide.
Unlike an SMS provider row, a notification key names a mutable slot rather than a fixed record:
Android reuses one key while rewriting the notification in place. Folding all stored text into the
identity keeps an unchanged reconnect idempotent and lets an edit become its own observation. Post
time makes a new posting a new arrival even when its text repeats; ongoing and progress
notifications are the exception and are stored again only when their text changes. See
[ADR-0011](../decisions/0011-notification-capture-identity.md).

A notification is captured by two routes, deciding by one policy. `onNotificationPosted` delivers
only what is posted while the listener is bound, so anything that arrived while it was unbound -- an
app update, a reboot, process death, the system rebinding the service -- was observable in the shade
and never captured. On connect, Relay therefore sweeps `getActiveNotifications` and offers each one
to the same gates. Re-offering is safe because identity ignores when a capture happened: an unchanged
notification produces the identity it produced before, so the queue keeps the original row and its
retry history and the pipeline recognises a redelivery. A capture the server already acknowledged has
no queue row left to recognise it by, so the sweep also consults retained content, which is keyed by
the same envelope UUID and outlives the queue. Losing that record is bounded and safe: the capture is
offered again under an unchanged identity and deduplicates server-side.

Extraction reads `sender` and the structured `attributes` map. It does not read `subject` or `body`,
and [ADR-0010](../decisions/0010-fact-only-event-extraction.md) records why: those are free text no
adapter has interpreted, and deriving facts from them would make extraction less private and less
deterministic. The notification adapter therefore reports `attributes.sender` only when Android has
structurally identified one through `MessagingStyle`, and reports nothing when a notification carries
nothing structured. The notification title is never reported as a sender; it is the headline every
notification has, not a party the posting application named.

What a capture said therefore stays on the device that captured it. The permanent encrypted archive
keeps every text field Android supplies whole: title, short and expanded text, conversation and
historic messages, text lines, subtext, summary, senders, package id, notification key, group key,
summary flag, post and capture times. Uploads still carry the older envelope fields and length
limits. The inbox reads the archive through `getArchivePage`, which spans every profile that has
used the phone and needs no prepared tenant or account, so signing out still reads everything. Pages
are keyset ordered by `(capturedAt, profileId, id)`, date bounds narrow the scan in SQL, and
decryption happens outside the capture lock so a page read never stalls the notification listener.
Rows that fail to decrypt stay marked `unreadable`; rows saved intact but above the display read
limit are marked `too-large`, separate from `unreadable`, and one such row never stops its page.
Each page carries `quiet`, true only when a recorded quiet decision was `dismissed` or `snoozed`, so
Quiet is not guessed from Needs you and one message can be in both lists. Derived-only local rows
get archive placeholders through `recordDerivedOnlyArchiveEntries` so they stay listed; the local
`archive_placeholder_sync` table records which rows were already offered, so later launches do not
resend every identifier. Derivation reads metadata without decrypting through
`getArchiveMetadataPage`, skips rows already derived at the current normalizer and extractor
versions, and asks `getArchiveEnvelopes` to decrypt only the rest, also outside the capture lock.
Decrypted values stay on the device and are never written to logs, JavaScript storage, or the
network. A failed archive or read-back never lets a quiet rule clear the notification.

`getArchiveItem(profileId, id)` reads one archived message by profile and archive id without an
account or prepared tenant; `getArchiveItems` decrypts only selected rows. Removing or restoring a
message from the visible inbox is a local `hidden_archive_items` row keyed by profile and archive
id, so it works signed out and without a derived event; the archive row and its text stay intact.
`archiveInbox.ts` exposes these as `getArchiveInboxItem`, `removeArchiveInboxItem` and
`restoreArchiveInboxItem`.

The archive inbox read in `features/inbox/api/archiveInbox.ts` applies app, category, date and
reason filters while scanning the archive, not just the loaded page. App and category filters use
`getArchiveInboxMetadataPage` and the local derived store to narrow each metadata page before any
decryption, then ask `getArchiveItems` only for matching or unprocessed rows; a row with no local
derived record is kept as a candidate rather than dropped, and belongs to unfiled until classified.
Each call checks at most 200 messages and returns results so far with a cursor, so a rare match or a
filter with no matches does not scan the whole archive in one call; a page can be empty while
`hasMore` is true. An unfiltered All or Quiet page asks the archive for only the messages that page
needs, so opening it decrypts the rows shown instead of a whole scan batch. Quiet is filtered in the
archive query itself, before any row is decrypted. `listArchiveTotals(filter)` returns exact
visible category counts, unfiled count and the full app list, optionally narrowed by app, source
kind and date: counts come from the local derived store and the archive's visible count,
unprocessed rows are counted as unfiled with only their envelopes decrypted to name their app, and
hidden group summaries are subtracted once without binding their ids into SQL. Removed messages are
read by their saved hidden ids through `getArchiveItems`, so the Removed list never scans or
decrypts the whole archive. `source_items` has indexes on `archive_id` and `id` in the local schema
for those lookups. `getStorageStatus`
reports free space and the low-space warning below 500 MB free with a 64 MB write reserve. A
storage-full upgrade failure is reported as `DEVICE_STORAGE_FULL` so the app says to free up space;
existing rows stay untouched for a retry. `getApplicationIcons` returns small PNG data URIs read
from the phone's package manager for package names, and `getDefaultSmsPackageName` gives the phone's
SMS app package through `Telephony.Sms.getDefaultSmsPackage` for the Texts icon; both stay on the
device and uninstalled packages are omitted for a letter tile. `resolveSourceApp` checks whether the
app that sent a message can be opened (the notification package, or the default SMS app for texts)
without starting it, and `openSourceApp` starts its launcher screen; missing apps, packages with no
launch screen, unsupported source kinds and an activity that disappeared return `unavailable` with
a reason, so the message screen can hide or explain the button. Other platform exceptions such as
`SecurityException` propagate from the native module to the JavaScript wrapper, which logs them and
returns `launch-failed`. Nothing about the message or package is logged with the launch call.

The legacy upload queue is still read in batches of 50 per pass, oldest first, so a large backlog
does not load all at once; acknowledged rows leave the queue and the next pass continues with the
next batch.

The native stores use AES-256-GCM ciphertext in SQLite under a per-tenant key that is
non-exportable Android Keystore material; tenant/envelope identity is authenticated as associated
data. Capture adapters assign the envelope UUID once before archiving and enqueueing. The permanent
`capture_archive` keeps the encrypted envelope and the full device record with no expiry, count cap
or delete path, and a capture is saved only after the archive write can be read back. The legacy
upload queue holds temporary pointer rows for the upload path: it retains the UUID across restarts
and retries, expires rows seven days after capture, enters an explicit failed state for terminal
responses or exhausted retries, and deletes a row only when `/api/ingest` returns `202` with a
validated `{ accepted: true, durable: true, id }` acknowledgement for the same envelope. None of
those queue operations removes an archived capture. Only an explicit account deletion removes the
Keystore key and tenant rows; sign-out, switching accounts and device revocation never do.

Capture survives a closed app; delivery used to not. The listener is bound by the system, so the
encrypted archive fills whether or not Relay is running, but `syncDeviceCaptures` ran only on mount
and on `AppState` becoming `active`. Delivery now also runs from a WorkManager-backed headless
JavaScript task
(`expo-background-task`) calling the same `syncDeviceCaptures`, so there is one upload path with two
triggers. It is opt-in, with its switch on the legacy notification source screen
(`/sources/notifications`), and unregistered rather than short-circuited when switched off.
WorkManager's floor is a fifteen-minute inexact interval and Doze stretches it further, so the
promise is delivery without opening the app, never immediate delivery. A background run with no
session records that and stops rather than retrying. Relay runs no foreground service.
See [ADR-0018](../decisions/0018-background-capture-delivery.md). Relay asks for a
battery-optimization exemption through the "Run in background" switch described under
[Running In The Background](#running-in-the-background); declining it never blocks saving rules or
capturing messages ([ADR-0029](../decisions/0029-run-in-background.md)).

`READ_SMS` and `RECEIVE_SMS` are sensitive Google Play permissions. Google documents possible
exceptions for device automation and SMS-based money management, subject to review. MVP therefore
uses sideload distribution and prominent consent. Non-SMS builds remain an architectural
requirement for later Play distribution.

## Acting On A Notification

**Relay cannot stop a notification making a sound, and no permission a user can grant will change
that.** `onNotificationPosted` is delivered after the system has ranked, posted and alerted, so by
the time Relay sees a notification the phone has already rung. The listener's entire mutation surface
is `cancelNotification`, `snoozeNotification`, `cancelAllNotifications`, `setNotificationsShown` and
`requestInterruptionFilter`: remove it, hide it for a while, remove everything, mark it seen, or
change device-wide Do Not Disturb. None of those is per-notification and pre-alert.

The pre-posting hook, `NotificationAssistantService.onNotificationEnqueued` returning an `Adjustment`
with `KEY_IMPORTANCE`, is `@SystemApi`. Neither class is in the public `android.jar` an app compiles
against — verified against `android-36`, whose `android/service/notification/` package contains
`NotificationListenerService`, `StatusBarNotification`, `ConditionProviderService`, `ZenPolicy` and
`Condition`, and neither of the two a pre-posting adjustment needs. A sideloaded app cannot implement
one.

So an authorized rule does one of two things, both after the fact:

| Action    | Call                          | Effect                                               | Reversible |
| --------- | ----------------------------- | ---------------------------------------------------- | ---------- |
| `snooze`  | `snoozeNotification(key, 2h)` | Removed from the shade; Android brings it back later | Yes        |
| `dismiss` | `cancelNotification(key)`     | Cancelled; nothing brings it back                    | No         |

`snooze` is what a newly reviewed rule gets, because a rule just out of its observation window is the
one most likely to still be wrong and a two-hour delay is recoverable where a cancellation is not.
The first matching rule decides, in snapshot order, whatever its action — one verdict per
notification, mirroring how one rule claims a capture.

Where Relay cannot act, it hands over the control that can. The quiet screen lists the applications
the tenant's own rules name and opens each one's Android notification settings
(`ACTION_APP_NOTIFICATION_SETTINGS`), which is the only thing on the device that stops the sound.

Which of the two a rule does is chosen when its dry run starts, as two separate controls rather than
one with a default: the choice between reversible and not is the whole decision. Changing it restarts
the window.

**Authorization lives beside the revision, not on it.** A filter revision is immutable --
`filter_rules_enforce_immutability` refuses every update to `filter_rules` -- so the original
`dismiss_source_notification` and `dismissal_dry_run_completed_at` columns could never have been
written after insert, which is the likeliest reason nothing ever read them. They are dropped.
`notification_dismissal_authorizations`, keyed by `(user_id, filter_rule_id)`, holds the action, the
window, the evidence and `authorized_at`, the same way `hidden_inbox_events` sits beside
`relay_events`. Keying it to a revision rather than a series makes withdrawal on edit automatic.

**No observation window is required.** A rule can be authorized immediately and its action changed
in place; the dry run stays as something a reader may choose. A notification Relay clears was
captured and retained _before_ it was cleared, so what is lost is the row in the shade rather than
the information ([ADR-0021](../decisions/0021-direct-quiet-authorization.md)). The exception is an
**ongoing** notification -- a call, a route, a download, a media player -- which the listener never
acts on, because Relay stores a notification's text and not its actions or its session.

**Authorization is the database's; the device holds a cache.** A rule may act only when
`authorized_at` is set, and the only writers are `start_notification_dismissal_dry_run_v1`,
`complete_notification_dismissal_dry_run_v1` and `set_notification_dismissal_v1`. They validate only
that the plan has something to decide with -- a deterministic part, a semantic one, or both; the
explicit application predicate #38 required was dropped by
[ADR-0020](../decisions/0020-unscoped-quiet-rules.md). They measure the dry-run window on the server clock between two
calls; and each writes `audit_log` in the same statement. The app writes the resulting snapshot
natively with a monotonic revision, one write at a time, so a sync that loses a race cannot
reinstate withdrawn authorization. It writes it on launch, each time the app comes to the
foreground, and whenever Quiet is open. A change that withdraws a rule -- pausing or editing it in
Rules, or switching its quiet action off -- reaches the device before the database; granting reaches
the device only after the database records it (`features/silence/api/silenceSnapshot.ts`).

**What the device may evaluate is narrower than what a rule may say.** The decision runs in a
system-bound process with the app dead, holding a `StatusBarNotification` and nothing else, so
`compileNotificationSilenceRule` flattens a plan into a bounded disjunction of literal tests over
`source.applicationId`, `source.kind` and `subject` — the fields reliably present at that moment. It
refuses negation, `sender`, `body`, `category`, `attributes.*`, and anything exceeding 16 clauses or
16 tests per clause, each with a reason the UI states. Text comparison mirrors `evaluateFilterPlan`
exactly — NFKC, collapse the JavaScript `\s` class, trim, lowercase `en-US` — and both suites assert
the same vectors. A rule can be authorized server-side and still refused here; that is reported
rather than hidden.

**A rule may name no application at all.** A plan with no deterministic part compiles to a rule with
no clauses, which every captured notification satisfies, and the model decides each one. The
compiled rule carries an explicit `unscoped` flag that the contract and the Kotlin parser both check
against `clauses.length == 0`, because an empty disjunction read as "matches everything" is
fail-open. The capture list (every app except those turned off) still bounds the reach. See
[ADR-0020](../decisions/0020-unscoped-quiet-rules.md).

**A rule that asks a model acts on a later pass.** A plan may carry a semantic clause, with or
without a deterministic part, and the compiled rule is marked `awaitsModel`. The listener cannot reach an
endpoint — it is a system-bound process with no session — so such a notification is recorded as
`awaiting-model` and left alone. The next time the app runs, on open or on the background delivery
task, `resolvePendingSilences` asks the endpoint the reader configured and hands the answer to
`resolveNotificationSilence`, which re-reads the rule, the kill switch and the application scope
before touching anything. The notification is found again by re-deriving capture identity across
`activeNotifications` with the same function that recorded it, so no notification key is stored. A
notification already gone by then is recorded as `no-longer-posted` rather than claimed as quieted,
and a model that does not answer leaves the candidate for a later pass. Where a rule has a
deterministic part, it bounds both the rule's scope and how often a model is asked anything; an
unscoped rule asks about every notification Relay captures. See
[ADR-0019](../decisions/0019-device-semantic-evaluation.md) and
[ADR-0020](../decisions/0020-unscoped-quiet-rules.md).

Scope is the capture list intersected with the applications a rule names, or the whole capture list
for an unscoped rule ([ADR-0020](../decisions/0020-unscoped-quiet-rules.md)). Every app is on that
list by default except apps the person turned off, which is the only per-app control
([ADR-0027](../decisions/0027-all-apps-on.md); it supersedes ADR-0023's rule-named capture gate, so
authorizing quiet no longer changes the list, and saving an enabled rule only turns back on a
turned-off app it positively names). A notification from a turned-off app, or an ongoing, media,
navigation or progress
notification skipped by capture policy, is never evaluated and never recorded, so the ledger can
only ever hold applications Relay captures.

The dry-run ledger is device-local, plaintext and content-free: application id, rule id, capture
identity, verdict, time. No title, no text, no sender, and it is never uploaded. It is bounded to
1000 rows and thirty days, oldest dropped first, and keyed by the capture identity the same function
derives for the capture — which is what makes an outcome reviewable against an item a person
recognises. The verdict is written **before** the notification is touched: afterwards the row is the
only remaining evidence, so a crash between the two leaves a record of an act that did not happen
rather than an act with no record.

Three stops, all immediate. A tenant-wide kill switch stored apart from the snapshot so engaging it
is one preference write that waits on nothing; turning an application off in the capture list, which
is the per-application control because Relay never quiets a notification it does not capture; and
revoking listener access, which unbinds the service. A model's answer is checked against the kill
switch and the capture list as they are when it arrives, so an application turned off while a model
was thinking is not acted on. A matched rule that is not acted on is recorded as `declined`,
so a stop is distinguishable from the rule having stopped matching. Editing a rule writes a new
revision with authorization withdrawn, because the evidence a person reviewed was evidence about the
rule as it was written then.

Relay quiets only notifications that arrive while it is listening, and never goes back to clear older
ones in bulk. The sweep on connect captures what is already in the shade but does not quiet it, so
granting access again does not clear a backlog.

Hiding an inbox row (`hidden_inbox_events`) is none of this. It removes a row from Relay's own inbox
and never touches the device. `features/inbox/models/dismissalBoundary.test.ts` asserts structurally
that no inbox surface can reach the cancel or snooze capability, and that nothing in the module
reaches for the pre-posting hook, so neither can be acquired by accident. See
[ADR-0017](../decisions/0017-notification-dismissal-after-posting.md).

## Running In The Background

Android can defer background work when a phone sits idle: Doze and app-standby buckets hold
WorkManager jobs until a maintenance window, which delays sorting a message that arrived with the
screen off. Relay declares `android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` in both Android
build profiles and offers a "Run in background" switch in Settings and first-time setup that asks
Android for an exemption. The switch shows Android's real state through
`isIgnoringBatteryOptimizations` (`PowerManager.isIgnoringBatteryOptimizations`), and tapping it
calls `openBatteryOptimizationPrompt`, which opens `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`
for Relay and falls back to `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` when the direct prompt is
unavailable. The screen re-reads the state when it resumes after the prompt.

The exemption is advisory and opt-in. Declining or leaving it off never blocks saving rules,
capturing messages, registering the background task or opening the app; no capture or rule-save path
reads the state. Relay still runs no foreground service; if the exemption does not make sorting fast
enough on an idle phone, a permanent foreground service would be a new decision. Android does not
promise instant execution even with the exemption, so arrival-to-sorted latency is measured with
the exemption off and on. `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` is a Google Play restricted
permission; sideload/local-only builds are unaffected. See
[ADR-0029](../decisions/0029-run-in-background.md).

## Sideload SMS Capture

SMS capture is capability-driven and inbox-only. The legacy Android SMS source screen
(`/sources/sms`) reports the build variant, whether the APK actually declares both SMS permissions,
whether Android currently grants both, the capture pause state, exact sender allowlist, and
encrypted SMS queue count; Settings shows the Texts switch only once SMS capture has been used.
Relay shows a persistent disclosure before its consent checkbox and permission action. It configures
capture as paused before opening Android's runtime prompt without flipping the visible user control,
and enables it only if both permissions are granted. Capability refreshes are ordered so a stale pre-permission snapshot
cannot turn the pause control back on after a successful enable.

Relay queries only `Telephony.Sms.Inbox.CONTENT_URI` and allowlists the `_ID`, `ADDRESS`, `BODY`, and
`DATE` columns. It does not query sent messages or the general SMS collection. Sender entry can open
Android's system phone-number picker, which grants Relay temporary access to only the selected phone
row; Relay does not request `READ_CONTACTS` or enumerate the contacts database. The selected number
remains a draft in the review dialog until save commits an exact normalized snapshot to the native
allowlist. Paused saves stop there; active saves then run a best-effort inbox sync. After the allowlist
commit, the configured selection remains visible in the review dialog if sync fails, and cancel or
back does not roll it back. Relay reports that contacts were saved but existing inbox sync failed;
Retry reruns inbox sync without changing the allowlist. Canceling still discards uncommitted draft
edits. There is no manual sender text field. Phone-like senders are compared after removing visual
separators. On devices whose SIM, network, or locale country is Pakistan, known equivalent mobile
forms such as `+923001234567`, `03001234567`, and `923001234567` canonicalize to the same `+92` value
before exact comparison; unrelated short/nonnumeric senders are not fuzzily matched. Alphanumeric
sender IDs are compared case-insensitively. At least one exact sender is required. The first consented
sync reads inbox rows oldest-first and considers matching inbox rows until the encrypted queue's
existing 500-item/2-MiB bound is reached. Later syncs use the highest observed provider `_ID` as a
cursor. Changing the normalized sender set resets that cursor so previously skipped rows can be
reconsidered under the new explicit allowlist; stable envelope IDs and queue deduplication prevent
duplicate captures.

Provider `_ID` is the source `externalId`. The envelope UUID is deterministic over `sms`, a random
installation-local source account UUID, and that provider ID. This prevents retries or a broadcast
follow-up from changing identity and prevents equal row numbers on two phones from colliding. The
encrypted device record keeps the whole SMS body, sender, date and provider row ID without
shortening; the upload envelope keeps the earlier 32,768-character bound. The inbox cursor advances
only after the archive write and read-back succeed, so a full disk or failed save leaves the row to
retry. The `SMS_RECEIVED` receiver never treats broadcast PDU content as a durable record; it
schedules a short provider follow-up, which creates envelopes only after the message has a provider
ID. Foreground and app-resume sync uses the same reader and identity path. When the sync job captures at
least one text, it emits the same capture event as the notification listener so a running app can
show the text without leaving the screen.

Every provider query and cursor iteration rechecks both permissions. A missing or revoked permission
persistently pauses capture before returning, so restoring permission does not silently resume reads.
The receiver and scheduled job also exit before access when capture is paused, configuration is
absent, or permission is missing. Users can pause before new reads and can delete only queued SMS;
notification queue rows and the shared Keystore key remain intact.

Debug sideload builds emit content-free diagnostics for receiver entry, declaration/grant state,
configuration presence, pause state, scheduling result, and job failures. These diagnostics never
include sender, body, broadcast PDU data, or decrypted queue content. The receiver ignores PDU
content and only schedules the protected, non-exported `JobService`; the service always calls
`jobFinished` in `finally` once asynchronous work begins.

The reusable local module manifest contains no SMS permission, receiver, or job-service declaration.
`app.config.ts` is the sole flavor boundary: the `sideload` variant adds `READ_SMS`, `RECEIVE_SMS`,
the protected SMS receiver, and its non-exported job service; `development` blocks both permissions
and adds neither component. A later Play-safe profile must extend the permission-free branch rather
than modifying the module manifest. The checked-in build gate verifies both public configs and fails
if SMS permissions return to the reusable manifest.

iOS does not expose equivalent arbitrary notification or SMS ingestion. iOS scope is Gmail and
Relay's own inbox.

## Development And Sideload Builds

Relay uses two internal Android APK profiles. Both use Node.js 22.23.2, pnpm 11.23.0, EAS CLI 22.3.0,
and the EAS `development` environment. Generated `android/` and `ios/` directories remain ignored;
Expo Continuous Native Generation recreates them from app config and the local Expo module.
EAS `corepack` remains disabled because its shim conflicts with the builder's pinned pnpm installer.
The approved EAS project is [`@harcoleis-team/relay`](https://expo.dev/accounts/harcoleis-team/projects/relay),
with project ID `abda47b3-6e3d-43db-94de-bea147723388`.

| Profile       | Purpose                         | Developer tools | SMS permissions                    |
| ------------- | ------------------------------- | --------------- | ---------------------------------- |
| `development` | Custom client for Metro and IDE | Included        | Explicitly removed during prebuild |
| `sideload`    | Internal permission-bearing APK | Excluded        | `READ_SMS` and `RECEIVE_SMS`       |

Only a JavaScript debug runtime, or a release build carrying the local-only flag below, may enter the
app without authentication. On Android, both internal variants use a stable synthetic tenant for
this local path. The permission-free `development` variant can diagnose notifications; the `sideload`
variant can diagnose notifications and SMS after the same disclosure, sender allowlist, and Android
runtime consent required outside diagnostics. Release sideload builds still require authentication
unless the local-only flag is on. Local mode never uploads or registers a device without a real
session, but on open and resume it still checks the SMS inbox for missed texts and derives local
captures. An unauthenticated local startup preserves its encrypted queue for diagnostics. A real
session, or any startup where local access is unavailable, deletes the synthetic key, queue, and
source configuration before refreshing capabilities or starting authenticated sync. Authenticated controls therefore require a fresh disclosure and configuration.
Native tenant preparation also clears a different previously configured tenant before local or
authenticated capture begins, including after unexpected session loss. Navigation and authenticated
sync remain blocked until native tenant preparation succeeds. Generation ordering prevents
superseded authentication transitions from mutating current capture keys, queues, or configuration.
Native queue and configuration methods also reject tenant IDs and preparation generations that do
not match the latest prepared auth epoch.

Notification source selection queries only activities declaring the launcher intent through an
explicit package-visibility `<queries>` entry. Relay does not request `QUERY_ALL_PACKAGES`. Installed
app labels and the complete launchable-app list remain on device and are never logged or uploaded.
For authenticated captures, the selected package ID becomes `source.applicationId` provenance and is
uploaded only with a captured envelope.

Development-local diagnostics decrypt ready queue entries in pending state inside the Kotlin module,
parse them natively, and bridge only source-specific minimized fields plus non-content queue metadata
to the focused viewer. Notification previews include sender, subject, body, application ID, and
capture time. Sideload SMS previews include sender, body, and capture time. Both include stable
capture envelope ID and retry-attempt count for navigation and diagnostics. Pending status is derived
from the native ready-row query and is not a separate bridge field. Full decrypted envelopes and all
other envelope fields never cross the diagnostic bridge; full envelopes remain available only to the
authenticated sync path. Polls are serialized, stale results are ignored, and preview state is
cleared on screen blur, app backgrounding, and unmount. While the viewer is focused, Android
`FLAG_SECURE` blocks screenshots and recent-task previews; cleanup removes the flag. No preview or
enumerated app-list data is logged or persisted by the viewer. Decryption never creates a missing
tenant key, and queue reads are serialized against tenant cleanup. See
[ADR-0009](../decisions/0009-local-android-capture-diagnostics.md).

Run the checked-in configuration gate before any build:

```bash
npx pnpm@11.23.0 --filter @relay/mobile build-config:check
```

Run EAS commands from `apps/mobile`. Authenticate interactively, link the project to its approved
Expo owner, and keep the generated nonsecret EAS project ID in `app.config.ts`. Never commit an Expo
access token or Android keystore:

```bash
npx --yes eas-cli@22.3.0 login
npx --yes eas-cli@22.3.0 init
```

Configure these project-scoped plaintext values in the EAS `development` environment through the
Expo dashboard. They are embedded in the APK and therefore are not secrets:

- `EXPO_PUBLIC_API_URL`
- `EXPO_PUBLIC_SUPABASE_URL`
- `EXPO_PUBLIC_SUPABASE_ANON_KEY`

Never create `EXPO_PUBLIC_SUPABASE_SERVICE_ROLE_KEY` or upload server credentials to EAS. Build each
profile only from a clean reviewed commit:

```bash
npx --yes eas-cli@22.3.0 build --platform android --profile development
npx --yes eas-cli@22.3.0 build --platform android --profile sideload
```

Development and sideload build URLs are internal artifacts. Share only with named testers. Before
distribution, inspect the development manifest to confirm SMS permissions are absent and the sideload
manifest to confirm both SMS permissions are present. Record build IDs, commit SHA, profile, package,
and tester owner in issue #10; never record credentials or source content.

### Local-Only Release Builds

Set `EXPO_PUBLIC_RELAY_LOCAL_ONLY=enabled` to run the existing local mode in a release build: no
account is required, notification and SMS capture use the stable synthetic local tenant, and upload
is disabled. Opening the app lands on the Inbox instead of Today, and opening or resuming it checks
the SMS inbox for messages that arrived while Relay was stopped. The flag is off unless its value is
exactly `enabled`; builds without
it behave as before. `app.config.ts` fails the build when the flag is on and either
`EXPO_PUBLIC_SUPABASE_URL` or `EXPO_PUBLIC_API_URL` is set to a non-empty value, so a local-only APK
carries no Supabase or Relay API address. Use the `sideload` variant to keep SMS permissions; the
`development` variant still omits them. Both variants declare the battery-optimization permission
for the "Run in background" switch ([ADR-0029](../decisions/0029-run-in-background.md)). Local-only builds register
`relay.background-capture-sync` while an enabled local rule or pending filing work exists, and the
listener requests the same immediate worker on each saved capture so sorting runs with Relay closed
([ADR-0028](../decisions/0028-background-sorting-local-only.md)). The native listener reads the
build flag from manifest meta-data `com.redsteadz.relay.localOnly`, written only for local-only
builds; missing is hosted. `EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS=disabled` still forces the
authenticated release path even if the local-only flag is set.

Sources: [EAS profiles](https://docs.expo.dev/build/eas-json/),
[APK builds](https://docs.expo.dev/build-reference/apk/),
[monorepo builds](https://docs.expo.dev/build-reference/build-with-monorepos/), and
[build lifecycle hooks](https://docs.expo.dev/build-reference/npm-hooks/). SMS implementation follows
Android's [`Telephony.Sms` provider contract](https://developer.android.com/reference/android/provider/Telephony.Sms),
[`SMS_RECEIVED_ACTION` contract](https://developer.android.com/reference/android/provider/Telephony.Sms.Intents#SMS_RECEIVED_ACTION),
and [runtime permission workflow](https://developer.android.com/training/permissions/requesting).
