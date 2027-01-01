import { describe, expect, it } from "vitest";

import {
  filterFieldSchema,
  filterPlanSchema,
  type FilterField,
  type FilterPlan,
} from "@relay/contracts";

import {
  classificationRationale,
  classifyCapture,
  filterItem,
  referencedFilterFields,
  type ClassifiableRule,
} from "../src/classification.js";
import { evaluateFilterPlan } from "../src/filter-evaluator.js";
import { readFilterField } from "../src/field-access.js";

const ALL_FIELDS: ReadonlySet<FilterField> = new Set([
  "source.kind",
  "source.applicationId",
  "sender",
  "subject",
  "body",
  "category",
  "attributes.currency",
  "attributes.merchant",
  "attributes.amount",
]);

/** What a device can read: everything except the body, which stays encrypted to a server key. */
const WITHOUT_BODY: ReadonlySet<FilterField> = new Set(
  [...ALL_FIELDS].filter((field) => field !== "body"),
);

function plan(overrides: Partial<FilterPlan> = {}): FilterPlan {
  return filterPlanSchema.parse({
    schemaVersion: 1,
    compilerVersion: 1,
    intent: "from the bank",
    deterministic: { field: "sender", operator: "contains", value: "bank" },
    ...overrides,
  });
}

function rule(overrides: Partial<ClassifiableRule> = {}): ClassifiableRule {
  return {
    categoryId: "11111111-1111-4111-8111-111111111111",
    id: "22222222-2222-4222-8222-222222222222",
    plan: plan(),
    ...overrides,
  };
}

const bankItem = { sender: "statements@examplebank.test", subject: "Your statement" };

describe("referencedFilterFields", () => {
  it("collects fields from every branch of an expression", () => {
    const fields = referencedFilterFields(
      plan({
        deterministic: {
          all: [
            { field: "sender", operator: "contains", value: "bank" },
            { any: [{ field: "subject", operator: "contains", value: "receipt" }] },
            { not: { field: "body", operator: "contains", value: "promotion" } },
          ],
        },
      }),
    );

    expect([...fields].sort()).toEqual(["body", "sender", "subject"]);
  });

  it("counts the fields a semantic clause would read", () => {
    const fields = referencedFilterFields(
      plan({
        deterministic: undefined,
        semantic: {
          question: "Is this a receipt?",
          minimumConfidence: 0.8,
          allowedFields: ["sender", "subject"],
        },
      }),
    );

    expect([...fields].sort()).toEqual(["sender", "subject"]);
  });

  it("reports nothing for a plan that can never match", () => {
    expect(referencedFilterFields(plan({ deterministic: { never: true } })).size).toBe(0);
  });
});

describe("classifyCapture", () => {
  it("files a capture under the first rule that matches", () => {
    const result = classifyCapture([rule()], bankItem, ALL_FIELDS);

    expect(result).toMatchObject({
      categoryId: "11111111-1111-4111-8111-111111111111",
      filterRuleId: "22222222-2222-4222-8222-222222222222",
      kind: "filed",
    });
  });

  it("leaves a capture unfiled when no rule claims it", () => {
    expect(classifyCapture([rule()], { sender: "friend@example.test" }, ALL_FIELDS)).toEqual({
      kind: "unfiled",
    });
  });

  it("returns unfiled rather than throwing when there are no rules", () => {
    expect(classifyCapture([], bankItem, ALL_FIELDS)).toEqual({ kind: "unfiled" });
  });

  it("takes the earlier rule when two would both match", () => {
    const first = rule({ categoryId: "aaaaaaaa-1111-4111-8111-111111111111", id: "rule-first" });
    const second = rule({ categoryId: "bbbbbbbb-1111-4111-8111-111111111111", id: "rule-second" });

    expect(classifyCapture([first, second], bankItem, ALL_FIELDS)).toMatchObject({
      categoryId: "aaaaaaaa-1111-4111-8111-111111111111",
      filterRuleId: "rule-first",
    });
  });

  it("files a rule that names no category, recording that it still matched", () => {
    const result = classifyCapture([rule({ categoryId: undefined })], bankItem, ALL_FIELDS);

    expect(result).toMatchObject({ categoryId: undefined, kind: "filed" });
  });

  it("reports a semantic clause as awaiting a model rather than deciding it", () => {
    const semantic = rule({
      plan: plan({
        deterministic: undefined,
        semantic: {
          question: "Is this a receipt?",
          minimumConfidence: 0.8,
          allowedFields: ["sender"],
        },
      }),
    });

    expect(classifyCapture([semantic], bankItem, ALL_FIELDS)).toMatchObject({
      kind: "awaiting-model",
    });
  });

  /**
   * A runtime that can resolve a clause comes back with the answer.
   *
   * The device can now call its own endpoint (ADR-0019), so `awaiting-model` stops being terminal
   * for it. An unresolved or unsure clause no longer blocks later rules: it is skipped and stays
   * pending so a model answer can still take over when one arrives.
   */
  describe("with semantic answers supplied", () => {
    const semanticRule = rule({
      categoryId: "cccccccc-3333-4333-8333-333333333333",
      id: "rule-semantic",
      plan: plan({
        deterministic: undefined,
        semantic: {
          question: "Is this a receipt?",
          minimumConfidence: 0.8,
          allowedFields: ["sender"],
        },
      }),
    });

    it("files the rule when the answer is a match", () => {
      const answers = new Map([["rule-semantic", "match" as const]]);
      expect(classifyCapture([semanticRule], bankItem, ALL_FIELDS, answers)).toMatchObject({
        categoryId: "cccccccc-3333-4333-8333-333333333333",
        filterRuleId: "rule-semantic",
        kind: "filed",
      });
    });

    // A resolved no-match is a decision, so the walk continues rather than stopping.
    it("tries the next rule when the answer is a no-match", () => {
      const fallback = rule({
        categoryId: "aaaaaaaa-1111-4111-8111-111111111111",
        id: "rule-next",
      });
      const answers = new Map([["rule-semantic", "no-match" as const]]);
      expect(
        classifyCapture([semanticRule, fallback], bankItem, ALL_FIELDS, answers),
      ).toMatchObject({ filterRuleId: "rule-next", kind: "filed" });
    });

    // An `undecided` answer is not a decision. The walk skips to the next rule, and the skipped
    // rule stays pending so a later model match can take over the plain filing.
    it("skips an undecided answer to a later rule and keeps it pending", () => {
      const fallback = rule({ id: "rule-next" });
      const answers = new Map([["rule-semantic", "undecided" as const]]);
      expect(
        classifyCapture([semanticRule, fallback], bankItem, ALL_FIELDS, answers),
      ).toMatchObject({
        filterRuleId: "rule-next",
        kind: "filed",
        pendingFilterRuleIds: ["rule-semantic"],
      });
    });

    // Without an answer at all the same rule is skipped for deterministic filing, and the capture
    // waits on the model rather than reporting unfiled.
    it("skips an unresolved clause to a later rule and keeps it pending", () => {
      const fallback = rule({ id: "rule-next" });
      expect(classifyCapture([semanticRule, fallback], bankItem, ALL_FIELDS)).toMatchObject({
        filterRuleId: "rule-next",
        kind: "filed",
        pendingFilterRuleIds: ["rule-semantic"],
      });
      expect(classifyCapture([semanticRule], bankItem, ALL_FIELDS)).toEqual({
        filterRuleIds: ["rule-semantic"],
        kind: "awaiting-model",
      });
    });

    // An answer for a different rule is not an answer for this one.
    it("ignores an answer keyed to another rule", () => {
      const answers = new Map([["rule-other", "match" as const]]);
      expect(classifyCapture([semanticRule], bankItem, ALL_FIELDS, answers)).toMatchObject({
        kind: "awaiting-model",
      });
    });

    // A field the runtime cannot read is still checked first, so an answer cannot paper over a
    // clause that reads something unavailable.
    it("does not let an answer bypass an unreadable field", () => {
      const bodySemantic = rule({
        id: "rule-body",
        plan: plan({
          deterministic: undefined,
          semantic: {
            question: "Is this a receipt?",
            minimumConfidence: 0.8,
            allowedFields: ["body"],
          },
        }),
      });
      const answers = new Map([["rule-body", "match" as const]]);
      expect(classifyCapture([bodySemantic], bankItem, WITHOUT_BODY, answers)).toMatchObject({
        fields: ["body"],
        kind: "field-unavailable",
      });
    });

    it("tracks every skipped model rule in order so a later one can still be asked", () => {
      const second = rule({
        id: "rule-semantic-two",
        plan: plan({
          deterministic: undefined,
          semantic: {
            question: "Is this a friend?",
            minimumConfidence: 0.8,
            allowedFields: ["sender"],
          },
        }),
      });
      expect(classifyCapture([semanticRule, second], bankItem, ALL_FIELDS)).toEqual({
        filterRuleIds: ["rule-semantic", "rule-semantic-two"],
        kind: "awaiting-model",
      });
      const answers = new Map([["rule-semantic", "match" as const]]);
      expect(classifyCapture([semanticRule, second], bankItem, ALL_FIELDS, answers)).toMatchObject({
        filterRuleId: "rule-semantic",
        kind: "filed",
      });
    });

    it("does not keep an unsure answer pending while a later model rule waits", () => {
      const second = rule({
        id: "rule-semantic-two",
        plan: plan({
          deterministic: undefined,
          semantic: {
            question: "Is this a friend?",
            minimumConfidence: 0.8,
            allowedFields: ["sender"],
          },
        }),
      });
      const answers = new Map([["rule-semantic", "not-sure" as const]]);
      expect(classifyCapture([semanticRule, second], bankItem, ALL_FIELDS, answers)).toEqual({
        filterRuleIds: ["rule-semantic-two"],
        kind: "awaiting-model",
      });
      expect(classifyCapture([semanticRule], bankItem, ALL_FIELDS, answers)).toEqual({
        filterRuleIds: ["rule-semantic"],
        kind: "not-sure",
      });
    });
  });

  it("names the field it could not read instead of reading absence as a no-match", () => {
    const bodyRule = rule({
      plan: plan({ deterministic: { field: "body", operator: "contains", value: "invoice" } }),
    });

    expect(classifyCapture([bodyRule], bankItem, WITHOUT_BODY)).toMatchObject({
      fields: ["body"],
      kind: "field-unavailable",
    });
  });

  // A negated predicate is the case that makes silent mis-filing plausible: an unreadable body reads
  // as absent, absence is false, and `not(false)` is a match the capture never earned.
  it("does not let a negated body predicate match a capture whose body it cannot read", () => {
    const negated = rule({
      plan: plan({
        deterministic: { not: { field: "body", operator: "contains", value: "unsubscribe" } },
      }),
    });

    expect(classifyCapture([negated], bankItem, WITHOUT_BODY)).toMatchObject({
      kind: "field-unavailable",
    });
  });

  it("stops at an undecidable rule rather than filing under a later one", () => {
    const undecidable = rule({
      id: "rule-body",
      plan: plan({ deterministic: { field: "body", operator: "contains", value: "invoice" } }),
    });
    const wouldMatch = rule({ id: "rule-sender" });

    expect(classifyCapture([undecidable, wouldMatch], bankItem, WITHOUT_BODY)).toMatchObject({
      filterRuleId: "rule-body",
      kind: "field-unavailable",
    });
  });

  it("still files under an earlier match even when a later rule is undecidable", () => {
    const wouldMatch = rule({ id: "rule-sender" });
    const undecidable = rule({
      id: "rule-body",
      plan: plan({ deterministic: { field: "body", operator: "contains", value: "invoice" } }),
    });

    expect(classifyCapture([wouldMatch, undecidable], bankItem, WITHOUT_BODY)).toMatchObject({
      filterRuleId: "rule-sender",
      kind: "filed",
    });
  });

  it("evaluates a body rule when the body is available", () => {
    const bodyRule = rule({
      plan: plan({ deterministic: { field: "body", operator: "contains", value: "invoice" } }),
    });

    expect(
      classifyCapture([bodyRule], { ...bankItem, body: "Your invoice is ready" }, ALL_FIELDS),
    ).toMatchObject({ kind: "filed" });
  });

  it("produces the same answer for the same input", () => {
    const rules = [rule({ id: "a" }), rule({ id: "b" })];

    expect(classifyCapture(rules, bankItem, ALL_FIELDS)).toEqual(
      classifyCapture(rules, bankItem, ALL_FIELDS),
    );
  });
});

describe("classificationRationale", () => {
  it("names fields and operators, never values", () => {
    const rationale = classificationRationale([
      { field: "sender", operator: "contains", path: "deterministic" },
    ]);

    expect(rationale).toBe("Matched sender contains");
    expect(rationale).not.toContain("bank");
  });

  it("returns nothing when no predicate decided it", () => {
    expect(classificationRationale([])).toBeUndefined();
  });

  it("bounds a rationale built from many predicates", () => {
    const many = Array.from({ length: 64 }, () => ({
      field: "sender" as const,
      operator: "contains" as const,
      path: "deterministic",
    }));

    expect((classificationRationale(many) ?? "").length).toBeLessThanOrEqual(500);
  });
});

describe("filterItem", () => {
  const populated = filterItem({
    attributes: { amount: "10.00", currency: "USD", merchant: "North Station" },
    body: "Your invoice is ready",
    category: "transaction",
    sender: "statements@examplebank.test",
    source: { applicationId: "com.example.shop", kind: "notification" },
    subject: "Card statement",
  });

  /**
   * The guard against the two runtimes drifting apart again.
   *
   * A record whose keys merely look right is worthless: the pipeline built `{"source.kind": "sms"}`,
   * which reads correctly to a person and resolves to nothing through `readFilterField`. So every
   * field the contract allows is read back through the reader the evaluator actually uses.
   */
  it("exposes every filter field through the reader the evaluator uses", () => {
    const expected: Record<FilterField, unknown> = {
      "attributes.amount": "10.00",
      "attributes.currency": "USD",
      "attributes.merchant": "North Station",
      body: "Your invoice is ready",
      category: "transaction",
      sender: "statements@examplebank.test",
      "source.applicationId": "com.example.shop",
      "source.kind": "notification",
      subject: "Card statement",
    };

    for (const field of filterFieldSchema.options) {
      expect(readFilterField(populated, field)).toBe(expected[field]);
    }
  });

  it("nests source rather than naming a key with a dot in it", () => {
    expect(populated.source).toEqual({
      applicationId: "com.example.shop",
      kind: "notification",
    });
    expect(populated).not.toHaveProperty(["source.kind"]);
  });

  it("nests attributes rather than prefixing their keys", () => {
    expect(populated.attributes).toEqual({
      amount: "10.00",
      currency: "USD",
      merchant: "North Station",
    });
    expect(populated).not.toHaveProperty(["attributes.amount"]);
  });

  it("omits a field the capture did not carry", () => {
    const sparse = filterItem({ source: { kind: "sms" } });

    expect(sparse).toEqual({ attributes: {}, source: { kind: "sms" } });
    for (const field of ["sender", "subject", "body", "category"] as const) {
      expect(readFilterField(sparse, field)).toBeUndefined();
    }
  });

  // The behaviour the shape exists for: a plan written against these names has to actually match.
  it("lets a plan match on the fields a rule is written against", () => {
    for (const [field, value] of [
      ["source.kind", "notification"],
      ["source.applicationId", "com.example.shop"],
      ["attributes.merchant", "North Station"],
      ["sender", "statements@examplebank.test"],
    ] as const) {
      const plan = filterPlanSchema.parse({
        schemaVersion: 1,
        compilerVersion: 1,
        intent: `matches ${field}`,
        deterministic: { field, operator: "equals", value },
      });

      expect(evaluateFilterPlan(plan, populated).decision).toBe("match");
    }
  });
});
