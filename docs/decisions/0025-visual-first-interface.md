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

This ADR sets rules, not a look. The look and the screen map are picked by the product owner from
proposed directions, then recorded here before any screen is rebuilt.

[ADR-0008](0008-mobile-styling-and-components.md) still governs components and tokens.

## Consequences

- `ReceiptCard`, `ReceiptList`, `ReceiptScreen`, `ReceiptStage` and the receipt tokens are replaced,
  not restyled.
- A change to a screen is reviewed from before and after screenshots, not from code alone.
- A new setting must name its one home in the pull request.

Related: [Product direction](../product/direction.md), [testing](../operations/testing.md).
