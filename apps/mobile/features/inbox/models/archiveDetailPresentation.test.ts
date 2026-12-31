import { describe, expect, it } from "vitest";

import type { ArchiveInboxItem } from "../api/archiveInbox";
import {
  archiveDetailAppName,
  archiveDetailMessage,
  archiveDetailSubtitle,
  archiveWhyDiscloses,
  archiveWhyLines,
  openAppFailureMessage,
  type OpenAppFailureReason,
} from "./archiveDetailPresentation";
import { presentArchiveRow } from "./archiveInboxPresentation";
import type { InboxItem } from "./inboxPresentation";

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

function filed(method: string, origin: "device" | "server" = "device"): InboxItem {
  return {
    category: { confidence: 0.9, filterRuleId: "rule-1", method, name: "Deliveries", origin },
  } as unknown as InboxItem;
}

describe("message screen presentation", () => {
  it("shows the saved full body rather than the row preview", () => {
    const long = `${"The full message body. ".repeat(80)}End of message.`;
    const entry = item({ sender: "Ada Lovelace", body: long, preview: "The full message body." });
    const row = presentArchiveRow(entry, { labels: new Map(), now: NOW });
    expect(row.message).toBe("The full message body.");
    const detail = archiveDetailMessage(entry, row);
    expect(detail.text).toBe(long);
    expect(detail.duplicate).toBe(false);
    expect(detail.note).toBeUndefined();
  });

  it("keeps the row placeholder for rows with no displayable text", () => {
    const labels = new Map<string, string>();
    const unreadable = item({ status: "unreadable", category: null });
    const unreadableRow = presentArchiveRow(unreadable, { labels, now: NOW });
    expect(archiveDetailMessage(unreadable, unreadableRow)).toEqual({
      text: "Couldn't read this message.",
      note: "Saved. Relay tries again.",
      duplicate: false,
    });

    const tooLarge = item({ status: "too-large", category: null, body: "x".repeat(4000) });
    const tooLargeRow = presentArchiveRow(tooLarge, { labels, now: NOW });
    expect(archiveDetailMessage(tooLarge, tooLargeRow).text).toBe("Saved, too large to display.");

    const derivedOnly = item({
      status: "derived-only",
      category: null,
      title: "Dinner with Sam",
      preview: undefined,
    });
    const derivedRow = presentArchiveRow(derivedOnly, { labels, now: NOW });
    expect(archiveDetailMessage(derivedOnly, derivedRow)).toEqual({
      text: "Original text wasn't saved",
      note: "Facts kept: Dinner with Sam",
      duplicate: false,
    });
  });

  it("marks a headline-only message that repeats the heading", () => {
    const entry = item({
      subject: "Parcel arrives today",
      preview: "Parcel arrives today.",
      body: "Parcel arrives today.",
    });
    const row = presentArchiveRow(entry, { labels: new Map(), now: NOW });
    expect(archiveDetailMessage(entry, row).duplicate).toBe(true);
  });

  it("names author, app and time without repeating the heading", () => {
    const labels = new Map([
      ["com.example.chatapp", "ChatApp"],
      ["com.google.android.apps.messaging", "Messages"],
    ]);
    const chat = presentArchiveRow(
      item({
        applicationId: "com.example.chatapp",
        appLabel: "ChatApp",
        conversationTitle: "Weekend Trip",
        sender: "Linus",
        subject: "Weekend Trip",
        preview: "On my way",
      }),
      { labels, now: NOW },
    );
    expect(archiveDetailAppName(chat, labels, undefined)).toBe("ChatApp");
    expect(archiveDetailSubtitle(chat, "ChatApp")).toBe("Linus · ChatApp · 11:05");

    const sms = presentArchiveRow(
      item({
        sourceKind: "sms",
        applicationId: undefined,
        appLabel: "Messages",
        sender: "Sam",
        preview: "Dinner at 8?",
      }),
      { labels, now: NOW, smsPackage: "com.google.android.apps.messaging" },
    );
    expect(archiveDetailAppName(sms, labels, "com.google.android.apps.messaging")).toBe("Messages");
    expect(archiveDetailSubtitle(sms, "Messages")).toBe("Messages · 11:05");

    const smsNoLabel = presentArchiveRow(
      item({ sourceKind: "sms", applicationId: undefined, sender: "Sam", preview: "Dinner at 8?" }),
      { labels: new Map(), now: NOW, smsPackage: "com.google.android.apps.messaging" },
    );
    expect(archiveDetailAppName(smsNoLabel, new Map(), "com.google.android.apps.messaging")).toBe(
      "Texts",
    );

    const appOnly = presentArchiveRow(
      item({ appLabel: "Amazon", preview: "Your order has shipped.", subject: "Amazon" }),
      { labels: new Map(), now: NOW },
    );
    expect(appOnly.title).toBe("Amazon");
    expect(archiveDetailSubtitle(appOnly, "Amazon")).toBe("11:05");
  });
});

describe("why Relay did this", () => {
  it("states the category, quiet and needs-you reasons from the record", () => {
    expect(archiveWhyLines(item(), NOW)).toEqual([
      { key: "category", label: "Category", text: "Deliveries" },
    ]);

    const quiet = archiveWhyLines(
      item({
        quiet: true,
        category: { id: "cat-travel", name: "Travel", slug: "travel" },
        derived: filed("deterministic"),
      }),
      NOW,
    );
    expect(quiet).toEqual([
      { key: "category", label: "Category", text: "Travel" },
      {
        key: "quiet",
        label: "Quiet",
        text: "A rule you turned on cleared this notification.",
      },
      {
        key: "method",
        label: "On this phone",
        text: "Relay matched the fields a rule names and nothing left this account.",
      },
    ]);

    const needs = archiveWhyLines(
      item({
        needsYou: true,
        reason: "has-date",
        scheduledAt: new Date(2026, 11, 29, 20, 0).toISOString(),
        reviewReasons: ["Relay read conflicting values for this."],
        category: null,
      }),
      NOW,
    );
    expect(needs).toEqual([
      { key: "category", label: "Category", text: "Not filed yet" },
      { key: "needs-you", label: "Needs you", text: "Due 8 PM" },
      { key: "unsure-0", label: "Unsure", text: "Relay read conflicting values for this." },
    ]);
  });

  it("describes each filing method and offers disclosures only for semantic filings", () => {
    const device = archiveWhyLines(item({ derived: filed("deterministic", "device") }), NOW);
    expect(device.at(-1)).toEqual({
      key: "method",
      label: "On this phone",
      text: "Relay matched the fields a rule names and nothing left this account.",
    });
    expect(archiveWhyDiscloses(item({ derived: filed("deterministic") }))).toBe(false);

    const server = archiveWhyLines(item({ derived: filed("deterministic", "server") }), NOW);
    expect(server.at(-1)).toEqual({
      key: "method",
      label: "No model was asked",
      text: "Relay matched the fields a rule names and nothing left this account.",
    });

    const manual = archiveWhyLines(item({ derived: filed("manual") }), NOW);
    expect(manual.at(-1)).toEqual({
      key: "method",
      label: "Set by you",
      text: "You filed this yourself. No rule and no model decided it.",
    });

    const semantic = archiveWhyLines(item({ derived: filed("semantic") }), NOW);
    expect(semantic.at(-1)).toEqual({
      key: "method",
      label: "Sent to a model",
      text: "No deterministic rule matched, so allowlisted fields were sent to your configured model. The raw body was not among them.",
    });
    expect(archiveWhyDiscloses(item({ derived: filed("semantic") }))).toBe(true);

    const unknown = archiveWhyLines(item({ derived: filed("future-method") }), NOW);
    expect(unknown.at(-1)).toEqual({
      key: "method",
      label: "Filing",
      text: "Relay recorded this filing method but cannot describe it in this build.",
    });
  });
});

describe("open app failures", () => {
  it("gives each failure a short plain-language message", () => {
    const reasons: OpenAppFailureReason[] = [
      "unsupported-source",
      "missing-app",
      "no-launch-screen",
      "launch-failed",
      "unsupported-platform",
    ];
    const messages = reasons.map(openAppFailureMessage);
    for (const message of messages) expect(message.length).toBeGreaterThan(8);
    expect(new Set(messages).size).toBe(reasons.length);
    expect(openAppFailureMessage("missing-app")).toContain("isn't installed");
    expect(openAppFailureMessage("launch-failed")).toContain("Try again");
  });
});
