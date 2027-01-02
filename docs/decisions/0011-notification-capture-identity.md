---
status: accepted
date: 2026-08-31
last_verified: 2027-01-02
owners: mobile
---

# ADR-0011: Notification Capture Identity Includes Every Stored Text Field and Post Time

## Context

Android capture adapters assign one envelope UUID before enqueueing, and the pipeline deduplicates on
that identity. SMS derives it from a provider row `_ID`, which names an immutable record, so a retry
or a broadcast follow-up cannot change what the identity refers to.

Notification capture reused that shape over the posting package and Android's notification key. A
notification key does not behave like a provider row. Android reuses one key while rewriting the
notification in place, which is the ordinary mechanism for unread counts, progress, and group
summaries. An edited notification therefore re-entered the pipeline under an existing envelope ID
carrying different facts. Deduplication correctly refused it as `fact_integrity_conflict` and parked
it in the dead-letter store.

Observed on a hosted device: one Gmail group summary stored at `21:19:10Z`, then dead-lettered at
`21:27:55Z` when the same key was rewritten as new mail arrived. Every notification edit after the
first failed this way, so any messaging application would dead-letter continuously.

The first revision of this decision fingerprinted only the visible title, short text and structured
sender, and excluded post time. Under [ADR-0024](0024-local-only-keep-everything.md) that still lost
content: expanded text, conversation history, text lines, subtext, summary and senders could change
without changing identity, a repeat posting with new content under the same slot was collapsed, and
group summaries were never captured at all.

## Decision

Notification envelope identity is deterministic over:

- the posting slot: package name and Android notification key;
- every text field stored for the capture: title, short text, expanded text, big title, text lines,
  conversation and historic messages (sender, text and time), subtext, summary text, info text,
  conversation title, structured sender and sender list;
- the app's group key without Android's system override group key, and the group summary flag; and
- post time, except for ongoing and progress notifications.

A new posting at a new post time is therefore a new arrival with its own capture time, even when the
text matches an earlier one. A listener reconnect that re-reads the same posting with the same key
and post time reproduces the same identity and adds nothing. Identity uses the app's own group key
string without Android's system override group key, so regrouping an ordinary notification after
capture keeps its identity; a group summary whose Android key gains the override suffix, and any row
first captured while an override was already set, can be saved once more after this change.

Ongoing and progress notifications (`FLAG_ONGOING_EVENT`, `CATEGORY_PROGRESS`, a progress maximum
above zero, or an indeterminate progress bar) are the exception to the repeat rule. A notification
builder always writes progress extras, set to zero and not indeterminate, so the presence of those
extras alone does not mean progress. Downloads and media players repost themselves constantly, so
post time is excluded from their identity and they are stored again only when their text changes.
Quiet rules keep their earlier guard: only `FLAG_ONGOING_EVENT` is left alone.

Every text field Android supplies is extracted whole into the encrypted device record. The upload
envelope keeps the same fields and length limits as before, so step 1 does not send new text or
longer fields off the phone. Group summaries are captured and archived like any other notification,
not queued for upload, and hidden from the listed inbox page only while a child from the same group
was captured.

Source items remain immutable observations. An edited notification or a repeat becomes a distinct
source item rather than a new version of an existing one. Versioned source items were rejected:
they require a schema and pipeline change to express a distinction no consumer reads.

## Consequences

An unchanged redelivery stays idempotent. An edit, a repeat posting and a message that differs only
in expanded text or conversation history each become their own observation instead of a dead-letter
or a silent drop. Downstream consumers may see several source items describing one evolving
notification and must treat them as separate observations of the same slot.

Identity changed shape, so envelope IDs minted before this amendment do not match IDs minted after
it for the same notification. Dead-lettered items carrying an older identity conflict again if
replayed and are discarded rather than retried. Archived rows keep their old IDs and remain readable.

This decision covers notification identity only. SMS identity continues to follow the provider row
described in [Android notifications and SMS](../integrations/android.md). Its device record keeps
the whole body, sender, date and provider row ID with no shortening, while the upload envelope keeps
the earlier length bound.

## Sources

- [Android notification and SMS integration](../integrations/android.md)
- [End-to-end data flow](../architecture/data-flow.md)
- [Android notification grouping](https://developer.android.com/develop/ui/views/notifications/group)
- [Android MessagingStyle messages](https://developer.android.com/reference/android/app/Notification.MessagingStyle.Message)
