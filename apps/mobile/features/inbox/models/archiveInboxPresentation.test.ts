import { describe, expect, it } from "vitest";

import type { ArchiveInboxItem } from "../api/archiveInbox";
import {
  activeFilterChips,
  activeFilterCount,
  applicationOptionsFor,
  applicationOptionsFromTotals,
  archiveFilterFor,
  archiveTotalsFilterFor,
  categoryNameMatchesQuery,
  archiveQueryFor,
  archiveAppIdentity,
  archiveRowAccessibilityLabel,
  categoryOptionsFor,
  rowMessageDuplicatesTitle,
  categoryOptionsFromTotals,
  categoryTone,
  dateRangeFor,
  formatAuthorList,
  formatRowTime,
  hasActiveSearchOrFilter,
  mergeArchiveRows,
  mergeRefreshedArchiveRows,
  needsYouReason,
  presentArchiveRow,
  removeActiveFilter,
  summariseBentoCategories,
  summariseBentoCategoriesFromTotals,
  type BentoFilterState,
} from "./archiveInboxPresentation";

const NOW = new Date(2026, 11, 29, 9, 0, 0); // Tuesday 29 Dec 2026, local time

function item(overrides: Partial<ArchiveInboxItem> = {}): ArchiveInboxItem {
  const base: ArchiveInboxItem = {
    id: "a1",
    profileId: "profile-a",
    sourceKind: "notification",
    capturedAt: new Date(2026, 11, 29, 11, 5).getTime(),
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

describe("Bento filters", () => {
  it("maps each list to the archive read and applies Reason only on Needs you", () => {
    const filter: BentoFilterState = {
      applicationId: "com.example.app",
      categoryId: "cat-travel",
      reason: "has-date",
      date: "week",
    };
    const needs = archiveFilterFor("needs-you", filter, "  parcel ", NOW);
    expect(needs).toMatchObject({
      applicationId: "com.example.app",
      categoryId: "cat-travel",
      reason: "has-date",
      query: "parcel",
    });
    const all = archiveFilterFor("all", filter, "", NOW);
    expect(all?.reason).toBeUndefined();
    const quiet = archiveFilterFor("quiet", filter, "", NOW);
    expect(quiet?.reason).toBeUndefined();
    expect(archiveQueryFor("categories", filter, "", null, NOW).list).toBe("all");
    expect(archiveQueryFor("needs-you", filter, "", null, NOW).list).toBe("needs-you");
  });

  it("scopes filtered totals to app, source and date, and searches category names only", () => {
    const week = dateRangeFor("week", NOW);
    expect(
      archiveTotalsFilterFor(
        {
          sourceKind: "sms",
          categoryId: "cat-personal",
          reason: "unsure",
          date: "week",
        },
        NOW,
      ),
    ).toEqual({ sourceKind: "sms", ...week });
    expect(
      archiveTotalsFilterFor({ applicationId: "com.monzo.android", date: "any" }, NOW),
    ).toEqual({ applicationId: "com.monzo.android" });
    expect(categoryNameMatchesQuery("Deliveries", "deliv")).toBe(true);
    expect(categoryNameMatchesQuery("Deliveries", "promo")).toBe(false);
    expect(categoryNameMatchesQuery("Personal", "  per  ")).toBe(true);
  });

  it("uses local calendar bounds for Today, This week and This month", () => {
    const today = dateRangeFor("today", NOW);
    expect(new Date(today.fromCapturedAt ?? 0).getHours()).toBe(0);
    expect(new Date(today.fromCapturedAt ?? 0).getDate()).toBe(29);
    expect(new Date(today.toCapturedAt ?? 0).getDate()).toBe(30);

    const week = dateRangeFor("week", NOW);
    expect(new Date(week.fromCapturedAt ?? 0).getDay()).toBe(1);
    expect(new Date(week.fromCapturedAt ?? 0).getDate()).toBe(28);
    expect(new Date(week.toCapturedAt ?? 0).getDate()).toBe(4);

    const month = dateRangeFor("month", NOW);
    expect(new Date(month.fromCapturedAt ?? 0).getMonth()).toBe(11);
    expect(new Date(month.fromCapturedAt ?? 0).getDate()).toBe(1);
    expect(new Date(month.toCapturedAt ?? 0).getMonth()).toBe(0);
    expect(dateRangeFor("any", NOW)).toEqual({});
  });

  it("counts and names active filters and removes one without touching the rest", () => {
    const filter: BentoFilterState = {
      sourceKind: "sms",
      categoryId: "cat-personal",
      reason: "unsure",
      date: "today",
    };
    expect(activeFilterCount(filter)).toBe(4);
    expect(activeFilterCount({ date: "any" })).toBe(0);
    const chips = activeFilterChips(filter, { appName: "Messages", categoryName: "Personal" });
    expect(chips.map((chip) => chip.label)).toEqual([
      "Messages",
      "Personal",
      "Today",
      "Relay is unsure",
    ]);
    expect(removeActiveFilter(filter, "app")).toEqual({
      categoryId: "cat-personal",
      reason: "unsure",
      date: "today",
    });
    expect(removeActiveFilter(filter, "date").date).toBeUndefined();
    expect(hasActiveSearchOrFilter({}, " ", "all")).toBe(false);
    expect(hasActiveSearchOrFilter({}, "parcel", "all")).toBe(true);
  });
});

describe("Bento row presentation", () => {
  it("names the reason in a few words with the deadline when it is known", () => {
    const due = item({
      needsYou: true,
      reason: "has-date",
      scheduledAt: new Date(2026, 11, 29, 20, 0).toISOString(),
    });
    expect(needsYouReason(due, NOW)).toBe("Due 8 PM");
    expect(
      needsYouReason(
        item({
          needsYou: true,
          reason: "has-date",
          scheduledAt: new Date(2026, 11, 29, 17, 30).toISOString(),
        }),
        NOW,
      ),
    ).toBe("Due 5:30 PM");
    expect(
      needsYouReason(
        item({
          needsYou: true,
          reason: "has-date",
          scheduledAt: new Date(2026, 11, 30, 8, 0).toISOString(),
        }),
        NOW,
      ),
    ).toBe("Due 30 Dec, 8 AM");
    expect(needsYouReason(item({ needsYou: true, reason: "unsure" }), NOW)).toBe("Date unclear");
    expect(
      needsYouReason(item({ needsYou: true, reason: "has-date", scheduledAt: null }), NOW),
    ).toBe("Has a date");
    expect(formatRowTime(0, NOW)).toBe("Unknown time");
  });

  it("prefers the phone label, never shows a package id, and falls back to a first letter", () => {
    const labels = new Map([
      ["com.example.app", "Example Bank"],
      ["com.google.android.apps.messaging", "Messages"],
    ]);
    const installed = archiveAppIdentity(
      item({ appLabel: "com.example.app" }),
      labels,
      "com.google.android.apps.messaging",
    );
    expect(installed.name).toBe("Example Bank");
    expect(installed.packageName).toBe("com.example.app");
    expect(installed.letter).toBe("E");

    const unknown = archiveAppIdentity(
      item({
        appLabel: "com.uninstalled.app",
        applicationId: "com.uninstalled.app",
        category: null,
      }),
      labels,
      "com.google.android.apps.messaging",
    );
    expect(unknown.name).toBe("Unknown app");
    expect(unknown.letter).toBe("?");
    expect(unknown.tone).toBe("neutral");
    expect(unknown.name).not.toContain("com.uninstalled.app");

    const sms = archiveAppIdentity(
      item({
        sourceKind: "sms",
        applicationId: undefined,
        appLabel: "Messages",
        sender: "Sam",
        category: { id: "cat-personal", name: "Personal", slug: "personal" },
      }),
      labels,
      "com.google.android.apps.messaging",
    );
    expect(sms.name).toBe("Sam");
    expect(sms.packageName).toBe("com.google.android.apps.messaging");
    expect(sms.isSms).toBe(true);
    expect(sms.tone).toBe("rose");

    const uninstalled = archiveAppIdentity(
      item({
        appLabel: "Lufthansa",
        applicationId: "com.lufthansa.android",
        category: { id: "cat-travel", name: "Travel", slug: "travel" },
      }),
      labels,
      "com.google.android.apps.messaging",
    );
    expect(uninstalled.name).toBe("Lufthansa");
    expect(uninstalled.letter).toBe("L");
    expect(uninstalled.tone).toBe("lilac");
  });

  it("puts state and category tags on a complete row", () => {
    const filed = presentArchiveRow(item(), { labels: new Map(), now: NOW });
    expect(filed.tags.map((tag) => tag.label)).toEqual(["Filed", "Deliveries"]);
    expect(filed.message).toBe("Your parcel is out for delivery.");
    expect(filed.time).toBe("11:05");

    const needs = presentArchiveRow(
      item({
        needsYou: true,
        reason: "has-date",
        scheduledAt: new Date(2026, 11, 29, 20, 0).toISOString(),
        category: { id: "cat-personal", name: "Personal", slug: "personal" },
      }),
      { labels: new Map(), now: NOW },
    );
    expect(needs.tags.map((tag) => tag.label)).toEqual(["Needs you", "Due 8 PM", "Personal"]);

    const quiet = presentArchiveRow(
      item({
        quiet: true,
        category: { id: "cat-promo", name: "Promotions", slug: "promotion" },
        appLabel: "Uber Eats",
      }),
      { labels: new Map(), now: NOW },
    );
    expect(quiet.tags.map((tag) => tag.label)).toEqual(["Quiet", "Promotions"]);

    const both = presentArchiveRow(item({ needsYou: true, reason: "unsure", quiet: true }), {
      labels: new Map(),
      now: NOW,
    });
    expect(both.tags.map((tag) => tag.label)).toEqual([
      "Needs you",
      "Date unclear",
      "Quiet",
      "Deliveries",
    ]);
  });

  it("draws every archive row status with honest copy", () => {
    const unreadable = presentArchiveRow(item({ status: "unreadable", category: null }), {
      labels: new Map(),
      now: NOW,
    });
    expect(unreadable.message).toBe("Couldn't read this message.");
    expect(unreadable.note).toBe("Saved. Relay tries again.");
    expect(unreadable.tags.map((tag) => tag.label)).toEqual(["Unreadable"]);

    const incomplete = presentArchiveRow(
      item({ status: "incomplete", category: null, preview: undefined, title: "Unknown" }),
      { labels: new Map(), now: NOW },
    );
    expect(incomplete.tags.map((tag) => tag.label)).toEqual(["Incomplete"]);
    expect(incomplete.message).toBe("Unknown");

    const derivedOnly = presentArchiveRow(
      item({
        status: "derived-only",
        category: null,
        title: "Dinner with Sam",
        preview: undefined,
      }),
      { labels: new Map(), now: NOW },
    );
    expect(derivedOnly.message).toBe("Original text wasn't saved");
    expect(derivedOnly.note).toBe("Facts kept: Dinner with Sam");
    expect(derivedOnly.tags.map((tag) => tag.label)).toEqual(["Facts only"]);

    const tooLarge = presentArchiveRow(item({ status: "too-large", category: null }), {
      labels: new Map(),
      now: NOW,
    });
    expect(tooLarge.message).toBe("Saved, too large to display.");
    expect(tooLarge.tags.map((tag) => tag.label)).toEqual(["Too large"]);
    expect(tooLarge.unreadable).toBe(false);
  });

  it("titles a row with the group, sender or headline before the app name", () => {
    const labels = new Map([["com.example.chatapp", "ChatApp"]]);
    const chat = {
      applicationId: "com.example.chatapp",
      appLabel: "ChatApp",
      title: "Dinner?",
      preview: "Are we still on for 7? I booked the window table.",
    };

    const direct = presentArchiveRow(
      item({
        ...chat,
        conversationTitle: "Ada Lovelace",
        sender: "Ada Lovelace",
        subject: "Dinner?",
      }),
      { labels, now: NOW },
    );
    expect(direct.title).toBe("Ada Lovelace");
    expect(direct.author).toBeUndefined();
    expect(direct.message).toBe("Are we still on for 7? I booked the window table.");
    expect(direct.app.name).toBe("ChatApp");

    const sender = presentArchiveRow(
      item({
        ...chat,
        sender: "Grace Hopper",
        subject: "Lunch",
        preview: "See you at noon in the cafe.",
      }),
      { labels, now: NOW },
    );
    expect(sender.title).toBe("Grace Hopper");
    expect(sender.author).toBeUndefined();
    expect(sender.message).toBe("See you at noon in the cafe.");

    const headline = presentArchiveRow(
      item({
        ...chat,
        applicationId: "com.example.parcel",
        appLabel: "ParcelPal",
        subject: "Parcel arrives today",
        preview: "Between 2 and 4 PM.",
      }),
      { labels, now: NOW },
    );
    expect(headline.title).toBe("Parcel arrives today");
    expect(headline.message).toBe("Between 2 and 4 PM.");

    const appOnly = presentArchiveRow(
      item({
        ...chat,
        applicationId: "com.example.parcel",
        appLabel: "ParcelPal",
        title: "ParcelPal",
        preview: "Your parcel is at the door.",
      }),
      { labels, now: NOW },
    );
    expect(appOnly.title).toBe("ParcelPal");
    expect(appOnly.message).toBe("Your parcel is at the door.");
  });

  it("names the group and its author for group chat messages", () => {
    const labels = new Map([["com.example.chatapp", "ChatApp"]]);
    const group = (sender: string, body: string) =>
      presentArchiveRow(
        item({
          applicationId: "com.example.chatapp",
          appLabel: "ChatApp",
          conversationTitle: "Weekend Trip",
          sender,
          subject: "Weekend Trip",
          title: "Weekend Trip",
          preview: body,
        }),
        { labels, now: NOW },
      );

    const linus = group("Linus", "Bringing snacks");
    expect(linus.title).toBe("Weekend Trip");
    expect(linus.author).toBe("Linus");
    expect(linus.message).toBe("Bringing snacks");

    const grace = group("Grace Hopper", "I have the map");
    expect(grace.title).toBe("Weekend Trip");
    expect(grace.author).toBe("Grace Hopper");

    const label = archiveRowAccessibilityLabel(linus);
    expect(label).toBe("ChatApp. Weekend Trip. Linus. Bringing snacks. 11:05. Filed, Deliveries");
  });

  it("treats blank and package-shaped headings as absent", () => {
    const labels = new Map([["com.example.chatapp", "ChatApp"]]);
    const blank = presentArchiveRow(
      item({
        applicationId: "com.example.chatapp",
        appLabel: "ChatApp",
        conversationTitle: "   ",
        sender: "  ",
        subject: "\t ",
        preview: "Still here",
      }),
      { labels, now: NOW },
    );
    expect(blank.title).toBe("ChatApp");
    expect(blank.author).toBeUndefined();

    const packageID = presentArchiveRow(
      item({
        applicationId: "com.example.chatapp",
        appLabel: "ChatApp",
        sender: "com.example.chatapp",
        subject: undefined,
        preview: "Still here",
      }),
      { labels, now: NOW },
    );
    expect(packageID.title).toBe("ChatApp");
    expect(packageID.author).toBeUndefined();

    const unknown = presentArchiveRow(
      item({
        status: "derived-only",
        category: null,
        applicationId: undefined,
        appLabel: "",
        title: "Dinner with Sam",
        preview: undefined,
      }),
      { labels, now: NOW },
    );
    expect(unknown.title).toBe("Unknown app");
    expect(unknown.note).toBe("Facts kept: Dinner with Sam");
  });

  it("includes the app name first in the screen reader label", () => {
    const labels = new Map([["com.example.monzo", "Monzo"]]);
    const row = presentArchiveRow(
      item({
        applicationId: "com.example.monzo",
        appLabel: "Monzo",
        subject: "Payment",
        preview: "Payment of $24.50 completed.",
        quiet: true,
        category: { id: "cat-tx", name: "Transactions", slug: "transaction" },
      }),
      { labels, now: NOW },
    );
    expect(row.title).toBe("Payment");
    expect(archiveRowAccessibilityLabel(row)).toBe(
      "Monzo. Payment. Payment of $24.50 completed. 11:05. Quiet, Transactions",
    );

    const sms = presentArchiveRow(
      item({
        sourceKind: "sms",
        applicationId: undefined,
        appLabel: "Messages",
        sender: "Sam",
        preview: "Dinner at 8?",
        category: { id: "cat-personal", name: "Personal", slug: "personal" },
      }),
      { labels, now: NOW, smsPackage: "com.google.android.apps.messaging" },
    );
    expect(sms.title).toBe("Sam");
    expect(archiveRowAccessibilityLabel(sms)).toBe("Sam. Dinner at 8? 11:05. Filed, Personal");
  });

  it("shows a headline-only notification once, not as both title and message", () => {
    expect(rowMessageDuplicatesTitle("Parcel arrives today", "Parcel arrives today.")).toBe(true);
    expect(rowMessageDuplicatesTitle("Your order has shipped", "  Your order has shipped  ")).toBe(
      true,
    );
    expect(rowMessageDuplicatesTitle("Parcel arrives today", "Between 2 and 4 PM.")).toBe(false);
    expect(rowMessageDuplicatesTitle("Ada Lovelace", "Dinner at 8?")).toBe(false);

    const labels = new Map([["com.example.parcel", "ParcelPal"]]);
    const row = presentArchiveRow(
      item({
        applicationId: "com.example.parcel",
        appLabel: "ParcelPal",
        subject: "Parcel arrives today",
        preview: "Parcel arrives today.",
      }),
      { labels, now: NOW },
    );
    expect(row.title).toBe("Parcel arrives today");
    expect(rowMessageDuplicatesTitle(row.title, row.message)).toBe(true);
    expect(archiveRowAccessibilityLabel(row)).toBe(
      "ParcelPal. Parcel arrives today. 11:05. Filed, Deliveries",
    );
  });

  it("names every author and count on a repeated group row", () => {
    expect(formatAuthorList(["Linus"])).toBe("Linus");
    expect(formatAuthorList(["Linus", "Grace Hopper"])).toBe("Linus and Grace Hopper");
    expect(formatAuthorList(["Ada", "Grace", "Linus"])).toBe("Ada, Grace and Linus");

    const labels = new Map([["com.example.chatapp", "ChatApp"]]);
    const grouped = presentArchiveRow(
      item({
        applicationId: "com.example.chatapp",
        appLabel: "ChatApp",
        conversationTitle: "Weekend Trip",
        sender: "Linus",
        subject: "Weekend Trip",
        preview: "On my way",
        repeatCount: 2,
        repeatQuietCount: 0,
        repeatNeedsYouCount: 0,
        repeatAuthors: ["Grace Hopper", "Linus"],
        repeatKey: "v1-key",
        category: { id: "cat-travel", name: "Travel", slug: "travel" },
      }),
      { labels, now: NOW },
    );
    expect(grouped.title).toBe("Weekend Trip");
    expect(grouped.author).toBe("Grace Hopper and Linus");
    expect(grouped.repeatCount).toBe(2);
    expect(grouped.repeatAuthors).toEqual(["Grace Hopper", "Linus"]);
    expect(grouped.repeatKey).toBe("v1-key");
    expect(archiveRowAccessibilityLabel(grouped)).toBe(
      "ChatApp. Weekend Trip. Grace Hopper and Linus. On my way. 2 copies. 11:05. Filed, Travel",
    );

    const direct = presentArchiveRow(
      item({
        applicationId: "com.example.chatapp",
        appLabel: "ChatApp",
        conversationTitle: "Ada Lovelace",
        sender: "Ada Lovelace",
        subject: "Dinner?",
        preview: "Are we still on for 7?",
        repeatCount: 12,
        repeatAuthors: ["Ada Lovelace"],
        repeatKey: "v1-dinner",
      }),
      { labels, now: NOW },
    );
    expect(direct.title).toBe("Ada Lovelace");
    expect(direct.author).toBeUndefined();
    expect(direct.repeatCount).toBe(12);
    expect(archiveRowAccessibilityLabel(direct)).toBe(
      "ChatApp. Ada Lovelace. Are we still on for 7? 12 copies. 11:05. Filed, Deliveries",
    );

    const single = presentArchiveRow(item(), { labels, now: NOW });
    expect(single.repeatCount).toBe(1);
    expect(single.repeatAuthors).toBeUndefined();
  });
});

describe("Bento categories, options and pages", () => {
  it("assigns approved category colours and keeps Personal rose", () => {
    expect(categoryTone({ name: "Deliveries", slug: "delivery" })).toBe("butter");
    expect(categoryTone({ name: "Promotions", slug: "promotion" })).toBe("mint");
    expect(categoryTone({ name: "Transactions", slug: "transaction" })).toBe("sky");
    expect(categoryTone({ name: "Travel", slug: "travel" })).toBe("lilac");
    expect(categoryTone({ name: "Personal", slug: "personal" })).toBe("rose");
  });

  it("summarises categories with counts and the single sending app when there is one", () => {
    const labels = new Map([["com.example.app", "Amazon"]]);
    const rows = [
      item({ id: "1" }),
      item({ id: "2", applicationId: "com.example.app", appLabel: "Amazon" }),
      item({
        id: "3",
        category: { id: "cat-travel", name: "Travel", slug: "travel" },
        applicationId: "com.lufthansa.android",
        appLabel: "Lufthansa",
      }),
    ];
    const summaries = summariseBentoCategories(
      rows,
      [{ id: "cat-personal", name: "Personal", slug: "personal" }],
      labels,
      "com.google.android.apps.messaging",
    );
    expect(summaries.find((entry) => entry.slug === "delivery")).toMatchObject({
      count: 2,
      subtitle: "2 messages",
      tone: "butter",
    });
    expect(summaries.find((entry) => entry.slug === "travel")).toMatchObject({
      count: 1,
      appNames: ["Lufthansa"],
      subtitle: "1 message · from Lufthansa",
      tone: "lilac",
    });
    expect(summaries.find((entry) => entry.slug === "personal")).toMatchObject({
      count: 0,
      subtitle: "No messages yet",
    });
  });

  it("builds filter options from loaded rows and local categories, always offering Texts", () => {
    const labels = new Map([
      ["com.amazon.mShop.android.shopping", "Amazon Shopping"],
      ["com.google.android.apps.messaging", "Messages"],
    ]);
    const rows = [
      item({ appLabel: "Amazon", applicationId: "com.amazon.mShop.android.shopping" }),
      item({
        id: "2",
        sourceKind: "sms",
        applicationId: undefined,
        appLabel: "Messages",
        sender: "Sam",
      }),
      item({
        id: "3",
        applicationId: "com.unknown.app",
        appLabel: "com.unknown.app",
        category: null,
      }),
    ];
    const apps = applicationOptionsFor(rows, labels, "com.google.android.apps.messaging");
    expect(apps.map((app) => app.label)).toEqual(["Amazon", "Messages"]);
    expect(apps.find((app) => app.isSms)).toMatchObject({
      sourceKind: "sms",
      packageName: "com.google.android.apps.messaging",
    });
    const categories = categoryOptionsFor(rows, [
      { id: "cat-personal", name: "Personal", slug: "personal" },
    ]);
    expect(categories.map((category) => category.label)).toEqual(["Deliveries", "Personal"]);
  });

  it("uses whole-archive totals for category counts and apps beyond the loaded page", () => {
    const labels = new Map([
      ["com.unloaded.app", "Trainline"],
      ["com.google.android.apps.messaging", "Messages"],
    ]);
    const loaded = [
      item({
        id: "1",
        category: { id: "cat-delivery", name: "Deliveries", slug: "delivery" },
      }),
    ];
    const totals = {
      categories: [
        { id: "cat-delivery", name: "Deliveries", slug: "delivery", count: 12 },
        { id: "cat-travel", name: "Travel", slug: "travel", count: 0 },
      ],
      unfiledCount: 2,
      apps: [
        { applicationId: "com.unloaded.app", sourceKind: "notification", count: 5 },
        { applicationId: "com.example.app", sourceKind: "notification", count: 1 },
        { applicationId: null, sourceKind: "sms", count: 2 },
      ],
    };
    const summaries = summariseBentoCategoriesFromTotals(
      totals,
      loaded,
      labels,
      "com.google.android.apps.messaging",
    );
    expect(summaries.find((entry) => entry.slug === "delivery")).toMatchObject({
      count: 12,
      subtitle: "12 messages",
    });
    expect(summaries.find((entry) => entry.slug === "travel")).toMatchObject({
      count: 0,
      subtitle: "No messages yet",
    });

    const apps = applicationOptionsFromTotals(
      totals.apps,
      labels,
      "com.google.android.apps.messaging",
      loaded,
    );
    expect(apps.map((app) => app.label)).toEqual(["Example", "Messages", "Trainline"]);
    expect(apps.find((app) => app.applicationId === "com.unloaded.app")).toMatchObject({
      label: "Trainline",
    });

    const categories = categoryOptionsFromTotals(totals.categories, loaded);
    expect(categories.map((category) => category.label)).toEqual(["Deliveries", "Travel"]);
  });

  it("keeps archived categories for their messages but not as filter choices, in saved order", () => {
    const totals = {
      categories: [
        { id: "cat-work", name: "Work", slug: "work", count: 2 },
        { id: "cat-bills", name: "Bills", slug: "bills", count: 3, archived: true },
        { id: "cat-delivery", name: "Deliveries", slug: "delivery", count: 4 },
      ],
      unfiledCount: 0,
      apps: [],
    };
    const summaries = summariseBentoCategoriesFromTotals(totals, [], new Map(), undefined);
    expect(summaries.map((entry) => entry.name)).toEqual(["Work", "Bills", "Deliveries"]);
    expect(categoryOptionsFromTotals(totals.categories).map((category) => category.label)).toEqual([
      "Work",
      "Deliveries",
    ]);
    const loaded = [
      item({
        id: "archived-row",
        category: { id: "cat-bills", name: "Bills", slug: "bills" },
      }),
    ];
    expect(
      categoryOptionsFromTotals(totals.categories, loaded).map((category) => category.label),
    ).toEqual(["Work", "Deliveries"]);
  });

  it("merges pages by profile and archive id without duplicates", () => {
    const first = item({ id: "a" });
    const second = item({ id: "b" });
    const merged = mergeArchiveRows([first], [first, second]);
    expect(merged.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("updates a repeated group count in place when a new copy arrives across the refresh boundary", () => {
    const olderGroup = item({
      id: "repeat-old",
      capturedAt: 50,
      repeatKey: "key-dinner",
      repeatCount: 12,
      repeatQuietCount: 1,
      repeatNeedsYouCount: 0,
      quiet: false,
      repeatAuthors: ["Grace Hopper", "Linus"],
    });
    const refreshedGroup = item({
      id: "repeat-new",
      capturedAt: 100,
      repeatKey: "key-dinner",
      repeatCount: 1,
      repeatQuietCount: 0,
      repeatNeedsYouCount: 1,
      needsYou: true,
      reason: "has-date",
    });
    const merged = mergeRefreshedArchiveRows([olderGroup], [refreshedGroup], 60);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("repeat-new");
    expect(merged[0]?.repeatCount).toBe(13);
    expect(merged[0]?.repeatQuietCount).toBe(1);
    expect(merged[0]?.repeatNeedsYouCount).toBe(1);
    expect(merged[0]?.quiet).toBe(false);
    expect(merged[0]?.needsYou).toBe(true);
    expect(merged[0]?.repeatAuthors).toEqual(["Grace Hopper", "Linus"]);
  });

  it("uses the re-read rows for the refreshed range and keeps older loaded rows", () => {
    const newest = item({ id: "newest", capturedAt: 100 });
    const older = item({ id: "older", capturedAt: 50 });
    const middle = item({ id: "middle", capturedAt: 75 });
    const merged = mergeRefreshedArchiveRows([newest, older], [newest, middle], 60);
    expect(merged.map((entry) => entry.id)).toEqual(["newest", "middle", "older"]);
    const keptOldest = mergeRefreshedArchiveRows([newest, older], [newest], 60);
    expect(keptOldest.map((entry) => entry.id)).toEqual(["newest", "older"]);
    const removedStale = mergeRefreshedArchiveRows([newest, older], [newest], 0);
    expect(removedStale.map((entry) => entry.id)).toEqual(["newest"]);
    const sorted = item({
      id: "newest",
      capturedAt: 100,
      category: { id: "c", name: "Deliveries", slug: "deliveries" },
    });
    const replaced = mergeRefreshedArchiveRows([newest], [sorted], 50);
    expect(replaced[0]?.category?.name).toBe("Deliveries");
  });
});
