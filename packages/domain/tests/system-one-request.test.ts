import { describe, expect, it } from "vitest";

import { filterPlanSchema, type SemanticDisclosure } from "@relay/contracts";

import { semanticEvaluationRequestBody } from "../src/semantic-request";
import {
  parseSystemOneEvaluation,
  systemOneRequestBody,
  SYSTEM_ONE_QUESTION_KEY,
} from "../src/system-one-request";

const clause = filterPlanSchema.parse({
  compilerVersion: 1,
  intent: "marketing",
  schemaVersion: 1,
  semantic: { allowedFields: ["subject"], minimumConfidence: 0.8, question: "Is this marketing?" },
}).semantic!;

function disclosure(...fields: { field: string; value: string }[]): SemanticDisclosure {
  return {
    disclosedFields: fields.map((entry) => entry.field) as SemanticDisclosure["disclosedFields"],
    fields: fields.map((entry) => ({ ...entry, truncated: false })) as SemanticDisclosure["fields"],
    redactions: [],
  };
}

describe("the request a decision engine is sent", () => {
  // The whole reason this protocol is safer than the chat one: captured text is a value in a typed
  // object, not content inside a prompt, so there is no prompt for it to escape into.
  it("puts disclosed fields in a typed state rather than in a prompt", () => {
    const body = systemOneRequestBody(clause, disclosure({ field: "subject", value: "50% off" }), {
      model: "jev-latest",
    });
    expect(body.state).toStrictEqual({ subject: "50% off" });
    expect(JSON.stringify(body)).not.toContain("role");
    expect(JSON.stringify(body)).not.toContain("messages");
  });

  // A `choice` question would need Relay to invent category names the clause never had. The filter
  // asks one yes/no thing, which is what `noul` means.
  it("asks one noul question under a known key", () => {
    const body = systemOneRequestBody(clause, disclosure(), { model: "jev-latest" });
    const questions = body.questions as Record<string, { instructions: string; type: string }>;
    expect(Object.keys(questions)).toStrictEqual([SYSTEM_ONE_QUESTION_KEY]);
    expect(questions[SYSTEM_ONE_QUESTION_KEY]?.type).toBe("noul");
    expect(questions[SYSTEM_ONE_QUESTION_KEY]?.instructions).toContain("Is this marketing?");
  });

  it("explains the redaction placeholders it may have sent", () => {
    const body = systemOneRequestBody(clause, disclosure(), { model: "jev-latest" });
    const questions = body.questions as Record<string, { instructions: string }>;
    expect(questions[SYSTEM_ONE_QUESTION_KEY]?.instructions).toContain("[redacted:");
  });

  it("rephrases the compiler's legacy question for a decision engine without changing the clause", () => {
    const legacy = filterPlanSchema.parse({
      compilerVersion: 1,
      intent: "marketing",
      schemaVersion: 1,
      semantic: {
        allowedFields: ["subject"],
        minimumConfidence: 0.8,
        question: "Does this item satisfy: Marketing or promotional material",
      },
    }).semantic!;
    const body = systemOneRequestBody(legacy, disclosure(), { model: "jev-latest" });
    const questions = body.questions as Record<string, { instructions: string }>;
    const instructions = questions[SYSTEM_ONE_QUESTION_KEY]?.instructions;
    expect(instructions).toContain(
      'Does this message match the rule "Marketing or promotional material"?',
    );
    expect(instructions).not.toContain("Does this item satisfy:");
    expect(legacy.question).toBe("Does this item satisfy: Marketing or promotional material");
  });

  it("leaves a question without the legacy prefix unchanged", () => {
    const body = systemOneRequestBody(clause, disclosure(), { model: "jev-latest" });
    const questions = body.questions as Record<string, { instructions: string }>;
    const instructions = questions[SYSTEM_ONE_QUESTION_KEY]?.instructions;
    expect(instructions).toContain("Is this marketing?");
    expect(instructions).not.toContain("Does this message match the rule");
  });

  it("leaves the chat-completions request wording unchanged", () => {
    const legacy = filterPlanSchema.parse({
      compilerVersion: 1,
      intent: "marketing",
      schemaVersion: 1,
      semantic: {
        allowedFields: ["subject"],
        minimumConfidence: 0.8,
        question: "Does this item satisfy: Marketing or promotional material",
      },
    }).semantic!;
    const body = semanticEvaluationRequestBody(
      legacy,
      disclosure({ field: "subject", value: "50% off" }),
      { model: "gpt-4o-mini", responseFormat: "json-schema" },
    );
    const messages = body.messages as { content: string; role: string }[];
    const user = JSON.parse(messages[1]!.content) as { question: string };
    expect(user.question).toBe("Does this item satisfy: Marketing or promotional material");
  });
});

describe("reading a decision engine's answer", () => {
  function reply(answer: unknown) {
    return { answers: { [SYSTEM_ONE_QUESTION_KEY]: answer }, model: "jev-1.13.0" };
  }

  it("reads a yes above the midpoint and a no below it", () => {
    expect(parseSystemOneEvaluation(reply({ noul: 0.94, type: "noul" }))).toMatchObject({
      matched: true,
      status: "ok",
    });
    expect(parseSystemOneEvaluation(reply({ noul: 0.02, type: "noul" }))).toMatchObject({
      matched: false,
      status: "ok",
    });
  });

  // The subtle one. A `noul` of 0.02 is a *confident* no-match; reporting 0.02 as the confidence
  // would make `resolveSemanticDecision` discard the clearest answers the model ever gives.
  it("reads confidence as the probability of the answer given", () => {
    const no = parseSystemOneEvaluation(reply({ noul: 0.02, type: "noul" }));
    const yes = parseSystemOneEvaluation(reply({ noul: 0.98, type: "noul" }));
    if (no.status !== "ok" || yes.status !== "ok") throw new Error("expected both to parse");
    expect(no.confidence).toBeCloseTo(0.98);
    expect(yes.confidence).toBeCloseTo(0.98);

    const unsure = parseSystemOneEvaluation(reply({ noul: 0.5, type: "noul" }));
    if (unsure.status !== "ok") throw new Error("expected a parse");
    expect(unsure.confidence).toBeCloseTo(0.5);
  });

  // 0.8 means the same thing on both protocols: a decision engine at p = 0.8 clears a clause whose
  // minimumConfidence is 0.8, instead of needing p = 0.9 as the old distance mapping did.
  it("clears a 0.8 threshold at a probability of 0.8", () => {
    const atThreshold = parseSystemOneEvaluation(reply({ noul: 0.8, type: "noul" }));
    const below = parseSystemOneEvaluation(reply({ noul: 0.79, type: "noul" }));
    if (atThreshold.status !== "ok" || below.status !== "ok") throw new Error("expected parses");
    expect(atThreshold).toMatchObject({ confidence: 0.8, matched: true });
    expect(below.confidence).toBeCloseTo(0.79);
  });

  // An endpoint that reports its own certainty knows more about it than the arithmetic does.
  it("prefers a confidence the endpoint supplied", () => {
    const parsed = parseSystemOneEvaluation(reply({ confidence: 0.6, noul: 0.99, type: "noul" }));
    expect(parsed).toMatchObject({ confidence: 0.6, status: "ok" });
  });

  // A reply to a different question is not an answer, however well formed.
  it.each([
    ["no answers object", { model: "jev" }],
    ["the answer under another key", { answers: { somethingElse: { noul: 0.9 } } }],
    ["a missing probability", { answers: { [SYSTEM_ONE_QUESTION_KEY]: { type: "noul" } } }],
    ["a probability out of range", { answers: { [SYSTEM_ONE_QUESTION_KEY]: { noul: 1.4 } } }],
    [
      "a probability that is not a number",
      { answers: { [SYSTEM_ONE_QUESTION_KEY]: { noul: "yes" } } },
    ],
    ["an array", []],
    ["null", null],
  ])("refuses %s", (_label, payload) => {
    expect(parseSystemOneEvaluation(payload)).toStrictEqual({ status: "invalid-response" });
  });
});
