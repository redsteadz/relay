import { filterCompileRequestSchema, type FilterRuleVersion } from "@relay/contracts";
import { compileFilterPlan } from "@relay/domain";
import { describe, expect, it } from "vitest";

import { filterSaveRequest, previewFilterOutcomes } from "./filterPresentation";
import {
  editableRuleFromRevision,
  ruleConditionFromRevision,
  ruleDraftFromAppsAndSentence,
  ruleIntentFromAppsAndSentence,
  ruleNameFromSentence,
  rulePartsError,
} from "./ruleBuilder";

function revisionFor(
  intent: string,
  overrides: Partial<FilterRuleVersion> = {},
): FilterRuleVersion {
  return {
    createdAt: "2027-01-01T10:00:00Z",
    enabled: true,
    id: "5e106d7a-85aa-4a08-9a1f-cb13b42df1f8",
    intent,
    name: "Saved rule",
    plan: compileFilterPlan(intent).plan,
    seriesId: "06f96f7d-3e1a-4a66-b98e-58be9766b96e",
    userId: "638ce145-a77d-4c32-b798-cb398e881fc9",
    version: 3,
    ...overrides,
  };
}

describe("rule builder apps and sentence", () => {
  it("turns selected apps and a sentence into an intent the compiler reads as both", () => {
    const condition = {
      applicationIds: ["com.example.mail", "com.example.chat"],
      sentence: "messages from my boss about deadlines",
    };
    const intent = ruleIntentFromAppsAndSentence(condition);
    expect(intent).toBe(
      'app in com.example.mail, com.example.chat and "messages from my boss about deadlines"',
    );

    const { plan } = compileFilterPlan(intent);
    expect(plan.deterministic).toEqual({
      field: "source.applicationId",
      operator: "in",
      value: ["com.example.mail", "com.example.chat"],
    });
    expect(plan.semantic?.question).toBe(
      "Does this item satisfy: messages from my boss about deadlines",
    );
  });

  it("dedupes and trims apps, and the draft validates as a compile request", () => {
    const draft = ruleDraftFromAppsAndSentence({
      applicationIds: [" com.example.mail ", "com.example.mail", ""],
      sentence: "  delivery updates  ",
    });
    expect(draft.intent).toBe('app in com.example.mail and "delivery updates"');
    expect(draft.name).toBe("Delivery updates");
    expect(draft.enabled).toBe(true);
    expect(draft.categoryId).toBeUndefined();
    expect(
      filterCompileRequestSchema.parse(
        filterSaveRequest(draft, "1b4e28ba-2fa1-11d2-883f-0016d3cca427"),
      ),
    ).toMatchObject({
      categoryId: null,
      creationKey: "1b4e28ba-2fa1-11d2-883f-0016d3cca427",
      enabled: true,
      intent: 'app in com.example.mail and "delivery updates"',
      name: "Delivery updates",
    });
  });

  it("reports a message for every part that is missing or malformed", () => {
    expect(rulePartsError({ applicationIds: [], sentence: "anything" })).toBe(
      "Choose at least one app.",
    );
    expect(rulePartsError({ applicationIds: ["com.example.a"], sentence: "  " })).toBe(
      "Type what should match.",
    );
    expect(rulePartsError({ applicationIds: ["com.example.a b"], sentence: "anything" })).toBe(
      "Choose apps from the list.",
    );
    expect(rulePartsError({ applicationIds: ["com.example.a,b"], sentence: "anything" })).toBe(
      "Choose apps from the list.",
    );
    expect(
      rulePartsError({
        applicationIds: Array.from({ length: 33 }, (_, index) => `com.example.app${String(index)}`),
        sentence: "anything",
      }),
    ).toBe("Choose 32 apps or fewer.");
    expect(
      rulePartsError({
        applicationIds: ["com.example.a"],
        sentence: "x".repeat(4000),
      }),
    ).toBe("Keep the sentence shorter.");
    expect(
      rulePartsError({ applicationIds: ["com.example.a"], sentence: "anything" }),
    ).toBeUndefined();
    expect(() =>
      ruleIntentFromAppsAndSentence({ applicationIds: [], sentence: "anything" }),
    ).toThrow("Choose at least one app.");
  });

  it("fills in a readable name from the sentence and clips it at the rule name bound", () => {
    expect(ruleNameFromSentence("  messages from my boss about deadlines. ")).toBe(
      "Messages from my boss about deadlines",
    );
    expect(ruleNameFromSentence("already starts low and asks for a status check")).toBe(
      "Already starts low and asks for a status check",
    );
    const long = ruleNameFromSentence(
      "A very long sentence that has to be shortened before it can become the name of a rule in Relay because names are limited",
    );
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.lastIndexOf(" ")).toBeGreaterThan(0);
    expect(long.endsWith(" ")).toBe(false);
  });

  it("reads selected apps and the sentence back for editing", () => {
    const intent = ruleIntentFromAppsAndSentence({
      applicationIds: ["com.example.mail", "com.example.chat"],
      sentence: "messages about invoices and deadlines from my boss",
    });
    const revision = revisionFor(intent, { name: "Deadlines" });
    expect(ruleConditionFromRevision(revision)).toEqual({
      applicationIds: ["com.example.mail", "com.example.chat"],
      kind: "apps",
      sentence: "messages about invoices and deadlines from my boss",
    });

    const editable = editableRuleFromRevision(revision);
    expect(editable.condition.kind).toBe("apps");
    expect(editable.draft).toMatchObject({
      categoryId: undefined,
      enabled: true,
      intent,
      name: "Deadlines",
      series: { expectedVersion: 3, seriesId: revision.seriesId },
    });
  });

  it("keeps the whole sentence when the compiler question is truncated", () => {
    const sentence = `${"deadline ".repeat(260)}end`;
    expect(sentence.length).toBeGreaterThan(2000);
    const intent = ruleIntentFromAppsAndSentence({
      applicationIds: ["com.example.mail"],
      sentence,
    });
    const { plan } = compileFilterPlan(intent);
    expect(plan.semantic?.question.length).toBeLessThan(sentence.length);
    expect(ruleConditionFromRevision({ intent })).toEqual({
      applicationIds: ["com.example.mail"],
      kind: "apps",
      sentence,
    });
  });

  it("keeps the sentence when it contains words the compiler also knows", () => {
    const sentence =
      'messages that mention "send the invoice" and ask about a category called Travel';
    const intent = ruleIntentFromAppsAndSentence({
      applicationIds: ["com.example.mail"],
      sentence,
    });
    expect(ruleConditionFromRevision({ intent })).toEqual({
      applicationIds: ["com.example.mail"],
      kind: "apps",
      sentence,
    });
    const draft = ruleDraftFromAppsAndSentence({
      applicationIds: ["com.example.mail"],
      sentence,
    });
    const outcomes = previewFilterOutcomes(revisionFor(draft.intent).plan, [
      {
        id: "m1",
        item: {
          attributes: {},
          body: "send the invoice",
          source: { applicationId: "com.example.mail", kind: "notification" },
          subject: "Invoice",
        },
        label: "Invoice",
        synthetic: false,
      },
      {
        id: "m2",
        item: {
          attributes: {},
          body: "send the invoice",
          source: { applicationId: "com.example.other", kind: "notification" },
        },
        label: "Another app",
        synthetic: false,
      },
    ]);
    expect(outcomes.map((outcome) => outcome.decision)).toEqual(["undecided", "no-match"]);
  });

  it.each([
    "a job offer",
    "someone asks me to call them back",
    "a client wants me to send a file",
    "my boss and my manager ask me to call",
    "message is urgent",
    "subject contains invoice",
    "title is about rent",
    "use of my card abroad",
    "a parcel delivery post",
    "from sms",
    "a job offer or an interview",
    "category is Work",
    "dad's messages and mum's",
  ])("keeps %j as one model question through the builder and compiler", (sentence) => {
    const intent = ruleIntentFromAppsAndSentence({
      applicationIds: ["com.whatsapp"],
      sentence,
    });
    const { plan, unsupportedClauses } = compileFilterPlan(intent);

    expect(plan.deterministic).toEqual({
      field: "source.applicationId",
      operator: "in",
      value: ["com.whatsapp"],
    });
    expect(plan.semantic?.question).toBe(`Does this item satisfy: ${sentence}`);
    expect(unsupportedClauses).toEqual([{ text: sentence, reason: "semantic-required" }]);
    expect(ruleConditionFromRevision({ intent })).toEqual({
      applicationIds: ["com.whatsapp"],
      kind: "apps",
      sentence,
    });
    expect(
      previewFilterOutcomes(plan, [
        {
          id: "whatsapp-lunch",
          item: {
            attributes: {},
            body: "see you at 1",
            sender: "x",
            source: { applicationId: "com.whatsapp", kind: "notification" },
            subject: "lunch",
          },
          label: "Lunch",
          synthetic: false,
        },
      ]),
    ).toEqual([expect.objectContaining({ decision: "undecided" })]);
  });

  it("escapes inner quotes and backslashes in the sentence and reads them back unchanged", () => {
    const sentence = 'ask about "urgent" and C:\\tmp\\files';
    const intent = ruleIntentFromAppsAndSentence({
      applicationIds: ["com.example.mail"],
      sentence,
    });
    expect(intent).toBe(
      'app in com.example.mail and "ask about \\"urgent\\" and C:\\\\tmp\\\\files"',
    );
    const { plan } = compileFilterPlan(intent);
    expect(plan.deterministic).toEqual({
      field: "source.applicationId",
      operator: "in",
      value: ["com.example.mail"],
    });
    expect(plan.semantic?.question).toBe(`Does this item satisfy: ${sentence}`);
    expect(ruleConditionFromRevision({ intent })).toEqual({
      applicationIds: ["com.example.mail"],
      kind: "apps",
      sentence,
    });
  });

  it("opens an older app-and-sentence rule in the builder", () => {
    expect(
      ruleConditionFromRevision({ intent: "app is com.example.bank and asks about receipts" }),
    ).toEqual({
      applicationIds: ["com.example.bank"],
      kind: "apps",
      sentence: "asks about receipts",
    });
    expect(
      ruleConditionFromRevision({
        intent: 'application in "com.example.a", com.example.b and asks about receipts',
      }),
    ).toEqual({
      applicationIds: ["com.example.a", "com.example.b"],
      kind: "apps",
      sentence: "asks about receipts",
    });
  });

  it("keeps the same plan when a rule is renamed or paused", () => {
    const saved = ruleDraftFromAppsAndSentence({
      applicationIds: ["com.example.mail"],
      sentence: "message is urgent and someone asks me to call them back",
    });
    const revision = revisionFor(saved.intent);
    const opened = editableRuleFromRevision(revision);
    const original = compileFilterPlan(saved.intent).plan;
    expect(compileFilterPlan(opened.draft.intent).plan).toEqual(original);
    expect(original.deterministic).toEqual({
      field: "source.applicationId",
      operator: "in",
      value: ["com.example.mail"],
    });
    expect(original.semantic?.question).toBe(
      "Does this item satisfy: message is urgent and someone asks me to call them back",
    );

    const olderIntent = "app is com.example.bank and looks urgent";
    const olderPlan = compileFilterPlan(olderIntent).plan;
    const olderOpened = editableRuleFromRevision(revisionFor(olderIntent));
    expect(olderOpened.condition).toEqual({
      applicationIds: ["com.example.bank"],
      kind: "apps",
      sentence: "looks urgent",
    });
    expect(olderOpened.draft.intent).toBe(olderIntent);
    expect(compileFilterPlan(olderOpened.draft.intent).plan).toEqual(olderPlan);
  });

  it("opens an older rule that does not fit with its text unchanged", () => {
    const freeText = "Receipts from my bank over 50 USD";
    expect(ruleConditionFromRevision({ intent: freeText })).toEqual({
      intent: freeText,
      kind: "text",
    });
    const editable = editableRuleFromRevision(revisionFor(freeText));
    expect(editable.condition).toEqual({ intent: freeText, kind: "text" });
    expect(editable.draft).toEqual({
      categoryId: undefined,
      enabled: true,
      intent: freeText,
      name: "Saved rule",
      series: { expectedVersion: 3, seriesId: "06f96f7d-3e1a-4a66-b98e-58be9766b96e" },
    });

    for (const intent of [
      "from Gmail and subject contains receipt",
      "app is com.example.bank",
      "app in com.example.a, com.example.b",
      "  app in com.example.a, com.example.b and trailing space preserved? ",
      "app is com.example.bank and message is urgent",
      "app is com.example.bank and subject contains invoice",
      "app is com.example.bank and title is about rent",
      "app is com.example.bank and from sms",
      "app is com.example.bank and category is Work",
      "app is com.example.bank and someone asks me to call them back",
    ]) {
      expect(ruleConditionFromRevision({ intent })).toEqual({ intent, kind: "text" });
    }
  });
});
