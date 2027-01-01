import { compileFilterPlan, filterItem } from "@relay/domain";
import { describe, expect, it } from "vitest";

import type { DeviceSemanticResult } from "@/lib/device-semantic";
import { deviceDisclosures, recordDeviceDisclosure } from "@/lib/local-store/disclosures";
import { loadNodeSqlite, nodeSqliteLocalStore } from "@/lib/local-store/node-sqlite";

import type { RulePreviewMessage } from "../api/ruleMessages";
import { tryRuleOnMessages } from "./ruleTry";

const PLAN = compileFilterPlan('app in com.example.school and "school trips"').plan;
const CONFIG = {
  baseUrl: "https://openrouter.ai/api/v1",
  model: "jev-latest",
  protocol: "system-one" as const,
  responseFormat: "json-object" as const,
};

function message(
  id: string,
  body: string,
  applicationId = "com.example.school",
): RulePreviewMessage {
  const item = filterItem({
    body,
    sender: "School",
    source: { applicationId, kind: "notification" },
    subject: "Notice",
  });
  return {
    appLabel: "School",
    archiveId: id,
    capturedAt: 1,
    id,
    item,
    label: body,
    profileId: "profile",
    sourceKind: "notification",
    synthetic: false,
    title: "Notice",
    applicationId,
    body,
    sender: "School",
    subject: "Notice",
  };
}

describe("trying a rule on recent messages", () => {
  it("keeps matches and reports model failures without treating them as matches", async () => {
    const messages = [
      message("a", "A school trip is on Friday."),
      message("b", "Lunch menu changed."),
      message("c", "Sports day moved."),
    ];
    const result = await tryRuleOnMessages(PLAN, messages, CONFIG, (_clause, item) => {
      if ((item as { body?: string }).body?.includes("trip") === true) {
        return Promise.resolve({ decision: "match" });
      }
      if ((item as { body?: string }).body?.includes("Sports") === true) {
        return Promise.resolve({ decision: "undecided", refusal: "timed-out" });
      }
      return Promise.resolve({ decision: "no-match" });
    });
    expect([...result.matchedIds]).toStrictEqual(["a"]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("did not answer in time");
  });

  it("does not match a different app's message", async () => {
    const result = await tryRuleOnMessages(
      PLAN,
      [message("x", "School trip reminder", "com.example.chat")],
      CONFIG,
      () => Promise.reject(new Error("model should not be called for a deterministic no-match")),
    );
    expect(result.matchedIds.size).toBe(0);
    expect(result.failures).toStrictEqual([]);
  });

  it("records every model request, including failed ones, with its outcome", async () => {
    const sqlite = await loadNodeSqlite();
    expect(sqlite).toBeDefined();
    if (sqlite === undefined) return;
    const { close, store } = nodeSqliteLocalStore(sqlite);
    try {
      const messages = [
        message("a", "A school trip is on Friday."),
        message("b", "Sports day moved."),
        message("c", "Lunch menu changed."),
      ];
      const seen: string[] = [];
      const result = await tryRuleOnMessages(
        PLAN,
        messages,
        CONFIG,
        (_clause, item): Promise<DeviceSemanticResult> => {
          const body = (item as { body?: string }).body ?? "";
          const disclosure: NonNullable<DeviceSemanticResult["disclosure"]> = {
            disclosure: {
              disclosedFields: ["sender", "subject", "body"],
              fields: [],
              redactions: [],
            },
            host: "openrouter.ai",
            model: "jev-latest",
          };
          if (body.includes("trip")) {
            return Promise.resolve({ decision: "match", disclosure });
          }
          if (body.includes("Sports")) {
            return Promise.resolve({
              decision: "undecided",
              disclosure,
              refusal: "timed-out",
            });
          }
          return Promise.resolve({ decision: "no-match", disclosure });
        },
        {
          onEvaluated: async (evaluated, outcome) => {
            seen.push(evaluated.id);
            await recordDeviceDisclosure(store, "tenant-1", {
              filterRuleId: "rule-1",
              id: `disclosure-${evaluated.id}`,
              result: outcome,
              sourceItemId: evaluated.archiveId,
            });
          },
        },
      );

      expect([...result.matchedIds]).toStrictEqual(["a"]);
      expect(seen).toStrictEqual(["a", "b", "c"]);
      const rows = await deviceDisclosures(store, "tenant-1");
      expect(rows).toHaveLength(3);
      expect(rows.find((row) => row.id === "disclosure-a")).toMatchObject({
        decision: "match",
        disclosed: 1,
        failure_reason: null,
      });
      expect(rows.find((row) => row.id === "disclosure-b")).toMatchObject({
        decision: "undecided",
        disclosed: 1,
        failure_reason: "timed-out",
      });
      expect(rows.find((row) => row.id === "disclosure-c")).toMatchObject({
        decision: "no-match",
        disclosed: 1,
        failure_reason: null,
      });
    } finally {
      close();
    }
  });

  it("refuses a semantic rule without a model instead of dropping the message", async () => {
    const result = await tryRuleOnMessages(
      PLAN,
      [message("a", "A school trip is on Friday.")],
      undefined,
      () => Promise.resolve({ decision: "match" }),
    );
    expect(result.matchedIds.size).toBe(0);
    expect(result.failures[0]).toContain("No model is set up");
  });
});
