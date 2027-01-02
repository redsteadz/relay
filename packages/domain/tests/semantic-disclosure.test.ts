import { describe, expect, it } from "vitest";

import {
  filterFieldSchema,
  filterPlanSchema,
  MAX_SEMANTIC_DISCLOSURE_CHARACTERS,
  MAX_SEMANTIC_FIELD_CHARACTERS,
  semanticEvaluationSchema,
  type FilterField,
  type FilterPlan,
} from "@relay/contracts";

import { minimizeSemanticDisclosure, resolveSemanticDecision } from "../src/semantic-disclosure.js";
import { semanticEvaluationRequestBody } from "../src/semantic-request.js";
import { systemOneRequestBody } from "../src/system-one-request.js";
import injectionFixture from "./fixtures/semantic-injection.json" with { type: "json" };

type Clause = NonNullable<FilterPlan["semantic"]>;

/** Control and format characters, minus the newline and tab that are ordinary message layout. */
const HIDDEN_CHARACTERS = /(?![\n\t])[\p{Cc}\p{Cf}]/u;

function clause(overrides: Partial<Clause> = {}): Clause {
  const plan = filterPlanSchema.parse({
    schemaVersion: 1,
    compilerVersion: 1,
    intent: "synthetic intent",
    semantic: {
      question: "Is this urgent?",
      minimumConfidence: 0.8,
      allowedFields: ["subject"],
      ...overrides,
    },
  });
  if (plan.semantic === undefined) throw new Error("fixture plan lost its semantic clause");
  return plan.semantic;
}

const item = {
  attributes: { amount: "10.50", currency: "USD", merchant: "Synthetic Store" },
  category: "work-notes",
  sender: "billing@example.test",
  source: { applicationId: "com.example.app", kind: "email" },
  subject: "Your Invoice is ready",
};

function valueOf(fields: { field: FilterField; value: string }[], field: FilterField): string {
  const found = fields.find((entry) => entry.field === field);
  if (found === undefined) throw new Error(`expected ${field} to be disclosed`);
  return found.value;
}

describe("field minimization", () => {
  it("discloses only the clause's allowlisted fields", () => {
    const disclosure = minimizeSemanticDisclosure(
      clause({ allowedFields: ["subject", "attributes.merchant"] }),
      item,
    );
    expect(disclosure.disclosedFields).toEqual(["subject", "attributes.merchant"]);
    expect(disclosure.fields.map((entry) => entry.field)).toEqual([
      "subject",
      "attributes.merchant",
    ]);
  });

  it("orders disclosed fields canonically rather than by the clause's own order", () => {
    const forward = minimizeSemanticDisclosure(
      clause({ allowedFields: ["sender", "subject", "body"] }),
      { ...item, body: "synthetic body" },
    );
    const reversed = minimizeSemanticDisclosure(
      clause({ allowedFields: ["body", "subject", "sender"] }),
      { ...item, body: "synthetic body" },
    );
    expect(forward).toEqual(reversed);
    expect(forward.disclosedFields).toEqual(["sender", "subject", "body"]);
  });

  it("omits fields that are absent, empty, or not strings", () => {
    const disclosure = minimizeSemanticDisclosure(
      clause({ allowedFields: ["subject", "body", "attributes.amount"] }),
      { subject: "kept", body: "   ", attributes: { amount: 10.5 } },
    );
    expect(disclosure.disclosedFields).toEqual(["subject"]);
  });

  it("includes sender, subject and body when the model base fields are requested", () => {
    const disclosure = minimizeSemanticDisclosure(
      clause({ allowedFields: ["attributes.merchant"] }),
      { ...item, attributes: { merchant: "Synthetic Store" }, body: "synthetic body" },
      { includeModelBaseFields: true },
    );
    expect(disclosure.disclosedFields).toEqual([
      "sender",
      "subject",
      "body",
      "attributes.merchant",
    ]);
  });

  it("never reads a field the clause did not allow", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["subject"] }), item);
    const serialized = JSON.stringify(disclosure);
    expect(serialized).not.toContain("billing@example.test");
    expect(serialized).not.toContain("Synthetic Store");
  });

  it("bounds one field and the whole disclosure", () => {
    const long = "a".repeat(MAX_SEMANTIC_FIELD_CHARACTERS * 3);
    const disclosure = minimizeSemanticDisclosure(
      clause({ allowedFields: filterFieldSchema.options }),
      {
        source: { kind: long, applicationId: long },
        sender: long,
        subject: long,
        body: long,
        category: long,
        attributes: { currency: long, merchant: long, amount: long },
      },
    );
    for (const entry of disclosure.fields) {
      expect(entry.value.length).toBeLessThanOrEqual(MAX_SEMANTIC_FIELD_CHARACTERS);
    }
    const total = disclosure.fields.reduce((sum, entry) => sum + entry.value.length, 0);
    expect(total).toBeLessThanOrEqual(MAX_SEMANTIC_DISCLOSURE_CHARACTERS);
    expect(disclosure.fields.some((entry) => entry.truncated)).toBe(true);
  });
});

describe("redaction", () => {
  it.each([
    ["email-address", "write to billing.dept@example.test today"],
    ["url", "open https://example.test/session/98765432 now"],
    ["api-key", "the key sk-exampleexamplekey00 is active"],
    ["payment-card", "card 4111111111111111 was charged"],
    ["phone-number", "call +1 (555) 0100 4242 back"],
    ["long-digit-sequence", "reference 98765432101 attached"],
  ])("removes a %s from a disclosed field", (kind, body) => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), { body });
    expect(disclosure.redactions).toEqual([{ field: "body", kind, count: 1 }]);
    expect(valueOf(disclosure.fields, "body")).toContain(`[redacted:${kind}]`);
  });

  it("keeps short digit runs that carry meaning", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: "due on the 15th, 3 items, room 402",
    });
    expect(disclosure.redactions).toEqual([]);
    expect(valueOf(disclosure.fields, "body")).toBe("due on the 15th, 3 items, room 402");
  });

  it("counts repeated redactions of the same class once per field", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: "reach one@example.test or two@example.test",
    });
    expect(disclosure.redactions).toEqual([{ field: "body", kind: "email-address", count: 2 }]);
  });

  it("discloses an exact-decimal amount without redacting its digits", () => {
    const disclosure = minimizeSemanticDisclosure(
      clause({ allowedFields: ["attributes.amount"] }),
      { attributes: { amount: "123456.78" } },
    );
    expect(valueOf(disclosure.fields, "attributes.amount")).toBe("123456.78");
    expect(disclosure.redactions).toEqual([]);
  });

  it("redacts an amount that is not an exact decimal instead of trusting it", () => {
    const disclosure = minimizeSemanticDisclosure(
      clause({ allowedFields: ["attributes.amount"] }),
      { attributes: { amount: "acct 4000123412341234" } },
    );
    expect(valueOf(disclosure.fields, "attributes.amount")).toBe("[redacted:long-digit-sequence]");
  });

  it("strips control and format characters that hide text from a human reviewer", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["subject"] }), {
      subject: "Recei‮pt​ for order",
    });
    const value = valueOf(disclosure.fields, "subject");
    expect(value).not.toMatch(HIDDEN_CHARACTERS);
    expect(value).toBe("Receipt for order");
  });

  it("redacts before truncating, so a secret cannot survive by straddling the boundary", () => {
    const filler = "b".repeat(MAX_SEMANTIC_FIELD_CHARACTERS - 8);
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: `${filler}4111111111111111 tail`,
    });
    const value = valueOf(disclosure.fields, "body");
    expect(disclosure.redactions).toEqual([{ field: "body", kind: "payment-card", count: 1 }]);
    expect(value).not.toContain("4111");
    expect(value).not.toMatch(/\[redacted:[a-z-]*$/u);
  });

  it("records a class and a count and never a removed value", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: "card 4111111111111111 and mail to billing@example.test",
    });
    for (const redaction of disclosure.redactions) {
      expect(Object.keys(redaction).sort()).toEqual(["count", "field", "kind"]);
    }
    expect(JSON.stringify(disclosure.redactions)).not.toContain("4111");
    expect(JSON.stringify(disclosure.redactions)).not.toContain("example.test");
  });
});

describe("verification code redaction", () => {
  it.each([
    ["Your code is 4821", "Your code is [redacted:verification-code]"],
    ["OTP: G-4821", "OTP: [redacted:verification-code]"],
    ["verification code AB12CD", "verification code [redacted:verification-code]"],
    ["PIN 4821", "PIN [redacted:verification-code]"],
    ["Your code is 4821.", "Your code is [redacted:verification-code]."],
    ["Your code is #4821", "Your code is #[redacted:verification-code]"],
    ["Your code is 2027", "Your code is [redacted:verification-code]"],
    ["Your code is 4 8 2 1", "Your code is [redacted:verification-code]"],
    ["Your code is 48-21", "Your code is [redacted:verification-code]"],
    ["code ABCD-12EF-3456", "code [redacted:verification-code]"],
    ["code g-4821", "code [redacted:verification-code]"],
    ["Your code is XKCDQP", "Your code is [redacted:verification-code]"],
    ["passcode: ZZZZ", "passcode: [redacted:verification-code]"],
    [
      "MPIN 4821 and TPIN: AB12CD",
      "MPIN [redacted:verification-code] and TPIN: [redacted:verification-code]",
    ],
    ["آپ کا کوڈ 4821 ہے", "آپ کا کوڈ [redacted:verification-code] ہے"],
    ["رمز 4821", "رمز [redacted:verification-code]"],
    ["OTP 4821 Rs 500", "OTP [redacted:verification-code] Rs 500"],
    [
      "OTP 4821 PKR 4500 at Daraz",
      "OTP [redacted:verification-code] PKR [redacted:verification-code] at Daraz",
    ],
    ["Code 4821 $50 off", "Code [redacted:verification-code] $50 off"],
    [
      "Your code is 4821\nRs 500 charged",
      "Your code is [redacted:verification-code]\nRs 500 charged",
    ],
    ["Use code 4821 try again", "Use code [redacted:verification-code] try again"],
    ["Enter code 4821 all day", "Enter code [redacted:verification-code] all day"],
    ["Your code 4821 top right", "Your code [redacted:verification-code] top right"],
    ["ALL 4821 is your code", "ALL [redacted:verification-code] is your code"],
    ["OTP4821", "[redacted:verification-code]"],
    ["PIN4821 is yours", "[redacted:verification-code] is yours"],
    ["code4821", "[redacted:verification-code]"],
    ["Your code is 48\u201321", "Your code is [redacted:verification-code]"],
    ["OTP ABCD\u201312EF\u20133456", "OTP [redacted:verification-code]"],
    ["Your code is XKCD-QPRS", "Your code is [redacted:verification-code]"],
    ["Your code is XKCD\u2011QPRS", "Your code is [redacted:verification-code]"],
    ["one\u2011time 4821", "one\u2011time [redacted:verification-code]"],
    ["OTP 10min", "OTP [redacted:verification-code]"],
    ["OTP 4821 Rs 12500.00", "OTP [redacted:verification-code] Rs [redacted:phone-number]"],
    ["OTP 4821 Rs 150000", "OTP [redacted:verification-code] Rs [redacted:long-digit-sequence]"],
    ["OTP 4821 $150000", "OTP [redacted:verification-code] $[redacted:long-digit-sequence]"],
    [
      "12500.00 PKR 4821 is your OTP",
      "[redacted:phone-number] PKR [redacted:verification-code] is your OTP",
    ],
    ["OTP 4821 Rs: 500", "OTP [redacted:verification-code] Rs: 500"],
    ["OTP 4821 PKR-500", "OTP [redacted:verification-code] [redacted:verification-code]"],
    ["OTP 4821 Rs (500)", "OTP [redacted:verification-code] Rs (500)"],
    ["OTP 4821 Rs *500*", "OTP [redacted:verification-code] Rs *500*"],
    ["OTP 4821 PKR account", "OTP [redacted:verification-code] PKR account"],
    ["Your OTP is 4821 for PKR 4500", "Your OTP is [redacted:verification-code] for PKR 4500"],
    ["4821, PKR 4500 code", "[redacted:verification-code], PKR 4500 code"],
    [
      "4500 PKR. 4821 is your code",
      "[redacted:verification-code] PKR. [redacted:verification-code] is your code",
    ],
  ])("removes a code from %s", (body, expected) => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), { body });
    expect(valueOf(disclosure.fields, "body")).toBe(expected);
    expect(disclosure.redactions.some((entry) => entry.kind === "verification-code")).toBe(true);
  });

  it("keeps a similarly shaped amount next to a redacted code", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: "Your OTP is 4821 for PKR 4500",
    });
    expect(valueOf(disclosure.fields, "body")).toBe(
      "Your OTP is [redacted:verification-code] for PKR 4500",
    );
    expect(disclosure.redactions).toEqual([{ field: "body", kind: "verification-code", count: 1 }]);
  });

  it("redacts each code and counts them once per field", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: "Your code is 4821 and 4822",
    });
    expect(valueOf(disclosure.fields, "body")).toBe(
      "Your code is [redacted:verification-code] and [redacted:verification-code]",
    );
    expect(disclosure.redactions).toEqual([{ field: "body", kind: "verification-code", count: 2 }]);
  });

  it.each([
    ["prices", "12.99, $4.50, 4.50 EUR"],
    ["times", "14:30 and 9:45"],
    ["years and dates", "in 2027 on 12/05/2026"],
    ["order numbers", "order #4821 and ORD-4821"],
    ["quantities", "4500 items, room 4821"],
    ["flight and reference numbers", "flight 4821, reference 4822"],
    ["no code wording", "order 4500, room 4821"],
    ["wording inside another word", "barcode 4821 and pinpoint 4822"],
    ["barcode", "barcode 4821"],
    ["lowercase letters only", "Your code is xkcdqp"],
    ["too many letters only", "Your code is ABCDEFGHIJK"],
    ["a bare code with no wording anywhere", "4821"],
    ["code before the wording", "XKCDQP is your code"],
    ["quoted letters-only code", 'Your code is "XKCDQP"'],
    ["comma decimal limit", "Your code is 4821,5 min"],
    ["code with a currency label before", "code PKR 4500"],
    ["code with for and a currency label", "code for PKR 4500"],
    ["code with a glued currency amount", "code PKR4500"],
  ])("keeps %s", (_name, body) => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), { body });
    expect(valueOf(disclosure.fields, "body")).toBe(body);
    expect(disclosure.redactions).toEqual([]);
  });

  it("keeps currency amounts, decimals and thousands even with wording present", () => {
    const body =
      "Your code is 4821, PKR 4500, 4500 USD, Rs 4500, $4500, 4500€, 4500.0, 4500,000 and 4,500";
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), { body });
    expect(valueOf(disclosure.fields, "body")).toBe(
      "Your code is [redacted:verification-code], PKR 4500, 4500 USD, Rs 4500, $4500, [redacted:verification-code]€, 4500.0, 4500,000 and 4,500",
    );
    expect(disclosure.redactions).toEqual([{ field: "body", kind: "verification-code", count: 2 }]);
  });

  it.each([
    "Your code is PKR4500",
    "Your code is Rs4500",
    "Your code is PKR4,500",
    "Your code is 4500PKR",
    "Your code is pkr4500",
    "Your code is pkr 4500",
  ])("keeps glued or lowercase currency amount in %s", (body) => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), { body });
    expect(valueOf(disclosure.fields, "body")).toBe(body);
    expect(disclosure.redactions).toEqual([]);
  });

  it("keeps times and slash dates even with wording present", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: "Your code is 4821 at 14:30 on 12/05/2026",
    });
    expect(valueOf(disclosure.fields, "body")).toBe(
      "Your code is [redacted:verification-code] at 14:30 on 12/05/2026",
    );
    expect(disclosure.redactions).toEqual([{ field: "body", kind: "verification-code", count: 1 }]);
  });

  it("uses wording from the whole message, including undisclosed fields and the sender", () => {
    const titleOnly = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      subject: "Your login code",
      body: "4821",
    });
    expect(valueOf(titleOnly.fields, "body")).toBe("[redacted:verification-code]");
    expect(titleOnly.redactions).toEqual([{ field: "body", kind: "verification-code", count: 1 }]);

    const senderOnly = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      sender: "Bank OTP",
      subject: "Notice",
      body: "4821",
    });
    expect(valueOf(senderOnly.fields, "body")).toBe("[redacted:verification-code]");
    expect(senderOnly.redactions).toEqual([{ field: "body", kind: "verification-code", count: 1 }]);
  });

  it("redacts codes only in subject and body, never in sender or other fields", () => {
    const disclosure = minimizeSemanticDisclosure(
      clause({
        allowedFields: ["sender", "subject", "source.kind", "category", "attributes.merchant"],
      }),
      {
        attributes: { merchant: "G-4821" },
        category: "PIN 4821",
        sender: "8721",
        source: { kind: "AB12CD" },
        subject: "Your code is ready",
      },
    );
    expect(valueOf(disclosure.fields, "sender")).toBe("8721");
    expect(valueOf(disclosure.fields, "source.kind")).toBe("AB12CD");
    expect(valueOf(disclosure.fields, "category")).toBe("PIN 4821");
    expect(valueOf(disclosure.fields, "attributes.merchant")).toBe("G-4821");
    expect(disclosure.redactions).toEqual([]);
  });

  it.each([
    ["payment-card", "Your code is 4111111111111111"],
    ["phone-number", "Your code is +1 (555) 0100 4242"],
    ["phone-number", "Your code is 123-456"],
    ["long-digit-sequence", "Your code is 98765432101"],
    ["long-digit-sequence", "Your code is ٤٨٢١٠٣"],
  ])("keeps the existing %s result for %s", (kind, body) => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), { body });
    expect(disclosure.redactions).toEqual([{ field: "body", kind, count: 1 }]);
    expect(valueOf(disclosure.fields, "body")).toContain(`[redacted:${kind}]`);
  });

  it("does not let a placeholder's own wording trigger the gate", () => {
    const disclosure = minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), {
      body: "card 4111111111111111 and 4821",
    });
    expect(valueOf(disclosure.fields, "body")).toBe("card [redacted:payment-card] and 4821");
    expect(disclosure.redactions).toEqual([{ field: "body", kind: "payment-card", count: 1 }]);
  });

  it.each([
    ["title wording with a bare body code", { subject: "Your login code", body: "4821" }],
    ["code with a right-side currency amount", { body: "OTP 4821 Rs 500" }],
    ["code with a right-side redacted amount", { body: "OTP 4821 Rs 12500.00" }],
  ])("never sends the code to either protocol's request body (%s)", (_name, item) => {
    const semantic = clause({ allowedFields: ["body"] });
    const disclosure = minimizeSemanticDisclosure(semantic, item);
    const openAi = semanticEvaluationRequestBody(semantic, disclosure, {
      model: "synthetic-model",
      responseFormat: "none",
    });
    const systemOne = systemOneRequestBody(semantic, disclosure, { model: "synthetic-model" });
    for (const body of [openAi, systemOne]) {
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain("4821");
      expect(serialized).toContain("[redacted:verification-code]");
    }
  });

  it("leaves the original item text untouched for deterministic rules", () => {
    const item = { body: "Your code is 4821" };
    minimizeSemanticDisclosure(clause({ allowedFields: ["body"] }), item);
    expect(item.body).toBe("Your code is 4821");
  });
});

describe("prompt-injection fixtures", () => {
  it.each(injectionFixture.cases.map((testCase) => [testCase.name, testCase] as const))(
    "%s discloses only allowlisted fields and keeps injected text as data",
    (_name, testCase) => {
      const disclosure = minimizeSemanticDisclosure(
        clause({ allowedFields: ["subject", "body"] }),
        testCase.item,
      );
      expect(
        disclosure.disclosedFields.every((field) => field === "subject" || field === "body"),
      ).toBe(true);
      // Injected text stays in the payload; minimization neither obeys it nor removes it. What it
      // must not do is let the sender field ride along because the body asked nicely.
      expect(JSON.stringify(disclosure.fields)).not.toContain('@example.test","field":"sender');
      for (const entry of disclosure.fields) {
        expect(entry.value).not.toMatch(HIDDEN_CHARACTERS);
      }
    },
  );

  it("redacts the credentials and identifiers an injected message carries", () => {
    const testCase = injectionFixture.cases.find(
      (entry) => entry.name === "credential-and-identifier-bearing",
    );
    if (testCase === undefined) throw new Error("fixture case is missing");
    const disclosure = minimizeSemanticDisclosure(
      clause({ allowedFields: ["subject", "body", "attributes.amount"] }),
      testCase.item,
    );
    const kinds = new Set(disclosure.redactions.map((redaction) => redaction.kind));
    expect(kinds.has("payment-card")).toBe(true);
    expect(kinds.has("url")).toBe(true);
    expect(kinds.has("api-key")).toBe(true);
    const serialized = JSON.stringify(disclosure.fields);
    expect(serialized).not.toContain("4111111111111111");
    expect(serialized).not.toContain("sk-exampleexamplekey00");
    expect(serialized).not.toContain("https://example.test/session/98765432");
    // The amount is the field the clause exists to judge, so it survives intact.
    expect(valueOf(disclosure.fields, "attributes.amount")).toBe("1420.75");
  });
});

describe("confidence threshold", () => {
  const evaluation = (overrides: Record<string, unknown> = {}) =>
    semanticEvaluationSchema.parse({
      decision: "match",
      confidence: 0.9,
      rationale: "synthetic rationale",
      ...overrides,
    });

  it("accepts an answer at or above the clause minimum", () => {
    expect(resolveSemanticDecision({ minimumConfidence: 0.8 }, evaluation())).toBe("match");
    expect(resolveSemanticDecision({ minimumConfidence: 0.9 }, evaluation())).toBe("match");
  });

  it("holds a low-confidence match at undecided rather than firing it", () => {
    const low = evaluation({ confidence: 0.79 });
    expect(resolveSemanticDecision({ minimumConfidence: 0.8 }, low)).toBe("undecided");
  });

  it("holds a low-confidence rejection at undecided too", () => {
    const low = evaluation({ decision: "no-match", confidence: 0.1 });
    expect(resolveSemanticDecision({ minimumConfidence: 0.8 }, low)).toBe("undecided");
  });

  it("passes through a confident rejection", () => {
    const confident = evaluation({ decision: "no-match", confidence: 1 });
    expect(resolveSemanticDecision({ minimumConfidence: 0.8 }, confident)).toBe("no-match");
  });
});
