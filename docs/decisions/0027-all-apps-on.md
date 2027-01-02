---
status: accepted
date: 2027-01-02
owners: maintainers
---

# ADR-0027: All Apps On By Default

## Context

On 2027-01-02 Hamees settled that Relay should not make a person know which apps to pick to receive
their notifications: every app is on by default, and the capture list only names apps turned off.
Sources moves into Settings as part of the same change.

Until this decision, the device kept an allowlist (`allowed_packages`) in
`relay-notification-capture`: an app not in the list was never captured, and a phone that had never
been configured reported itself paused. [ADR-0023](0023-naming-an-application-authorizes-capture.md)
let naming an app in a rule add it to that list, but it did not change the opt-in default: a
notification from any other app was ignored, and an update kept the old allowlist.

The listener reads capture settings with the app dead, so the policy has to stay a pure decision
over package name, notification fields and an on-device list. All-apps-on also changes what fills
the archive: live updates such as downloads, music controls and navigation repost continuously.

## Decision

- **Turned-off apps are the only list.** `NotificationCaptureSettings` stores `disabled_packages`
  instead of `allowed_packages`; an absent or empty set means every app is on, and apps installed
  later are on automatically. Relay's own package is never captured, and `configureNotificationCapture`
  refuses to write it into the disabled list.
- **Access is enough to start.** With no stored capture configuration, `notificationCapturePaused`
  is false and `prepareNotificationCaptureState` persists the prepared tenant id, so once Android
  grants notification-listener access the listener captures without a separate settings write. Only
  an explicit pause (`configureNotificationCapture(..., paused = true)`) pauses capture.
- **Upgrade turns every app on and keeps a deliberate pause.** The new settings read
  `disabled_packages` and ignore the legacy `allowed_packages` preference. That key is left in place
  untouched rather than deleted: rolling back to the previous version still finds the list it wrote,
  and an upgrade write that cannot succeed never throws inside the listener. A stored `paused = true`
  stays paused; a phone that never configured capture had no stored config and is not paused.
- **Saving an enabled rule that positively names a turned-off app turns it on.** A rule cannot
  account for an app the person turned off, so saving an enabled rule whose compiled plan positively
  names that app removes it from `disabled_packages`. A paused rule changes nothing, an app named
  only under `not` is ignored, and a global pause is left alone. A failure to rewrite capture
  settings is logged without failing the already-stored save; saving an ordinary rule writes no
  capture settings.
- **Delete all data keeps capture choices.** Deleting everything clears archived captures, queued
  messages, retained text, the quiet ledger and the active profile, but keeps `disabled_packages`
  and `paused`; capture therefore does not restart for every app after a delete.
- **Delete all data keeps deleted notifications deleted.** Deleting everything records a SHA-256
  marker of each active notification's key and post time, so the next connect sweep and unchanged
  live re-sends skip them, pruning markers once they leave the shade; only hashed ids and time are
  stored, never text, and an override group key does not change a marker for an ordinary
  notification, while a new or edited notification has a new post time and is captured. A regrouped
  group summary can come back once after Delete all data, because the posting marker uses the key
  and a summary's key includes the override. Pending failed-capture retries are cleared, and an
  unreadable shade or one unreadable notification is logged without failing the delete or losing
  the other markers.
- **Live and transient notifications are skipped.** `NotificationCapturePolicy.decide` skips
  ongoing notifications (`FLAG_ONGOING_EVENT`), foreground-service notifications
  (`FLAG_FOREGROUND_SERVICE`), media controls (the `transport` category or a `MediaStyle` template),
  navigation notifications (`navigation` category), and progress notifications (`progress` category,
  a positive progress max, or indeterminate progress), on both the live post and connect-sweep
  routes. Group summaries remain captured as before.
- **Scope of the model is unchanged.** All-apps-on changes what is saved on the phone only. A model
  still receives only messages a rule covers; an "Any app" rule is an explicit choice in a later
  step.
- **The capability reports turned-off apps.** The native module reports
  `notificationDisabledPackages` to JavaScript instead of `notificationAllowedPackages`, and
  `configureNotificationCapture` takes the disabled list.

## Supersedes

Supersedes the capture gate in [ADR-0023](0023-naming-an-application-authorizes-capture.md): capture
no longer depends on a list of allowed apps, because every app is on unless the person turns it off,
and authorizing quiet does not edit the list. Saving an enabled rule that positively names a
turned-off app still turns that app back on so the rule can see it. The manual per-app list remains
the control, now as apps turned off in Settings. [ADR-0020](0020-unscoped-quiet-rules.md)'s unscoped quiet rules still
operate over what Relay captures, which is now every app except the ones turned off and the skipped
live-update kinds.

## Consequences

- A fresh install or upgrade starts saving notifications from every app once listener access is
  granted (minus turned-off apps and skipped live updates). Privacy disclosures state this and that
  nothing goes to a model until a rule covers it.
- The old allowlist is ignored rather than converted into a turned-off list: an upgrade turns
  previously unlisted apps on too, as agreed, and leaves the old key for a rollback. A deliberate
  capture pause survives unchanged, and deleting all data leaves turned-off apps and pause intact.
- Native policy tests cover every skip reason and the upgrade read; the demo device stand-in
  mirrors the disabled list, delete-all retention and skip decisions for JavaScript tests.

## References

- [Android notifications and SMS](../integrations/android.md)
- [Product direction](../product/direction.md)
- [Privacy and data lifecycle](../security/privacy.md)
