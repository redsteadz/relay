---
status: accepted
date: 2026-12-28
owners: product
supersedes:
  - 0016-glance-first-information-architecture
---

# ADR-0025: Visual-First Interface, No Receipts

## Context

The app presents each notification as a receipt: a printed record with provenance, facts and an
explanation. The product owner finds it hard to use. The receipt is the wrong main idea, controls
that belong together are spread across menus, and most sections explain themselves in prose.

## Decision

- **The receipt is retired** as a visual theme, as a word in the interface, and as a name in new code.
- **A notification looks like a notification.** App icon, who it is from, what it says, when. The
  message is the largest thing on the row.
- **Show, do not describe.** State is carried by icon, color, position and control. A screen needs no
  introductory paragraph. A row gets a label and at most one short line.
- **Text is for what a picture cannot say:** permission consent, a destructive confirmation, an error
  and its fix. These stay in full.
- **One place per job.** A setting has one home. What you can do to an app, a category or a
  notification is reachable from that app, category or notification.
- **Reasons on request.** Why Relay did something is one tap away, not printed on every row.
- **Color is never the only signal,** and touch targets stay at 48 dp.

## Look

The product owner picked **Bento** on 2026-12-28, from three directions: a light background, rounded
tiles of different sizes, solid blocks of color, large icons and the least text. Before a screen is
built in it, the design settles these points:

- **Vivid color stays.** The product owner reviewed a version where color marked state only and
  rejected it as too muted (2026-12-28). Summary tiles, app tiles and categories keep the bright
  palette of the picked sketch, in light and dark. A color may repeat, so state is always also told
  by its icon and word.
- **Real app icons.** A notification shows the icon of the application that sent it, read from the
  phone. Relay does not pick a symbol to stand for an application. An application whose icon can no
  longer be read shows its first letter on a colored tile.
- **One "Needs you".** It replaces the separate Needs you and Review lists. It holds what has a date
  or deadline and what Relay could not resolve, and each row says which in a few words.
- **A Filter button** in every inbox list narrows that list further. Active filters stay visible and
  can be removed one at a time.
- **A dark version,** since the sketch was light only.
- **No Approve or Skip.** Provider actions are paused ([Product direction](../product/direction.md)).
- **Readable sizes.** Text follows the phone's font size setting, and tiles grow with it.

The product owner approved the detailed screens and the screen map, meaning which setting lives where,
on 2026-12-28.

[ADR-0008](0008-mobile-styling-and-components.md) still governs components and tokens.

## Consequences

- `ReceiptCard`, `ReceiptList`, `ReceiptScreen`, `ReceiptStage` and the receipt tokens are replaced,
  not restyled.
- A change to a screen is reviewed from before and after screenshots, not from code alone.
- A new setting must name its one home in the pull request.

Related: [Product direction](../product/direction.md), [testing](../operations/testing.md).
