# Android emulator harness

Runs the real Relay Android build with the real notification listener on a headless, rooted
emulator. Demo mode is never enabled, and everything the harness installs lives under
`${RELAY_EMULATOR_HOME:-$HOME/.bloks/relay-emulator}` on this workstation.

## Prerequisites

- Linux with `/dev/kvm` read and writable.
- JDK 17 (`$HOME/.local/share/jdk/17` on this workstation).
- Node 22.23.2 via nvm (`$HOME/.config/nvm/nvm.sh`) and pnpm 11.23.0.
- An existing Android SDK (`platforms/android-36`, `build-tools/36.0.0`) at `$HOME/Android/Sdk`;
  the harness links those read-only pieces into a writable SDK root under
  `~/.bloks/relay-emulator/sdk`.

## One-time install

```bash
scripts/emulator/install.sh
```

Installs the pinned `emulator` package, the rootable `system-images/android-35/google_apis/x86_64`
image (Android 15, `userdebug`), creates the `relay_api35` AVD (Pixel 7 profile, 3 GB data partition),
installs Maestro CLI 2.14.0 with hash verification, and builds the notification fixture APK.

## Commands

```bash
# Boot the emulator headless, root it, disable animations, reset the clock to host time,
# turn airplane mode off, and install the notification fixture app.
scripts/emulator/start.sh          # or: pnpm emulator:start

# Run the full smoke journey: fresh install of Relay, real listener, fixture notifications,
# onboarding and queue navigation through Maestro. Saves per-step evidence.
scripts/emulator/run.sh smoke      # or: pnpm emulator:smoke

# Seed the old baseline install with captured notifications, upgrade in place to a newer build
# with `adb install -r`, launch it, and save databases, logs and UI evidence on both sides.
scripts/emulator/upgrade.sh --new-apk new.apk   # or: pnpm emulator:upgrade --new-apk new.apk

# Run the synthetic inbox title, grouping, mixed-tag, search and long-text cases against a
# development APK (starts the emulator/Metro if needed; pass --stop to shut them down afterwards).
# Failures save screenshot, UI tree, filtered/full logcat, crash buffer and activity exit-info.
scripts/emulator/inbox-check.sh --apk path/to/relay-development.apk --out /tmp/inbox-run --stop

# Device helpers
scripts/emulator/device.sh status
scripts/emulator/device.sh time 2027-01-31T00:00:00Z   # disables auto_time, sets clock
scripts/emulator/device.sh advance 31d
scripts/emulator/device.sh airplane on
scripts/emulator/device.sh listener grant
scripts/emulator/device.sh seed-capture com.redsteadz.notificationfixture
scripts/emulator/device.sh notify --id 101 --title "Fixture order" --text "Parcel is ready"
scripts/emulator/device.sh notify --id 102 --title "Long" --long 5000
scripts/emulator/device.sh notify --id 103 --title "Chat" --lines $'Sam: Dinner?\nSam: 8pm'
scripts/emulator/device.sh notify --id 104 --conversation "Weekend Trip" --sender "Linus" \
  --title "Weekend Trip" --text "Bringing snacks"
scripts/emulator/device.sh notify --id 105 --no-title --text "Your parcel is at the door."
scripts/emulator/device.sh snapshot <run-dir> <step>
scripts/emulator/device.sh logs

# Stop emulator and Metro
scripts/emulator/stop.sh           # or: pnpm emulator:stop
```

`run.sh` options: `--apk PATH`, `--rebuild-app`, `--keep-data`, `--offline`, `--out DIR`, `--stop`.
By default it uses the cached development APK at
`~/.bloks/relay-emulator/apks/relay-development.apk`; build it with
`scripts/emulator/build-app.sh` or `--rebuild-app`. The development build is debuggable, which is
what enables its synthetic local capture tenant without an account. It loads JavaScript from Metro
on port 8088, so `run.sh` starts Metro and sets up `adb reverse`. `--offline` enables airplane mode
after the bundle is loaded, before the fixture notifications are posted.

Build tooling (`build-app.sh`) works only in an x86_64 ABI. Its Gradle home and pnpm store are
shared with the other Relay test setups under `~/.bloks/shared-caches` (`gradle`, `pnpm-store`),
overridable with `GRADLE_USER_HOME` and `RELAY_PNPM_STORE_DIR`. The NDK and Gradle task caches are
downloaded on the first build; `install.sh` does not need them. Set `RELAY_ANDROID_NDK_DIR` to point
at the real NDK unpacked outside the SDK (for example under `/tmp` when disk space is tight). The
cached APK can be tested after those rebuild caches are removed.

The old-install baseline APK is `${RELAY_EMULATOR_HOME:-$HOME/.bloks/relay-emulator}/apks/relay-01d5139-development.apk`, the `upgrade.sh` default for `--old-apk`. It is the development
build whose native sources are unchanged between the harness commit and `01d5139` (only tests and
docs differ). `upgrade.sh --new-apk` launches a development build through Metro from the checkout
the script runs in, so check out the branch under test first; pass `--no-metro` for a release APK.
The exhaustive upgrade checks (normal, killed mid-copy, full storage) live in
`scripts/emulator/upgrade-check.sh`.

The Android unit tests use Robolectric, which ignores Gradle's own `-Dmaven.repo.local`. On this
workstation `pnpm test:android` detects a read-only home and uses the shared Gradle, m2 and Android
SDK paths automatically. It writes a minimal stub NDK (`source.properties` only) because the
generated app module checks for an NDK version even though the unit tests compile no native code;
no NDK download is needed. When running Gradle by hand with a read-only `~/.m2`, export
`JAVA_TOOL_OPTIONS=-Dmaven.repo.local=$HOME/.bloks/shared-caches/m2/repository` first.

## What a run leaves behind

Each run writes to `~/.bloks/relay-emulator/runs/<UTC timestamp>-<flow>/`:

- `screenshots/<step>.png` for every step (screen secure flags may black out queue previews, which
  is the app protecting captured content).
- `ui/<step>.xml` from `uiautomator dump`.
- `logs/<step>.log` filtered logcat (`RelayNotificationCapture`, `ReactNativeJS`, `ReactNative`,
  `AndroidRuntime`).
- `maestro/<step>/` Maestro's own commands, logs and screenshots.
- `run.log` and `RESULT` on pass.

The fixture app `com.redsteadz.notificationfixture` has a tiny launcher UI and an exported receiver
for automated posts: `POST` accepts base64 title/text/bigText/lines/summary/subText extras plus
`id`, `longChars`, `ongoing`, `conversationTitleB64`, `senderB64`, `noTitle` and `noText`; `CLEAR`
cancels by id or all. `device.sh notify` does the base64 encoding so long expanded bodies survive
`adb shell` quoting; `--conversation` and `--sender` populate `EXTRA_CONVERSATION_TITLE` and a
MessagingStyle-style message with `sender_person`, while `--no-title` and `--no-text` omit those
fields.

## Notes and limits

- The AVD is `userdebug`, so `adb root` works and `date -s @<epoch>` can move the clock for
  retention tests.
- Smoke posts three fixture notifications (short, 5,000-character expanded, and multi-line), checks
  three `capture enqueued` events and three `Notification captured` rows in the queue UI tree, then
  opens one queue item and checks its subject and body. A cold run with `--offline --stop` completes
  in under two minutes.
- The current app is not local-first yet: its development build reaches Metro for JavaScript, and its
  inbox still needs an account. Smoke reads the native capture queue screen, which does not need an
  account in development builds. Offline fresh-install testing of the final app should use a release
  APK once the local-first changes land; `run.sh --apk <release.apk>` installs any APK, and the
  harness can start it without Metro only after such a build exists.
- Queue preview routes set `FLAG_SECURE`, so screenshots of the queue and item detail are black by
  design; the UI tree and filtered listener log carry the evidence.
- The first development launch shows Expo's developer menu once; `run.sh` dismisses it before
  starting Maestro.
- `scripts/emulator/run.sh` is not in GitHub Actions; the emulator would need KVM and a runner with
  enough disk.

## Rollback and cleanup

This is test-only automation; it touches no hosted environment. To roll it back, revert the commit
or close the PR that adds this directory and the `emulator:*` root scripts. On the workstation:

```bash
scripts/emulator/stop.sh
rm -rf "${RELAY_EMULATOR_HOME:-$HOME/.bloks/relay-emulator}"
```

That removes the SDK overlay, system image, AVD, Maestro, APKs, Gradle module cache, and run
artifacts (about 9 GB; first rebuild re-downloads the NDK and Gradle task caches). Repo dependencies
in `node_modules` are separate.

# Run the device model-rule gate: fresh install, fake decision-engine endpoint with an unsure
# first rule and matching second rule, redirect refusal (sink server gets zero requests), older
# messages agreement, Activity and disclosure history, one real Jev request through OpenRouter
# (reads OPENROUTER_API_KEY from the environment, never logs or screenshots it), then rollback to
# the previous local-only APK. Saves evidence under --out.
scripts/emulator/model-gate.sh --apk path/to/new.apk --out /path/to/new-run [--stop]

# Fake endpoint alone (used by model-gate.sh, both listeners on the host via adb reverse):
#   mode: match | nomatch | not-sure | reject | forbidden | no-credit | rate-limit | not-found |
#         invalid | timeout | redirect (redirect_to)
#   question_modes: [{contains, mode}] answers each rule wording differently
python3 scripts/emulator/fake-jev-server.py --port 18080 --log requests.jsonl --control control.json

# New rule screens (feat/rule-model-screens): create a rule from an app plus the sentence
# "someone asks me to call them back" (whole sentence reaches the model, unrelated message from
# the same app does not match), then delete the saved rule from its menu with one confirmation and
# check versions, saved answers and waiting rows are gone while filed messages and disclosure rows
# stay. Run on a fresh install with the fake servers up, e.g. via model-gate.sh:
#   scripts/emulator/model-gate.sh --apk new-screens.apk --out fresh-dir \
#     --groups rule-screens --no-downgrade
