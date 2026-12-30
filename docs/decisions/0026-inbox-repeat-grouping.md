---
status: accepted
date: 2026-12-31
owners: backend
related:
  - 0024-local-only-keep-everything
---

# ADR-0026: Inbox Repeat Grouping

## Context

Repeated identical notifications, such as "Checking for new messages", filled the inbox with
duplicate rows. Decrypting every row of a local day to count exact repeats cost about 2 seconds per
page on the 20,000-capture seed, which is too slow for the inbox.

## Decision

- **Presentation only.** Grouping happens in the inbox read. Every capture remains its own encrypted
  archive row; nothing is deleted, hidden, merged in storage or skipped. Tapping a count lists every
  matching copy newest first.
- **Stored opaque key.** Add one nullable `repeat_key` column to `capture_archive`. For complete
  rows it stores a versioned device-wide Keystore HMAC (`v1`) over the app package (or `sms`), the
  display title source (group name, else sender, else headline) and the whole stored message text.
  The app label is not in the key. Sender is left out when there is a group name. A trailing message
  count such as `(3 messages)` is stripped from group titles and the key; `(3 people)` is kept.
- **Local calendar day.** The read groups by `repeat_key` and the captured local calendar day in the
  device timezone, not UTC.
- **Complete rows only.** Incomplete, unreadable, too-large, derived-only and unkeyed rows stay
  single rows.
- **Save before key, key never blocks save.** New captures compute the key before encryption; a key
  failure stores a null key and never blocks the capture. Legacy complete rows are backfilled in
  background keyset batches whose update writes only `repeat_key`. Failed legacy rows advance the
  cursor and stay ungrouped.
- **Counts and tags per list and filter.** All counts every copy; Quiet counts quiet copies; Needs
  you counts copies that need the reader; search, app, category and date filters count matching
  copies. Quiet shows only when every represented copy is quiet. Needs you shows when any
  represented copy needs the reader, with the count of copies that need the reader.
- **Authors.** Identical group-chat text from different authors groups into one row. The row names
  every distinct real author and each copy keeps its own author.
- **Sender correction.** `EXTRA_MESSAGING_PERSON` is the phone owner, not an author, so it is not a
  sender fallback. Saved archive rows are read with own-sender markers (`You`) removed and message
  counts stripped from titles, correcting old rows without rewriting stored content.

## Consequences

- First-page reads stay metadata-first: native SQL returns copy counts without decrypting copies,
  and only the representative copy and author metadata needed for a group-chat row are decrypted.
- Legacy rows stay single rows until the background backfill completes; they are never dropped.
- Older saves that stored the phone owner as sender are shown corrected from the read path.
