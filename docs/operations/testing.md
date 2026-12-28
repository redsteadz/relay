---
status: accepted
owner: qa
last_verified: 2026-12-28
---

# Testing The App

The aim is to see the real app misbehave before a person does. Use the lowest layer that can show the
problem.

| Layer            | Proves                                                            | Status                                                                         |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Unit (Vitest)    | Pure rules, presentation, the local store on real SQLite          | Runs in CI                                                                     |
| Web preview      | Layout, copy and overflow, with demo data                         | Works, run by hand (`.claude/skills/web-preview`)                              |
| Android unit     | Capture policy, identity, native storage                          | Tests exist, not in CI ([#199](https://github.com/redsteadz/relay/issues/199)) |
| Emulator journey | Real notifications through the real listener, storage and screens | Not built yet                                                                  |
| Physical phone   | Manufacturer behavior, battery limits, real apps                  | By hand ([wireless ADB](mobile-wireless-adb.md))                               |

## Rules

- Tests use synthetic notifications only.
- A known bug gets a test that reproduces it, marked as an expected failure with its issue number. The
  fix removes the mark.
- A journey runs with the network off, because the product must work that way.
- Every emulator run saves screenshots, the UI tree and a filtered log for each step.
- Android time and storage can be controlled in tests. Do not wait for real days to pass.

## What Must Always Be Covered

1. A notification's full text, including expanded text, is readable after a restart, after 31 days,
   and after 2,001 newer ones.
2. Capture continues past 500 notifications with no network.
3. A notification that could not be saved is never cleared.
4. An app update keeps every row.
5. A fresh install in airplane mode can capture, read, sort, write a rule and quiet.
6. Every screen is reachable, has no clipped control, and works in light, dark and large text.
