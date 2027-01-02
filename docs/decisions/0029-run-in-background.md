---
status: accepted
date: 2027-01-02
owners: maintainers
---

# ADR-0029: Run In Background Without Battery Limits

## Context

[ADR-0028](0028-background-sorting-local-only.md) moved local sorting to a headless task that the
notification listener requests as expedited WorkManager work. That fixed sorting while Relay is
closed, but Android can still defer background work when the phone is idle: Doze and app-standby
buckets hold jobs until a maintenance window. A message arriving with the screen off could be
captured immediately and sorted much later, which is too slow for a rule that decides whether the
phone rings and for quiet holds that must settle in a bounded window.

[ADR-0018](0018-background-capture-delivery.md) recorded that Relay requested no
battery-optimization exemption and ran no foreground service. That was written for optional
background upload in a hosted build. The product now expects messages to be sorted as they arrive,
including in a local-only build with no account, so the no-exemption part no longer holds.

## Decision

- **Relay declares `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` and offers an explicit switch.** Settings
  and first-time setup show "Run in background" with Android's real state
  (`PowerManager.isIgnoringBatteryOptimizations`). Tapping it opens Android's own
  `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` prompt for Relay, falling back to
  `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` when the direct prompt is unavailable. The screen
  re-reads the state when the person returns from the prompt.
- **The answer never gates Relay.** Saying no, or leaving the switch off, does not block saving
  rules, capturing messages, registering the background task or opening the app. No capture or
  rule-save path reads the exemption state. The switch only reports and requests the Android
  setting; the existing WorkManager path and its 15-minute fallback still run.
- **No foreground service.** A permanent notification is not added. If measurements show the
  exemption still leaves arrival-to-sorted latency too high, keeping Relay running all the time is a
  separate decision with its own cost.
- **Immediacy is measured, not promised.** Android does not promise instant execution even with the
  exemption. Tests measure arrival to sorted with the exemption off and on, screen off, in normal,
  forced Doze and the `rare` standby bucket.
- **Both Android build profiles declare the permission**, because the switch is present in every
  Android build. Sideload-only SMS permissions stay where they are. `build-config:check` asserts
  the permission is present in both introspected manifests and absent from the module manifest.

This replaces the "Relay does not request a battery-optimization exemption" part of
[ADR-0018](0018-background-capture-delivery.md). ADR-0018's decision not to run a foreground service
still stands.

## Consequences

- A person who wants sorting to keep up with notifications arriving on an idle phone can grant the
  exemption in two taps; declining keeps the existing WorkManager latency and loses nothing.
- `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` is restricted by Google Play policy for most app categories.
  Relay ships sideloaded/local-only today; a future Play distribution would have to revisit this
  permission or use an allowed flow.
- Native state reads and prompt opens return clear results, not crashes: an OEM without either
  settings screen reports unavailable, and the screen remains usable.
- No data, identifier or network change; nothing leaves the phone.

## References

- [Android notifications and SMS](../integrations/android.md)
- [ADR-0018: Background capture delivery](0018-background-capture-delivery.md)
- [ADR-0028: Background sorting in local-only builds](0028-background-sorting-local-only.md)
- [Doze and app standby](https://developer.android.com/training/monitoring-device-state/doze-standby)
- [`ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`](https://developer.android.com/reference/android/provider/Settings#ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
- [`PowerManager.isIgnoringBatteryOptimizations`](<https://developer.android.com/reference/android/os/PowerManager#isIgnoringBatteryOptimizations(java.lang.String)>)
