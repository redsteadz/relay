import { describe, expect, it } from "vitest";

import type { ArchiveInboxItem } from "@/features/inbox/api/archiveInbox";

import {
  isTodayCountable,
  pickTodayNeedsYou,
  presentTodayNeedsCard,
  todayArrivalBars,
  todayBounds,
  todayCardAppName,
  todayCounts,
  todayDateLabel,
  todaySources,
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

const NO_LABELS = new Map<string, string>();
const SMS_LABELS = new Map([
  ["com.google.android.apps.messaging", "Messages"],
  ["com.amazon.mShop.android.shopping", "Amazon"],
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
  it("counts captured and filed today while excluding oversized rows", () => {
    const today = [
      item({ id: "complete-a", status: "complete" }),
      item({ id: "complete-b", status: "complete", category: null }),
      item({ id: "quiet", quiet: true, category: null }),
      item({ id: "needs", needsYou: true, reason: "unsure" }),
      item({ id: "too-large", status: "too-large", category: null }),
    ];
    const needsYou = [
      item({ id: "needs", needsYou: true, reason: "unsure" }),
      item({ id: "older", needsYou: true, reason: "has-date" }),
      item({ id: "filed-not-waiting" }),
    ];
    expect(todayCounts(today, needsYou)).toEqual({
      captured: 4,
      needsYou: 2,
      filed: 2,
    });
    expect(isTodayCountable(item({ status: "too-large" }))).toBe(false);
    expect(isTodayCountable(item({ status: "unreadable" }))).toBe(true);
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
    expect(todayCardAppName(text, SMS_LABELS, "com.google.android.apps.messaging")).toBe(
      "Messages",
    );
    expect(todayCardAppName(text, NO_LABELS, undefined)).toBe("Messages");

    const card = presentTodayNeedsCard(text, {
      labels: SMS_LABELS,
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
    expect(todayCardAppName(notification, SMS_LABELS, undefined)).toBe("Amazon");
    const card = presentTodayNeedsCard(notification, {
      labels: SMS_LABELS,
      now: NOW,
      smsPackage: undefined,
    });
    expect(card.reasonTag).toMatchObject({ label: "Date unclear", icon: "alert-outline" });
  });
});

describe("Today arrival bars and sources", () => {
  it("puts each countable message in one of five day-part bars", () => {
    const today = [
      item({ id: "night", capturedAt: at(1) }),
      item({ id: "morning", capturedAt: at(7) }),
      item({ id: "noon", capturedAt: at(12) }),
      item({ id: "evening", capturedAt: at(17) }),
      item({ id: "late", capturedAt: at(21) }),
      item({ id: "late-2", capturedAt: at(22) }),
      item({ id: "oversized", status: "too-large", capturedAt: at(13) }),
    ];
    expect(todayArrivalBars(today)).toEqual([1, 1, 1, 1, 2]);
    expect(todayArrivalBars([])).toEqual([0, 0, 0, 0, 0]);
  });

  it("groups today's sources, marks waiting ones, sorts and limits to four", () => {
    const sms = {
      sourceKind: "sms",
      applicationId: undefined,
      appLabel: "Messages",
      sender: "Sam",
      category: { id: "cat-personal", name: "Personal", slug: "personal" },
    } as const;
    const today = [
      item({
        id: "amazon-1",
        applicationId: "com.amazon.mShop.android.shopping",
        appLabel: "Amazon",
      }),
      item({
        id: "amazon-2",
        applicationId: "com.amazon.mShop.android.shopping",
        appLabel: "Amazon",
      }),
      item({ id: "sms-1", ...sms, needsYou: true, reason: "has-date" }),
      item({ id: "sms-2", ...sms }),
      item({ id: "monzo-1", applicationId: "com.monzo.android", appLabel: "Monzo" }),
      item({ id: "uber-1", applicationId: "com.ubercab.eats", appLabel: "Uber Eats" }),
      item({ id: "lufthansa-1", applicationId: "com.lufthansa.android", appLabel: "Lufthansa" }),
      item({
        id: "oversized",
        status: "too-large",
        applicationId: "com.amazon.mShop.android.shopping",
        appLabel: "Amazon",
      }),
    ];
    const sources = todaySources(today, SMS_LABELS, "com.google.android.apps.messaging");
    expect(sources).toHaveLength(4);
    expect(sources.map((source) => [source.name, source.count, source.needsYou])).toEqual([
      ["Amazon", 2, false],
      ["Texts", 2, true],
      ["Lufthansa", 1, false],
      ["Monzo", 1, false],
    ]);
  });
});
