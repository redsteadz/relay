---
status: proposed
owner: qa
last_verified: 2026-12-31
---

# Inbox Title, Grouping And Long-Text Test Cases

Synthetic acceptance cases for inbox titles, identical-message grouping, the two-line message
limit and the detail screen. Every name, app, package, message and timestamp below is invented.

## Fixture Rules

- Run date cases with the device or process timezone set to `Asia/Karachi` (UTC+05:00), not UTC, so
  local calendar day and UTC day differ.
- Use a fixed clock. Give each capture a distinct `capturedAt` unless a case says otherwise.
- Fictional apps: ChatApp (`com.example.chatapp`), ParcelPal (`com.example.parcel`), a system SMS
  app, and an uninstalled package (`com.example.gone`).
- Fictional people: Ada Lovelace, Grace Hopper, Linus, Margaret.
- A "copy" is one stored capture. Grouping changes presentation only; every copy stays in the
  archive.
- The grouping key is versioned and uses app or SMS, the raw group name (else sender, else
  headline), and the full stored text, within one local calendar day. The app label is not part of
  the key. Sender is left out of the key when there is a group name. Only complete rows group;
  incomplete, unreadable, too-large and derived-only rows stay single rows.
- Title priority is group name, then sender, then headline, then app name. A trailing message count
  such as `(3 messages)` is removed from the displayed group name and from the key.
- Check both the pure presentation/grouping tests (Vitest) and the screen (web preview or emulator)
  where the case applies.

## Titles

### TC-01 Direct chat uses the conversation partner as the title

**Fixture:** ChatApp notification with conversation title `Ada Lovelace`, sender `Ada Lovelace`,
headline `Dinner?`, body `Are we still on for 7? I booked the window table.`, captured 10:00.

**Expected:**

- Row primary title is `Ada Lovelace`. ChatApp is not the row title; its icon stays on the row.
- Message text shows `Are we still on for 7? I booked the window table.`.
- Screen reader label still names the app, then title, message, time and tags
  (`ChatApp`, `Ada Lovelace`, message, time).
- Detail screen puts `Ada Lovelace` and the full message first.

**Fail if:** the row title is `ChatApp`, the person is missing, or the app name disappears from the
accessibility label.

### TC-02 Sender beats headline and app name

**Fixture:** ChatApp notification with no conversation title, sender `Grace Hopper`, headline
`Lunch`, body `See you at noon in the cafe.`, captured 11:00.

**Expected:** row title is `Grace Hopper`; message is `See you at noon in the cafe.`. Headline
`Lunch` is not the title, and the body is not hidden to make room for it.

### TC-03 Headline is used when there is no group name or sender

**Fixture:** ParcelPal notification with no conversation title and no sender, headline
`Parcel arrives today`, body `Between 2 and 4 PM.`, captured 12:00.

**Expected:** row title is `Parcel arrives today`; message is `Between 2 and 4 PM.`. The headline
is not dropped just because a body exists, and `ParcelPal` is not the title.

### TC-04 Group chat shows the group name and who wrote the message

**Fixture:** Two ChatApp notifications in conversation `Weekend Trip` on the same day:

1. sender `Linus`, body `Bringing snacks`, captured 13:00.
2. sender `Grace Hopper`, body `I have the map`, captured 13:02.

**Expected:**

- Both rows use `Weekend Trip` as the title.
- Row 1 names `Linus` with `Bringing snacks`; row 2 names `Grace Hopper` with `I have the map`.
  Neither row substitutes the app name or group name for the author.
- Detail screen shows group name, author and full message first for each.
- Accessibility labels include the app name, group name, author, message and time.

### TC-05 Same group text from two members on the same day

**Fixture:** Two ChatApp notifications in conversation `Weekend Trip`, both body `On my way`,
captured 14:00 from `Linus` and 14:01 from `Grace Hopper`.

**Expected:**

- Both copies stay saved and form one `×2` row titled `Weekend Trip`.
- The row names both authors (`Linus` and `Grace Hopper`), not just one of them.
- Expanding `×2` lists the copy from `Linus` and the copy from `Grace Hopper`, each with its own
  author and time.

### TC-06 Notification with no title falls back without blank text

**Fixture:**

1. ParcelPal notification with no conversation title, no sender, no headline and body
   `Your parcel is at the door.`
2. Notification from uninstalled package `com.example.gone` with no title, sender or body, and an
   unknown app label.

**Expected:**

- Row 1 title is `ParcelPal` (last fallback), message is `Your parcel is at the door.`. Title is
  never empty, `null` or the package id.
- Row 2 uses the existing unknown-app fallback `Unknown app` and the existing saved-message
  fallback; it does not crash, blank the row or show the raw package id.
- Whitespace-only title, sender and conversation title are treated as absent.

## Two-Line Limit And Long Text

### TC-07 Message is clamped to two lines with a visible ellipsis and expands in place

**Fixture:** ChatApp direct chat from `Ada Lovelace` with a body that wraps to at least five lines
at 360 dp width, for example 600 characters of ordinary sentences. Capture alongside one short
message from `Grace Hopper` to check neighbours.

**Expected:**

- Collapsed row shows at most two lines of message text, ending in `…` when cut. It never pushes
  the time, tags or neighbouring row out of bounds.
- A labelled expand control is present and tappable (at least 48 dp). Tapping it expands the
  message in place on the same row; it does not open the detail screen. The control then offers
  collapse.
- After collapse the row returns to two lines. Neighbouring rows and scroll position remain usable.
- Accessibility exposes the expand/collapse control and its state. The full text is available to
  screen readers when expanded.
- Repeat at default font scale and large text (`font_scale 1.5`); ellipsis and control stay inside
  the card in both light and dark themes.

### TC-08 Very long text, newlines and unbroken strings do not break layout or lose data

**Fixture:** Three captures from ChatApp:

1. `Ada Lovelace` with a 10,000-character body containing three paragraphs, emoji, and a 500
   character unbroken token, with leading and trailing spaces.
2. `Grace Hopper` with a 40,000-character body and no spaces (largest SMS body supported).
3. `Linus` with a body of 300 newlines followed by `end`.

**Expected:**

- Each collapses to two lines with `…`; no horizontal scrolling, clipped controls or overflow at
  360 dp and 412 dp widths.
- Expanding each shows the entire stored text, including the final `end` and final emoji. Long
  unbroken tokens wrap inside the card. The screen scrolls to the end without freezing or an ANR.
- The detail screen shows the full text, scrollable to the final character.
- Stored `body` equals the fixture exactly; opening the inbox and expanding rows does not trim or
  alter it.
- The very long rows do not slow down or drop other rows in the same list.

### TC-09 Two messages with the same first two lines but different later text do not group

**Fixture:** Two ChatApp notifications from `Ada Lovelace`, same day and headline `Long update`,
whose bodies match for their first 400 characters and differ at character 500. Both are longer than
two displayed lines.

**Expected:** two separate rows, each with its own message and expand control; no count badge. Each
row expands to its own ending and the detail screens differ at character 500. Grouping compares the
full stored text, not the two-line preview.

## Identical Repeats

### TC-10 Twelve identical repeats become one row with an exact count

**Fixture:** Twelve ChatApp captures from `Ada Lovelace`, same headline `Dinner?`, same full body
`Are we still on for 7? I booked the window table.`, captured 10:00 through 10:11 on the same local
day. Each is a new arrival with a distinct capture time.

**Expected:**

- Inbox shows one row for the group with count `×12`, title `Ada Lovelace` and the shared message.
  Time shown matches the row's existing newest-first rule.
- Tapping the count opens a list of exactly 12 copies, newest first, each openable in detail.
  Nothing is capped at 10.
- Archive/store still has 12 capture rows; none is deleted, hidden or merged in storage.
- A thirteenth identical arrival while the app is open updates the same row to `×13` and the list
  to 13 copies without duplicating the row.
- The count control has an accessible label with the count and is at least 48 dp.

### TC-11 Identical repeats split at local midnight, even when the UTC date is the same

**Fixture:** Device timezone `Asia/Karachi` (UTC+05:00). Twelve identical ChatApp captures from
`Ada Lovelace`, same headline and full body:

- 11 captures on local 2026-12-29 at 23:55, 23:56, 23:57, 23:58 and 23:59 (including one at
  23:59:59.999).
- 1 capture on local 2026-12-30 at 00:00:00.000.

All twelve fall on the same UTC date 2026-12-29.

**Expected:**

- Two rows, never one `×12`: the 29 December row shows `×11`, the 30 December row shows `×1`.
- Tapping each count lists exactly 11 and 1 copies, and both counts open only their own day's
  copies.
- With the clock at 2026-12-30 00:05, the Inbox `Today` date filter returns the `×1` row only; a
  date range covering 29 December returns the `×11` row only.
- Total captures in the store remains 12. Grouping uses the local calendar day, not the UTC day.

### TC-12 A group crossing the page boundary keeps its full count on one row

**Fixture:** ChatApp/Ada Lovelace group of 12 identical captures at 11:00 to 11:11 on 2026-12-31,
older than 41 unique ParcelPal messages from 12:00 to 12:40 the same day. With the default page
size 50, page 1 holds the 41 unique rows and the newest 9 copies; page 2 holds the oldest 3 copies.

**Expected:**

- Page 1 already shows the group as `×12`, not `×9`.
- Scrolling to page 2 adds the 41 + 1 = 42 distinct rows total; no second row for the same group
  appears with `×3`, and no copy is skipped to force the count.
- Tapping `×12` lists all 12 copies across the same ordering.
- Unit case with page limit 2 (2 unique rows, then 4 identical copies) returns one group with `×4`
  and no duplicate group on the next page.
- Repeating with application filter ChatApp, date filter `Today`, and search `Dinner` on the same
  fixture each returns the one `×12` row.

### TC-13 Grouping works with filters, search and Needs you

**Fixture:** Twelve identical ChatApp captures from `Ada Lovelace`, headline `Dinner?`, body
`Table for two at 7`, all on the same local day. All twelve have a derived Needs you date for
tomorrow evening. Add one ParcelPal message that is not Needs you and one ChatApp message from
`Grace Hopper` with different text.

**Expected:**

- `All` shows the Ada group as `×12` plus the two other rows.
- `Needs you` shows the Ada group as `×12` (all copies match), and not the other two.
- Search `Ada` or `Dinner` shows the Ada group as `×12`; search `Parcel` shows only the parcel row;
  clearing search restores all rows.
- App filter ChatApp returns the Ada group `×12` and the Grace row; date filter `Today` returns
  `×12`; combining filters does not change the count or drop matching copies.
- Tapping the count in each list or filter state lists the same 12 copies in newest-first order.
- Mixed tags follow the agreed rule: `Quiet` appears only when every copy is quiet, while
  `Needs you` appears when any copy needs it together with the number of copies that need you.
  With one of twelve quiet, All still lists `×12` with no `Quiet` tag, Quiet lists only that copy
  as `×1`, and the copy list shows which single copy is quiet.

### TC-14 Repeated long messages group by full text and expand cleanly

**Fixture:** Twelve identical ChatApp captures from `Ada Lovelace` with the same 10,000-character
body from TC-08, same day, plus one near-identical capture that differs at character 500.

**Expected:**

- The twelve form one `×12` row clamped to two lines with `…`; the near-identical capture is a
  separate row.
- Expanding the `×12` row shows the shared full text in place; the count and expand controls do
  not overlap or hide each other.
- Tapping `×12` lists twelve copies, each showing the same message and expandable; the separate
  near-identical capture is not in that list.

## Approved Follow-Ups

### TC-15 Your own reply is never titled `You`

**Fixture:**

1. ChatApp direct chat notification with no conversation title, `sender` populated from the phone
   owner fallback (`EXTRA_MESSAGING_PERSON`, stored as `You`), headline `Ada Lovelace`, body
   `On my way`. Current `structuredSender` sets `sender` from that fallback.
2. The same notification with no headline and no conversation title, body `On my way`.
3. An archive row saved before the fix with `sender = "You"`, no conversation title, headline
   `Ada Lovelace`.

**Expected:**

- Row 1 title is `Ada Lovelace` (headline), not `You` or the owner's name. The body is shown.
- Row 2 falls back to the app name `ChatApp`, not `You` or the owner's name.
- Saved row 3 is corrected when read, without deleting or rewriting the stored message; its title
  is `Ada Lovelace`.
- A group chat with conversation title `Weekend Trip` still titles by `Weekend Trip`; own-reply
  sender never appears as an author in the copy list when no real sender was captured.
- The grouping key does not use `You` as the sender, so own replies with the same body and group
  or headline group with matching copies as usual.

### TC-16 Trailing `(3 messages)` is stripped from group names and keys

**Fixture:** ChatApp group chat with sender `Linus` and body `Bringing snacks`, four copies on the
same day with conversation titles `Weekend Trip (3 messages)`, `Weekend Trip (4 messages)`,
`Weekend Trip (1 message)` and `Weekend Trip`. Also add one capture from group
`Weekend Trip (3 people)` with the same body, and one capture whose conversation title is only
`(3 messages)` with sender `Grace Hopper` and body `Bringing snacks`.

**Expected:**

- The four `Weekend Trip` variants display the title `Weekend Trip` and group into one `×4` row;
  keys ignore the trailing message count. Tapping `×4` lists all four copies.
- `Weekend Trip (3 people)` keeps its full title and does not join the `Weekend Trip` group.
- The title `(3 messages)` strips to empty and falls back to sender `Grace Hopper` (or headline,
  then app name); it never shows a blank or bare `(3 messages)` title.

### TC-17 Headline-only notification shows the headline once

**Fixture:** ParcelPal notification with headline `Parcel arrives today`, no body, no conversation
title and no sender.

**Expected:**

- Row title is `Parcel arrives today`, and the message line does not repeat
  `Parcel arrives today`. There is no duplicate line or duplicate accessibility text for the
  headline.
- The row's screen reader label names the app, headline, time and tags once each.
- Opening the detail screen shows the headline once as the title; no repeated body line is
  synthesised from it.

### TC-18 Searching either author finds the grouped row with matching count and copies

**Fixture:** Two ChatApp notifications in conversation `Weekend Trip`, both with body `On my way`
on the same day: `Linus` at 14:00 and `Grace Hopper` at 14:01, so Grace's copy is newer.

**Expected:**

- Searching `Linus` returns the `Weekend Trip` row with count `×2`, naming both authors
  (`Linus` and `Grace Hopper`), not an empty list.
- Searching `Grace` returns the same row and `×2`.
- Tapping `×2` in either search state lists both copies, `Grace Hopper` first and `Linus` second;
  the list length always matches the displayed count of 2.
- An unrelated search such as `Parcel` returns no rows and clearing search restores the same
  `×2` row.
- Combining the `Linus` search with app filter ChatApp, date filter `Today`, or `Needs you` when
  any copy needs you keeps the count and the copy list equal; the row never shows a count that
  differs from the copies shown after tapping it.

## Running On The Emulator

`scripts/emulator/inbox-check.sh --apk <development.apk> [--groups titles,longtext,repeats,mixedtags,midnight,page,unknown,message-screen,settings-dark,delete-all,tab-probe] [--bundled] [--out DIR] [--stop]`
starts the emulator and Metro when needed (pass `--bundled` for a release-style APK with its JS
bundled and no Metro or development-client URL), installs the APK and the notification fixture,
clears Relay between groups, and drives `scripts/emulator/inbox-check.py` with the device clock and
timezone set to `Asia/Karachi` (PKT). Evidence is written to `DIR` (`checks.log`, `RESULT`, and
screenshots, UI trees, filtered and full logcat, crash buffer and `dumpsys activity exit-info` on
failures or launches that miss Inbox). Every group also compares the Android crash buffer before
and after it runs; any new Relay crash entry is logged as `CRASH` and written to `CRASHES`, even if
the assertions pass.

The `titles` group covers TC-01..06, TC-15, TC-16 and TC-17; `longtext` covers TC-07, TC-08, TC-09
and TC-14; `repeats` covers TC-05, TC-10, TC-13 filters/search and TC-18 including the thirteenth
live arrival and the copy sheet counts; `mixedtags` covers the TC-13 mixed Quiet and Needs you tag
rules; `midnight` covers TC-11; `page` covers TC-12 with 41 newer unique rows and a 12-copy group
across the 50-row page boundary; `unknown` covers the uninstalled-package fallback in TC-06. The
fixture app label is `Relay Notification Fixture` in place of the fictional ChatApp and ParcelPal
labels, but title, sender, conversation, `You` filtering and `(N messages)` stripping are tested
through real notifications and the real encrypted archive.

The `mixedtags` group posts 12 identical captures whose message text contains an explicit due date,
so the real on-device derivation writes a Needs you date for all 12, then marks one copy quiet by
recording a `dismissed` row in `silence_outcome_history` (the local-only fixture has no quiet-rule
snapshot UI). All shows one `12 copies` row with Needs you and no Quiet tag, the copy sheet marks
exactly one copy Quiet, Quiet lists only that single copy without a `12 copies` count, and Needs
you lists the full 12-copy group.

The `message-screen` group covers the Lagoon archive message screen from one fresh session: the
saved body and heading, Why card, remove note, absent Mark done and disclosure controls, the full
7,946-character body with its trailing end marker after scrolling, Open app launching an installed
fixture and returning, 200% font with controls fully inside the safe area and Remove working,
removal from the list across relaunch with the archive row kept and `hidden_archive_items` gaining
the archive id, dark mode, and Open app hidden after the source app is uninstalled. Proposed
actions are not reachable in the local-only APK because they need a signed-in Supabase session (the
local-only build has no client or session); their rendering is covered by the JS tests and the web
demo, not by this emulator run.

The `settings-dark` group checks the darker Lagoon theme (`#05131C` canvas, `#0C222E` cards,
`#163543` soft cards, `#F0FBF9` ink, `#A9C9D1` muted text, `#8FD8FF` accent) on Inbox, the message
screen, Settings and the tab bar in system dark mode. It samples the screenshots for the expected
pixels, checks none of the previous dark palette values remain, verifies all five tab labels, and
confirms Settings shows Appearance (System, Light, Dark), Model on this phone and Storage & data
with no sign-in or Account controls in the local-only build.

The `delete-all` group seeds two profiles: a real captured notification under the synthetic local
tenant, plus a second profile's derived-only archive row and local source row written directly to
the app databases while the app is stopped (the local-only build has no second-profile UI). It
confirms Inbox shows both profiles, Settings has no sign-in, and the Delete all data dialog names
every profile and warns that chosen apps are cleared. After typing `DELETE` and confirming, it
checks the success copy, cleared capture preferences, zero rows in every native capture table and
local-store table, an empty Inbox after relaunch, and a new notification staying unsaved while no
app is chosen. Choosing the fixture app again in Sources > Android notifications > Manage apps
stores the allowlist but leaves capture paused until the Paused switch is turned on and the consent
checkbox confirmed; a notification stays unsaved while paused, and capture saves and shows in the
Inbox once consent is confirmed. Light Inbox and Settings screenshots are also checked against the
unchanged light palette.

The `tab-probe` group runs 10 fresh-launch trials (override with `RELAY_TAB_PROBE_TRIALS`): save
two notifications, relaunch, and tap Settings as soon as both rows appear, then check the crash
buffer for a new Relay crash. On a clean run it confirms the Settings screen loaded (Appearance and
Storage present), captures the screen and UI tree, and checks the Inbox tab icon is still in the UI
tree and visibly drawn while Settings is open; a missing Inbox icon fails the trial. It writes
`probe-summary.txt` with per-trial pass/crash/missing-icon/miss counts and saves screenshots, UI
trees, crash buffers and exit info for evidence. It is expected to fail on builds with the Fabric
`RetryableMountingLayerException: Unable to find viewState for tag 162` tab-switch crash and pass
10/10 with a visible Inbox icon once the fix is in.

Not exercised on the emulator by this script: custom date ranges (the UI exposes Today, This week
and This month presets, so the midnight group checks Today), incomplete/too-large/derived-only rows
that have no whole capture to post, the stored `sender = "You"` legacy-row repair (new captures
never store `You`, so the read repair stays covered by the Kotlin/JS tests), and proposed actions
on Android for the reason above. For TC-08 the `longtext` group checks the stored
byte count, expanded height and that the final emoji after the 10,000-character body and the final
marker after the 40,000-character body are present in the expanded row; the 300-newline body's
final `end` is checked too. On `b2deba0` the two end-of-text checks failed because the displayed
body stopped at 1,024 UTF-16 units.
