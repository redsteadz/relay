---
status: accepted
owner: product
last_verified: 2026-12-28
---

# Local-First Change Plan

How the app gets to the [Product direction](direction.md). The product owner approved step 1 on
2026-12-28. Steps 2 to 4 each wait for their own approval. Each step is its own set of small PRs, and
each is releasable alone.

## Order

1. **Stop losing messages.** Add one permanent encrypted archive on the phone. Capture writes to it
   first, quieting waits for that write, and existing data is copied in before anything old is
   removed. The inbox reads the archive, in pages. Uploads keep working during this step.
2. **Decide on the phone.** Categories, rules, quieting, hidden items and history read and write
   local tables. A signed-in phone imports what its account holds once.
3. **Remove the server from the app.** Uploads, sign-in, registration, payments and hosted AI leave
   the app. The upload queue goes with them. The paused server code stays in the repository.
4. **New interface.** Build the Bento look ([ADR-0025](../decisions/0025-visual-first-interface.md)),
   with one home per setting. Remove the receipt components. The product owner approved the detailed
   screens and the screen map on 2026-12-28. The inbox is built in Bento during step 1; the other
   screens wait for this step's own approval.

Storage comes first because uploading is what empties today's queue. Without it, capture stops.

## Rules For The Archive

- Identity covers every text field that is stored. Today the fingerprint covers title, short text and
  sender ([ADR-0011](../decisions/0011-notification-capture-identity.md)), so two messages that differ
  only in their expanded text would count as one and the second would be dropped.
- A repeat of the same notification is recorded as another arrival with its own time, not discarded.
  A listener reconnect that sees the same posting again is not a repeat.
- Group summaries are stored but not listed when their children were captured. Today they are
  always skipped, which loses the message when an app posts only a summary.
- Ongoing and progress notifications (`FLAG_ONGOING_EVENT`, or a progress bar) are the exception to the
  repeat rule. A download or media player reposts itself constantly, so these are stored again only
  when their text changes. No text is lost, and the archive does not fill with progress ticks.
- Nothing new leaves the phone during step 1. Uploads carry the same fields and length limits as
  today, and group summaries are archived without being queued for upload.
- Signing out or switching accounts never deletes or hides archived messages.
- Migration leaves the old rows in place until every one is accounted for in the archive.

ADR-0011 is amended in the change that implements these rules.

## Step 1 Slices

1. **Archive and migration.** The archive table, the one-time copy of existing rows, today's captures
   written to it first, and quieting that waits for the save. No expiry, limit, upload result or
   sign-out can remove an archived row.
2. **Full capture.** Every text field without shortening, the new identity, repeats, group summaries,
   and the text message cursor that waits for a save. Amends ADR-0011.
3. **Reading.** The inbox and derivation read the archive in pages, signed in or not, with incomplete
   and unreadable messages shown and a warning when space is low.

Slices are reviewed separately and reach a real phone together, after the upgrade check passes on the
emulator.

Requirements added in the slice 1 review:

- **Slice 1.** Revoking a device does not delete the archive; only deleting the account does. A failure
  to open the derived store is logged and does not stop the app from opening.
- **Slice 2.** A notification counts as saved only if the archived copy can be read back. An existing
  unreadable row must not let a quiet rule clear the only good copy. After a failed save, the
  notifications still on screen are captured again once saving works, without waiting for Android to
  reconnect the listener.
- **Slice 3.** The archive is read across every account that has used the phone, and with no account.
  Messages that have only derived rows get their archive placeholder, so they are listed. One oversized
  row must not stop its page from loading, and the read reports it as `too-large`, separate from
  `unreadable`: its text is intact, so the inbox must not suggest it is damaged. If the upgrade
  cannot finish because storage is full, the app says to free up space.

Requirements added in the slice 3 review:

- **Quiet means a rule acted.** The Quiet list holds messages whose recorded decision is `dismissed` or
  `snoozed`, not everything outside Needs you. A message can be in both lists.
- **Cost does not grow with the archive.** A derivation pass decrypts only messages not yet derived at
  the current versions. A read never holds the capture lock while it decrypts, because the
  notification listener waits on that lock.
- **A filtered read is bounded.** Date limits narrow the scan itself. One call examines a fixed number
  of messages, then returns what it found and a cursor, so a page can be empty with more to come.

## Done When

- Every expected-failure test listed in [testing](../operations/testing.md) passes as a normal test.
- An upgrade from a seeded old install keeps every row.
- A fresh install works in airplane mode, from first notification to a saved rule, on the emulator.
