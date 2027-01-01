import type { FilterRuleVersion, NotificationSilenceOutcome } from "@relay/contracts";
import { describe, expect, it } from "vitest";

import type { StoredDeviceDisclosure } from "@/lib/local-store";

import {
  activityCounts,
  activityFiltersFor,
  filterActivityEntries,
  groupBentoActivityByDay,
  mergeActivityEntries,
  modelActivityEntries,
  quietActivityEntries,
  ruleActivityEntries,
} from "./localActivityPresentation";

function disclosure(overrides: Partial<StoredDeviceDisclosure> = {}): StoredDeviceDisclosure {
  return {
    created_at: "2027-01-01T10:00:00.000Z",
    decision: "match",
    disclosed: 1,
    disclosed_fields: '["subject","sender"]',
    endpoint_host: "openrouter.ai",
    failure_reason: null,
    filter_rule_id: "rule-1",
    id: "d1",
    model: "jev-latest",
    provider: "openai",
    purpose: "filter-semantic-clause",
    redactions: "[]",
    source_item_id: "item-1",
    ...overrides,
  };
}

function rule(overrides: Partial<FilterRuleVersion> = {}): FilterRuleVersion {
  return {
    categoryId: undefined,
    createdAt: "2027-01-01T10:00:00.000Z",
    enabled: true,
    id: "rule-v1",
    intent: "Receipts",
    name: "Receipts",
    plan: {
      compilerVersion: 1,
      deterministic: { field: "source.kind", operator: "equals", value: "sms" },
      intent: "Receipts",
      schemaVersion: 1,
    },
    seriesId: "series-1",
    userId: "638ce145-a77d-4c32-b798-cb398e881fc9",
    version: 1,
    ...overrides,
  };
}

function quiet(
  decision: NotificationSilenceOutcome["decision"],
  overrides: Partial<NotificationSilenceOutcome> = {},
): NotificationSilenceOutcome {
  return {
    applicationId: "com.example.chat",
    decidedAt: "2027-01-01T11:00:00.000Z",
    decision,
    envelopeId: "e0000000-0000-4000-8000-000000000001",
    ...(decision === "no-match" ? {} : { filterRuleId: "rule-v1" }),
    ...overrides,
  };
}

describe("local activity entries", () => {
  it("names model calls and separates failures into errors", () => {
    const ruleNames = new Map([["rule-1", "Receipts"]]);
    const entries = modelActivityEntries(
      [
        disclosure(),
        disclosure({
          decision: "undecided",
          disclosed: 0,
          disclosed_fields: "[]",
          endpoint_host: null,
          failure_reason: "rejected",
          id: "d2",
          model: "jev-latest",
        }),
      ],
      ruleNames,
    );
    expect(entries[0]).toMatchObject({
      detail: "jev-latest · Sent to openrouter.ai",
      fields: ["subject", "sender"],
      kind: "model",
      title: "Receipts · model call",
    });
    expect(entries[0]?.tags?.[0]).toMatchObject({ label: "Matched" });
    expect(entries[1]).toMatchObject({
      kind: "error",
      note: "No request left this phone.",
      title: "Receipts: model error",
    });
    expect(entries[1]?.detail).toContain("refused the request");
  });

  it("labels an undecided success as not sure", () => {
    const [entry] = modelActivityEntries([
      disclosure({ decision: "undecided", failure_reason: null }),
    ]);
    expect(entry?.kind).toBe("model");
    expect(entry?.tags?.[0]).toMatchObject({ label: "Not sure", tone: "butter" });
  });

  it("tells created, edited, paused and enabled rule revisions apart", () => {
    const entries = ruleActivityEntries([
      rule({ createdAt: "2027-01-01T10:00:00.000Z", id: "v1", version: 1 }),
      rule({ createdAt: "2027-01-01T11:00:00.000Z", id: "v2", version: 2 }),
      rule({
        createdAt: "2027-01-01T12:00:00.000Z",
        enabled: false,
        id: "v3",
        version: 3,
      }),
      rule({ createdAt: "2027-01-01T13:00:00.000Z", id: "v4", version: 4 }),
    ]);
    expect(entries.map((entry) => entry.title)).toStrictEqual([
      "Rule created",
      "Rule edited",
      "Rule paused",
      "Rule enabled",
    ]);
    expect(entries[3]?.detail).toBe("Receipts · v4");
  });

  it("shows quiet verdicts with their readable label and subject", () => {
    const entries = quietActivityEntries([
      quiet("snoozed", { subject: "Message from Hamees" }),
      quiet("would-dismiss"),
    ]);
    expect(entries[0]).toMatchObject({
      detail: "Message from Hamees",
      kind: "quiet",
      title: "Put away for two hours",
      tone: "mint",
    });
    expect(entries[1]).toMatchObject({
      detail: "A notification",
      title: "Would have been cleared for good",
    });
  });

  it("merges newest first, filters, counts and groups by day", () => {
    const entries = mergeActivityEntries(
      modelActivityEntries([disclosure({ created_at: "2027-01-01T12:00:00.000Z" })]),
      ruleActivityEntries([rule({ createdAt: "2026-12-31T12:00:00.000Z" })]),
      quietActivityEntries([quiet("dismissed", { decidedAt: "2027-01-01T13:00:00.000Z" })]),
    );
    expect(entries.map((entry) => entry.kind)).toStrictEqual(["quiet", "model", "rule"]);
    expect(filterActivityEntries(entries, "model")).toHaveLength(1);
    expect(activityCounts(entries).get("quiet")).toBe(1);
    expect(activityCounts(entries).get("all")).toBe(3);
    const days = groupBentoActivityByDay(entries, new Date("2027-01-01T15:00:00.000Z"));
    expect(days.map((day) => day.day)).toStrictEqual(["Today", "Yesterday"]);
    expect(activityFiltersFor(entries).map((filter) => filter.key)).toStrictEqual([
      "all",
      "action",
      "rule",
      "model",
      "quiet",
      "error",
    ]);
  });

  it("adds hosted filters only when those entries exist", () => {
    const hosted = [
      {
        detail: "x",
        icon: "timer-sand",
        id: "retention-1",
        kind: "retention" as const,
        occurredAt: "2027-01-01T10:00:00.000Z",
        title: "Raw copies deleted",
        tone: "neutral" as const,
      },
    ];
    expect(activityFiltersFor(hosted).map((filter) => filter.key)).toContain("retention");
  });
});
