---
status: accepted
owner: product
last_verified: 2026-12-28
---

# Product Direction

Set by the product owner on 2026-12-28. Where any other document, ADR, issue or code comment
disagrees with this page, this page wins and the other record is stale.

## Rules

1. **Local only.** Every notification, setting, rule and decision is made and stored on the phone.
   Relay hosts nothing and needs no account.
   [ADR-0024](../decisions/0024-local-only-keep-everything.md)
2. **Nothing is lost.** Relay never deletes or shortens what it captured. Only the person can delete.
   [ADR-0024](../decisions/0024-local-only-keep-everything.md)
3. **Visual first, no receipts.** The interface explains itself by how it looks, not by paragraphs.
   [ADR-0025](../decisions/0025-visual-first-interface.md)
4. **One place per job.** Controls for the same thing live together, one step from where they matter.
   [ADR-0025](../decisions/0025-visual-first-interface.md)

## Where The Code Is Today

The app does not follow these rules yet. This list is what has to change, checked against `dev` at
`ec86a38`. Remove a line in the change that fixes it.

### Data that is lost

| Loss                                                                              | Where                                                            |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Message text is deleted after 30 days, 2000 items or 4 MiB, whichever comes first | `CaptureQueueStore.kt` `expireContent`, `trimContent`            |
| Only the short text is read; the expanded text (`EXTRA_BIG_TEXT`) never is        | `NotificationEnvelopeFactory.kt` `view`                          |
| Text over 4096 characters is cut                                                  | `NotificationEnvelopeFactory.kt` `MAX_BODY_LENGTH`               |
| Capture stops when 500 items or 2 MiB wait for upload, and the text is not kept   | `CaptureQueueStore.kt` `enqueue`                                 |
| A quiet rule can clear a notification that Relay failed to save                   | `RelayNotificationListenerService.kt` `onNotificationPosted`     |
| Text that fails to decrypt once is deleted                                        | `CaptureQueueStore.kt` `readContent`                             |
| Facts, events and categories are deleted after 30 days or 2000 captures           | `lib/local-store/retention.ts`                                   |
| Signing out, or preparing a different account, deletes everything                 | `lib/auth-context.tsx`, `RelayDeviceIngressModule.kt`            |
| Waiting captures are deleted after 7 days, sorted into the inbox or not           | `CaptureQueueStore.kt` `expire`                                  |
| A capture that fails 8 uploads, or one decrypt, is never read again               | `CaptureQueueStore.kt` `fail`, `lib/capture-queue.ts`            |
| Only the oldest 50 waiting captures are sorted into the inbox on each pass        | `CaptureQueueStore.kt` `readyRows`                               |
| The inbox shows the newest 200 items and has no way to load older ones            | `features/inbox/api/inbox.ts`, `localInbox.ts`                   |
| Message history inside a conversation notification is never read                  | `NotificationEnvelopeFactory.kt` `view`                          |
| SMS text over 32,768 characters is cut, and Delete queue discards waiting SMS     | `SmsEnvelopeFactory.kt`, `CaptureQueueStore.kt` `deleteBySource` |
| Quiet history is deleted after 30 days or 1000 decisions                          | `CaptureQueueStore.kt` `trimSilenceOutcomes`                     |
| A repeat, or a message that differs only in expanded text, counts as a duplicate  | `NotificationEnvelopeFactory.kt` `contentFingerprint`            |
| Group summaries are always skipped, even when an app posts nothing else           | `NotificationCapturePolicy.kt` `decide`                          |

Turning off upload alone would make this worse. Uploading is what empties the 500-item queue, so
without it capture would stop at 500. Storage has to change before, or together with, upload.

The inbox would stall even sooner, at 50. Each pass reads the oldest 50 waiting captures, and only an
upload removes them, so without uploads the 51st never reaches the inbox and is deleted after 7 days.

### Work that needs a server

Sign-in, the main inbox read, categories, saving a rule, authorizing a quiet rule, hiding an item, the
activity list and privacy settings all call Supabase or the hosted API.

### Interface

The receipt is the main visual idea (`ReceiptCard`, `ReceiptList`, `ReceiptScreen`, `ReceiptStage`).
Notification settings are spread over Sources, Quiet, Rules, Categories, Settings and Your data.

## Not Now

Gmail, provider actions, sync between devices, accounts, payments and hosted AI all need a server.
Their code stays in the repository, paused. Do not extend it, and do not let the app depend on it.

## Open Questions

- Which setting lives on which screen. The look is picked: Bento
  ([ADR-0025](../decisions/0025-visual-first-interface.md)).
- How someone moves their history to a new phone, since nothing is hosted.
