import { compileFilterPlan, filterItem } from "@relay/domain";
import { describe, expect, it } from "vitest";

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
