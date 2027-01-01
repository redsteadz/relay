import { describe, expect, it } from "vitest";

import type {
  ArchiveAppTotal,
  ArchiveInboxItem,
  ArchiveInboxMessageMetadata,
} from "@/features/inbox/api/archiveInbox";

import {
  pickTodayNeedsYou,
  presentTodayNeedsCard,
  todayArrivalBars,
  todayBounds,
  todayCardAppName,
  todayCounts,
  todayDateLabel,
  todaySourceKey,
  todaySources,
  todaySourcesNeedingYou,
} from "./todayPresentation";

const NOW = new Date(2026, 11, 29, 9, 0, 0); // Tuesday 29 Dec 2026, local time

function at(hours: number, minutes = 0): number {
  return new Date(2026, 11, 29, hours, minutes).getTime();
}

function item(overrides: Partial<ArchiveInboxItem> = {}): ArchiveInboxItem {
  const base: ArchiveInboxItem = {
    id: "a1",
    profileId: "profile-a",
    sourceKind: "notification",
    capturedAt: at(11, 5),
    status: "complete",
    applicationId: "com.example.app",
    appLabel: "Example",
    title: "Order update",
    preview: "Your parcel is out for delivery.",
    needsYou: false,
    reason: null,
    quiet: false,
    hidden: false,
    category: { id: "cat-delivery", name: "Deliveries", slug: "delivery" },
    scheduledAt: null,
    reviewReasons: [],
    eventId: "event-a1",
    threadKey: null,
    searchText: "order update your parcel is out for delivery",
    derived: null,
  };
  return { ...base, ...overrides };
}

function message(
  overrides: Partial<ArchiveInboxMessageMetadata> = {},
): ArchiveInboxMessageMetadata {
  return {
    id: "m1",
    profileId: "profile-a",
    sourceKind: "notification",
    capturedAt: at(11, 5),
    status: "complete",
    quiet: false,
    needsYou: false,
    ...overrides,
  };
}

const NO_LABELS = new Map<string, string>();
const LABELS = new Map([
  ["com.google.android.apps.messaging", "Messages"],
  ["com.amazon.mShop.android.shopping", "Amazon Shopping"],
  ["com.monzo.android", "Monzo"],
  ["com.ubercab.eats", "Uber Eats"],
  ["com.lufthansa.android", "Lufthansa"],
]);

describe("Today calendar helpers", () => {
  it("uses the reader's local midnight bounds for today", () => {
    const bounds = todayBounds(NOW);
    expect(new Date(bounds.fromCapturedAt).getHours()).toBe(0);
    expect(new Date(bounds.fromCapturedAt).getDate()).toBe(29);
    expect(new Date(bounds.toCapturedAt).getDate()).toBe(30);
    expect(bounds.toCapturedAt - bounds.fromCapturedAt).toBe(24 * 60 * 60 * 1000);
  });

  it("writes the date line as weekday, day and month", () => {
    expect(todayDateLabel(new Date(2026, 11, 28))).toBe("Mon 28 Dec");
    expect(todayDateLabel(new Date(2027, 0, 1))).toBe("Fri 1 Jan");
  });
});

describe("Today counts", () => {
  it("counts each repeated message and an oversized message as captured", () => {
    const repeated = Array.from({ length: 13 }, (_, index) =>
      message({ id: `repeat-${String(index)}`, repeatKey: "repeat-key" }),
    );
    const today = [
      ...repeated,
      message({ id: "oversized", status: "too-large" }),
      message({ id: "needs", needsYou: true }),
      message({ id: "quiet", quiet: true }),
    ];
    const needsYou = [
      item({
        id: "waiting-group",
        needsYou: true,
        reason: "has-date",
        repeatCount: 13,
        repeatNeedsYouCount: 13,
      }),
    ];
    expect(todayCounts(today, needsYou)).toEqual({
      captured: 16,
      needsYou: 13,
      filed: 13,
    });
  });

  it("counts an oversized message as captured even when it is the only message", () => {
    const today = [message({ id: "oversized", status: "too-large" })];
    expect(todayCounts(today, [])).toEqual({ captured: 1, needsYou: 0, filed: 0 });
  });

  it("shows zeroes for an empty day", () => {
    expect(todayCounts([], [])).toEqual({ captured: 0, needsYou: 0, filed: 0 });
  });

  it("picks the newest message still waiting on a person", () => {
    const older = item({ id: "older", capturedAt: at(8), needsYou: true, reason: "unsure" });
    const newer = item({ id: "newer", capturedAt: at(11), needsYou: true, reason: "has-date" });
    const filed = item({ id: "filed", capturedAt: at(12) });
    expect(pickTodayNeedsYou([older, filed, newer])?.id).toBe("newer");
    expect(pickTodayNeedsYou([filed])).toBeNull();
    expect(pickTodayNeedsYou([])).toBeNull();
  });
});

describe("Today Needs you card", () => {
  it("names the SMS app beside the time instead of the sender", () => {
    const text = item({
      id: "sms",
      sourceKind: "sms",
      applicationId: undefined,
      appLabel: "Messages",
      sender: "Sam",
      title: "Dinner at 8?",
      preview: "Dinner at 8?",
      needsYou: true,
      reason: "has-date",
      scheduledAt: new Date(2026, 11, 29, 20, 0).toISOString(),
      category: { id: "cat-personal", name: "Personal", slug: "personal" },
    });
    expect(todayCardAppName(text, LABELS, "com.google.android.apps.messaging")).toBe("Messages");
    expect(todayCardAppName(text, NO_LABELS, undefined)).toBe("Messages");

    const card = presentTodayNeedsCard(text, {
      labels: LABELS,
      now: NOW,
      smsPackage: "com.google.android.apps.messaging",
    });
    expect(card.row.title).toBe("Sam");
    expect(card.row.message).toBe("Dinner at 8?");
    expect(card.appName).toBe("Messages");
    expect(card.reasonTag).toMatchObject({
      label: "Due 8 PM",
      tone: "neutral",
      icon: "clock-outline",
    });
  });

  it("explains an unsure message and uses the app label for notifications", () => {
    const notification = item({
      id: "app",
      applicationId: "com.amazon.mShop.android.shopping",
      appLabel: "com.amazon.mShop.android.shopping",
      needsYou: true,
      reason: "unsure",
      preview: "Your parcel arrives soon.",
    });
    expect(todayCardAppName(notification, LABELS, undefined)).toBe("Amazon Shopping");
    const card = presentTodayNeedsCard(notification, {
      labels: LABELS,
      now: NOW,
      smsPackage: undefined,
    });
    expect(card.reasonTag).toMatchObject({ label: "Date unclear", icon: "alert-outline" });
  });
});

describe("Today arrival bars and sources", () => {
  it("puts every captured message, including repeats and oversized rows, in the bars", () => {
    const repeated = Array.from({ length: 13 }, (_, index) =>
      message({ id: `repeat-${String(index)}`, capturedAt: at(12) }),
    );
    const today = [
      message({ id: "night", capturedAt: at(1) }),
      message({ id: "morning", capturedAt: at(7) }),
      ...repeated,
      message({ id: "oversized", status: "too-large", capturedAt: at(13) }),
      message({ id: "evening", capturedAt: at(17) }),
      message({ id: "late", capturedAt: at(21) }),
    ];
    expect(todayArrivalBars(today)).toEqual([1, 1, 14, 1, 1]);
    expect(todayArrivalBars([])).toEqual([0, 0, 0, 0, 0]);
  });

  it("groups today's source totals, marks waiting ones, sorts and limits to four", () => {
    const apps: ArchiveAppTotal[] = [
      { applicationId: "com.monzo.android", sourceKind: "notification", count: 1 },
      { applicationId: "com.amazon.mShop.android.shopping", sourceKind: "notification", count: 13 },
      { applicationId: null, sourceKind: "sms", count: 2 },
      { applicationId: "com.ubercab.eats", sourceKind: "notification", count: 1 },
      { applicationId: "com.lufthansa.android", sourceKind: "notification", count: 0 },
    ];
    const needsYou = [
      item({
        id: "sms-waiting",
        sourceKind: "sms",
        applicationId: undefined,
        capturedAt: at(9),
        needsYou: true,
        reason: "has-date",
      }),
      item({
        id: "monzo-waiting",
        applicationId: "com.monzo.android",
        capturedAt: at(10),
        needsYou: true,
        reason: "has-date",
      }),
      item({
        id: "lufthansa-waiting",
        applicationId: "com.lufthansa.android",
        capturedAt: new Date(2026, 11, 28, 10).getTime(),
        needsYou: true,
        reason: "unsure",
      }),
    ];
    const keys = todaySourcesNeedingYou(needsYou, todayBounds(NOW));
    expect([...keys].sort()).toEqual(["com.monzo.android", "sms"]);
    expect(todaySourceKey("sms", undefined)).toBe("sms");
    expect(todaySourceKey("notification", "com.monzo.android")).toBe("com.monzo.android");

    const sources = todaySources(apps, keys, LABELS, "com.google.android.apps.messaging");
    expect(sources).toHaveLength(4);
    expect(sources.map((source) => [source.name, source.count, source.needsYou])).toEqual([
      ["Amazon Shopping", 13, false],
      ["Texts", 2, true],
      ["Monzo", 1, true],
      ["Uber Eats", 1, false],
    ]);
  });
});
