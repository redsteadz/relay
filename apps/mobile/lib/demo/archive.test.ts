import { describe, expect, it } from "vitest";

import {
  demoArchiveInboxMessageMetadata,
  demoArchiveInboxPage,
  demoArchiveItems,
  demoArchiveTotals,
} from "./archive";

const NOW = new Date(2026, 11, 29, 13, 0, 0);
const STORAGE = {
  freeBytes: 1_000_000_000,
  lowSpace: false,
  relayBytes: 0,
  writeReserveBytes: 64 * 1024 * 1024,
};

describe("demo archive", () => {
  it("holds the approved demo world with recorded quiet flags, not everything outside Needs you", () => {
    const items = demoArchiveItems(NOW);
    expect(items).toHaveLength(16);
    expect(items.filter((row) => row.needsYou)).toHaveLength(3);
    expect(items.filter((row) => row.quiet)).toHaveLength(3);
    expect(
      items.filter((row) => !row.needsYou && !row.quiet && row.status === "complete"),
    ).toHaveLength(6);
    expect(items.filter((row) => row.needsYou).every((row) => row.quiet === false)).toBe(true);
    expect(items.find((row) => row.id === "demo-amazon-parcel")?.quiet).toBe(false);
  });

  it("filters Needs you and Quiet by recorded state, not by complement", () => {
    const needs = demoArchiveInboxPage({ list: "needs-you" }, STORAGE, NOW);
    expect(needs.items.map((row) => row.id)).toEqual([
      "demo-sam-dinner",
      "demo-monzo-due",
      "demo-lufthansa-checkin",
    ]);
    const quiet = demoArchiveInboxPage({ list: "quiet" }, STORAGE, NOW);
    expect(quiet.items.map((row) => row.id)).toEqual([
      "demo-ubereats-order",
      "demo-monzo-payment",
      "demo-ubereats-offer",
    ]);
  });

  it("filters by app, source kind, category, reason, date and search text", () => {
    const lufthansa = demoArchiveInboxPage(
      { filter: { applicationId: "com.lufthansa.android" } },
      STORAGE,
      NOW,
    );
    expect(lufthansa.items.map((row) => row.id)).toEqual(["demo-lufthansa-checkin"]);
    const twoApps = demoArchiveInboxPage(
      {
        filter: {
          applicationIds: ["com.lufthansa.android", "com.amazon.mShop.android.shopping"],
        },
      },
      STORAGE,
      NOW,
    );
    const twoAppIds = twoApps.items.map((row) => row.id);
    expect(twoAppIds).toContain("demo-amazon-parcel");
    expect(twoAppIds).toContain("demo-lufthansa-checkin");
    expect(twoAppIds).not.toContain("demo-sam-dinner");
    expect(
      twoApps.items.every(
        (row) =>
          row.applicationId === "com.lufthansa.android" ||
          row.applicationId === "com.amazon.mShop.android.shopping",
      ),
    ).toBe(true);
    const noApps = demoArchiveInboxPage({ filter: { applicationIds: [] } }, STORAGE, NOW);
    expect(noApps.items).toEqual([]);
    const sms = demoArchiveInboxPage({ filter: { sourceKind: "sms" } }, STORAGE, NOW);
    expect(sms.items).toHaveLength(2);
    const travel = demoArchiveInboxPage(
      { filter: { categoryId: "demo-cat-travel" } },
      STORAGE,
      NOW,
    );
    expect(travel.items.map((row) => row.id)).toEqual(["demo-lufthansa-checkin"]);
    const unsure = demoArchiveInboxPage(
      { list: "needs-you", filter: { reason: "unsure" } },
      STORAGE,
      NOW,
    );
    expect(unsure.items.map((row) => row.id)).toEqual(["demo-lufthansa-checkin"]);
    const search = demoArchiveInboxPage({ filter: { query: "dinner" } }, STORAGE, NOW);
    expect(search.items.map((row) => row.id)).toEqual(["demo-sam-dinner", "demo-derived-only"]);
    const fromToday = demoArchiveInboxPage(
      { filter: { fromCapturedAt: new Date(2026, 11, 29, 0, 0).getTime() } },
      STORAGE,
      NOW,
    );
    expect(fromToday.items.every((row) => row.id.startsWith("demo-"))).toBe(true);
    expect(fromToday.items.some((row) => row.id === "demo-unreadable")).toBe(false);
  });

  it("lists today's twelve captured messages with the oversized one counted", () => {
    const today = demoArchiveInboxMessageMetadata(
      {
        fromCapturedAt: new Date(2026, 11, 29, 0, 0).getTime(),
        toCapturedAt: new Date(2026, 11, 30, 0, 0).getTime(),
      },
      NOW,
    );
    expect(today).toHaveLength(12);
    expect(today.filter((row) => row.status === "too-large")).toHaveLength(1);
    expect(today.filter((row) => row.needsYou)).toHaveLength(2);
    expect(
      today.filter((row) => row.status === "complete" && !row.needsYou && !row.quiet),
    ).toHaveLength(6);
    const totals = demoArchiveTotals(
      {
        fromCapturedAt: new Date(2026, 11, 29, 0, 0).getTime(),
        toCapturedAt: new Date(2026, 11, 30, 0, 0).getTime(),
      },
      NOW,
    );
    expect(totals.apps.reduce((sum, app) => sum + app.count, 0)).toBe(12);
    expect(
      totals.apps.find((app) => app.applicationId === "com.amazon.mShop.android.shopping")?.count,
    ).toBe(5);
  });

  it("pages with a cursor and includes every archive row status", () => {
    const first = demoArchiveInboxPage({ limit: 5 }, STORAGE, NOW);
    expect(first.items).toHaveLength(5);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    const second = demoArchiveInboxPage({ cursor: first.nextCursor, limit: 20 }, STORAGE, NOW);
    expect(second.items).toHaveLength(11);
    expect(second.hasMore).toBe(false);
    const statuses = new Set([...first.items, ...second.items].map((row) => row.status));
    expect(statuses).toEqual(
      new Set(["complete", "incomplete", "unreadable", "derived-only", "too-large"]),
    );
  });
});
