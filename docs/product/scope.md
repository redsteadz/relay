---
status: accepted
owner: product
last_verified: 2026-12-28
---

# Scope

[Product direction](direction.md) overrides this page.

## Now

- Android app, installed directly (sideload), with no account and no server.
- Notification capture for the apps a person chooses, with the full text kept until they delete it.
- SMS capture for chosen senders, in the sideload build only, after explicit consent.
- Categories, search, and rules that run on the phone.
- Quieting: a rule can clear or snooze a notification after Relay has saved it.
- Optional model for rules that need judgement, at an endpoint the person sets up. Off by default.

## Paused

The code stays in the repository and gets no new work: Gmail, Google Tasks, Nextcloud Budget, signed
webhooks, accounts, sync between devices, hosted AI evaluation and payments.

## Not Planned

- Reading other apps' notifications or SMS on iOS, which has no equivalent API.
- Google Play distribution of the SMS build.
- Actions taken without a rule the person wrote, or code supplied by a person.
- Team workspaces.

Related: [Android constraints](../integrations/android.md).
