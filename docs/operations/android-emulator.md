---
status: accepted
owner: devops
last_verified: 2026-12-28
---

# Android Emulator Test Environment

Local, headless Android 15 (`google_apis`, `userdebug`) emulator with KVM, rooted adb, Maestro, and
a synthetic notification fixture app. Everything lives under
`${RELAY_EMULATOR_HOME:-$HOME/.bloks/relay-emulator}`; the repo side is `scripts/emulator/`.

## Start and run

```bash
scripts/emulator/install.sh   # once: SDK overlay, system image, AVD, Maestro, fixture APK
scripts/emulator/start.sh     # boot + prepare emulator (one command)
scripts/emulator/run.sh smoke # install Relay, run Maestro smoke, save evidence
scripts/emulator/stop.sh
```

The smoke run installs the development APK (debuggable, real notification listener, demo mode
never enabled), starts Metro on 8088 with `adb reverse`, seeds the synthetic local capture tenant,
grants notification listener access with `cmd notification allow_listener`, posts short, long
expanded, and multi-line fixture notifications, drives onboarding and the notification queue with
Maestro, and checks for three `capture enqueued` events and three `Notification captured` rows in
the queue UI tree. Adding `--offline` enables airplane mode after JavaScript loads and before the
notifications are posted; adding `--stop` stops emulator and Metro when the run ends. A cold run
with both takes under two minutes.

## Upgrade run

```bash
scripts/emulator/upgrade.sh --new-apk new.apk
```

Installs the cached `01d5139` baseline APK, captures three fixture notifications through the real
listener, upgrades with `adb install -r`, launches the new build, and saves database backups, raw
database files, screenshots, UI trees and filtered logs under
`~/.bloks/relay-emulator/runs/<timestamp>-upgrade-smoke/`. Use `--old-apk` for another baseline,
`--messages N` for more seeded captures, `--no-metro` for a release APK, and `--stop` to stop the
emulator afterwards. The development build loads JavaScript from Metro in the checkout the script
runs from, so run it from the branch whose APK is under test.

## Evidence

Every step saves under `~/.bloks/relay-emulator/runs/<timestamp>-smoke/`:

- `screenshots/<step>.png`
- `ui/<step>.xml`
- `logs/<step>.log` (filtered logcat)
- `maestro/<step>/` (Maestro commands, logs, screenshots)
- `run.log`

Queue preview routes set `FLAG_SECURE`, so their screenshots can be black by design; the UI tree
and filtered log still show what happened.

## Controlling the device

```bash
scripts/emulator/device.sh time 2027-01-31T00:00:00Z
scripts/emulator/device.sh advance 31d
scripts/emulator/device.sh airplane on
scripts/emulator/device.sh notify --title "Order" --text "Parcel ready" --long 5000
scripts/emulator/device.sh listener status
```

The image is `userdebug`; `start.sh` runs `adb root`, so `date -s` and `run-as` work. Fixture extras
are sent base64 so long expanded text is not mangled by `adb shell`. See
`scripts/emulator/README.md` for options and the fixture broadcast contract.

## Limits

The current app still reads its inbox from the server and needs Metro in development builds. A
fresh-install airplane-mode journey is ready for a release/local-first APK via `run.sh --offline`
once the app no longer needs Metro or an account. The harness is local only and not wired into CI;
the Android module's JUnit/Robolectric tests do run in CI and via `pnpm test:android` (using
`expo prebuild`, not this emulator). The harness's build uses an x86_64-only development APK; the
cached APK is `$RELAY_EMULATOR_HOME/apks/relay-development.apk` and rebuilds come from
`scripts/emulator/build-app.sh`.
