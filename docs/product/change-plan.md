---
status: proposed
owner: product
last_verified: 2026-12-28
---

# Local-First Change Plan

How the app gets to the [Product direction](direction.md). Nothing here starts until the product
owner approves it. Each step is its own set of small PRs, and each is releasable alone.

## Order

1. **Stop losing messages.** Add one permanent encrypted archive on the phone. Capture writes to it
   first, quieting waits for that write, and existing data is copied in before anything old is
   removed. The inbox reads the archive, in pages. Uploads keep working during this step.
2. **Decide on the phone.** Categories, rules, quieting, hidden items and history read and write
   local tables. A signed-in phone imports what its account holds once.
3. **Remove the server from the app.** Uploads, sign-in, registration, payments and hosted AI leave
   the app. The upload queue goes with them. The paused server code stays in the repository.
4. **New interface.** Build the look the product owner picked, with one home per setting. Remove the
   receipt components.

Storage comes first because uploading is what empties today's queue. Without it, capture stops.

## Rules For The Archive

- Identity covers every text field that is stored. Today the fingerprint covers title, short text and
  sender ([ADR-0011](../decisions/0011-notification-capture-identity.md)), so two messages that differ
  only in their expanded text would count as one and the second would be dropped.
- A repeat of the same notification is recorded as another arrival with its own time, not discarded.
  A listener reconnect that sees the same posting again is not a repeat.
- Group summaries are stored but not listed when their children were captured. Today they are
  always skipped, which loses the message when an app posts only a summary.
- Migration leaves the old rows in place until every one is accounted for in the archive.

ADR-0011 is amended in the change that implements these rules.

## Done When

- Every expected-failure test listed in [testing](../operations/testing.md) passes as a normal test.
- An upgrade from a seeded old install keeps every row.
- A fresh install works in airplane mode, from first notification to a saved rule, on the emulator.
