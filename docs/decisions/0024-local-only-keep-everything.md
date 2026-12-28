---
status: accepted
date: 2026-12-28
owners: product
supersedes:
  - 0002-cloudflare-processing-boundary (for the current product; hosted code is paused)
  - 0007-shared-hosted-runtime (for the current product; hosted code is paused)
  - 0015-device-local-derived-store (retention limits and server precedence only)
  - 0018-background-capture-delivery (upload is no longer part of the product)
---

# ADR-0024: Local Only, And Keep Everything

## Context

Relay was built as a server product with a phone client. The phone captured, the server stored and
decided, and the phone kept a temporary copy. Every limit on the phone's copy came from that: it was
an outbox and a cache, so deleting from it looked safe.

The product owner reports that message text disappears from the app after a while and that this must
never happen. The code does this on purpose, in several places
([list](../product/direction.md#data-that-is-lost)).

## Decision

The phone is the only place Relay stores anything, and the only place it decides anything.

- **No account and no Relay server.** Capture, inbox, categories, rules, quieting and history work on
  a fresh install in airplane mode.
- **No upload.** Notification content does not leave the phone. The one exception is a model endpoint
  the person sets up themselves ([ADR-0019](0019-device-semantic-evaluation.md)). It is off by default.
- **No automatic deletion.** No age, count or size limit removes a capture, its text, or anything
  derived from it. Only an explicit action by the person deletes.
- **Save first, act second.** Relay may clear or snooze a notification only after its full text is
  committed to storage. If saving fails, the notification stays where it is.
- **Capture all the text Android gives.** Expanded text and message lines are kept, not only the
  one-line version, and nothing is shortened when it is stored.
- **A read failure is not a deletion.** A row that cannot be decrypted or parsed is kept and shown as
  unreadable.
- **Low storage is visible.** Relay tells the person. It never makes room by deleting.

Text stays encrypted with an Android Keystore key, and Android cloud backup stays off.

## Consequences

- History grows without a limit, so lists must be paged and reads indexed. Tests run against a store
  of at least 50,000 captures.
- Existing installs must be migrated in place. An update that loses rows is a failed release.
- Losing or resetting the phone loses the history. Moving it to a new phone is an open question in
  [Product direction](../product/direction.md#open-questions).
- The seven-day raw payload rule applies only to the paused hosted code.
- The hosted runtimes keep building and passing their tests, but get no new features.

## Rejected

- **Raise the limits.** A larger limit still deletes, only later.
- **Local first with sync now.** Sync adds the account, server copy and merge rules this removes.

Related: [Product direction](../product/direction.md), [privacy](../security/privacy.md),
[testing](../operations/testing.md).
