/**
 * Deciding which category a capture belongs to.
 *
 * The evaluator already answers `match` / `no-match` / `undecided` for one plan against one capture.
 * What it cannot answer is which rule should get the chance, what to do when a rule needs a field
 * this runtime cannot read, and where a match should be filed. That is this module.
 *
 * It exists to be run on the device as well as the server, so it stays pure: no I/O, no clock, no
 * crypto. Where a caller cannot supply a field -- a phone holds no readable body for a Gmail capture,
 * because the raw payload is encrypted to a key it does not have -- it says so rather than letting
 * the evaluator read the absence as a `no-match`.
 */

import type { FilterExpression, FilterField, FilterPlan } from "@relay/contracts";

import {
  evaluateFilterPlan,
  type FilterDecision,
  type MatchedPredicate,
} from "./filter-evaluator.js";

/**
 * What a runtime knows about a capture, before it is shaped for evaluation.
 *
 * Each runtime gathers these differently -- the pipeline from the decrypted envelope, the device from
 * the columns it can read plus its own retained copy -- but what a plan is evaluated against must not
 * depend on which one gathered it.
 */
export type FilterItemInput = {
  /** Derived or adapter-supplied values, keyed without the `attributes.` prefix. */
  attributes?: Readonly<Record<string, unknown>> | undefined;
  body?: string | undefined;
  /** The category slug a plan compares against, when the runtime knows it. */
  category?: string | undefined;
  sender?: string | undefined;
  source: { applicationId?: string | undefined; kind: string };
  subject?: string | undefined;
};

/**
 * Builds the record a filter plan is evaluated against.
 *
 * `readFilterField` resolves `source.kind` by splitting on the dot and walking the object, so the
 * record has to be nested. This exists because the two runtimes that evaluate plans each built their
 * own and disagreed: the pipeline used flat keys that happened to contain dots, which the evaluator
 * read as a path into a `source` object that was not there. Every `source.*` and `attributes.*`
 * predicate therefore failed server-side while the identical rule matched on the device -- silently,
 * because the evaluator treats an absent field as a failed predicate rather than an error.
 *
 * One constructor is the fix. A field a runtime does not have is omitted rather than set to
 * `undefined`, which the evaluator reads the same way but keeps the record honest about what was
 * actually known.
 */
export function filterItem(input: FilterItemInput): Record<string, unknown> {
  const item: Record<string, unknown> = {
    // Always present, even when empty, so `attributes.amount` resolves to a missing key rather than
    // a missing object. The evaluator treats both as absent; keeping the shape constant means a
    // reader of one of these records never has to ask which case they are looking at.
    attributes: { ...(input.attributes ?? {}) },
    source: {
      kind: input.source.kind,
      ...(input.source.applicationId === undefined
        ? {}
        : { applicationId: input.source.applicationId }),
    },
  };

  if (input.sender !== undefined) item.sender = input.sender;
  if (input.subject !== undefined) item.subject = input.subject;
  if (input.body !== undefined) item.body = input.body;
  if (input.category !== undefined) item.category = input.category;
  return item;
}

/** The rule shape classification needs, independent of how any runtime stores a rule. */
export type ClassifiableRule = {
  /** Where a match is filed. A rule may match without naming a category. */
  categoryId: string | undefined;
  id: string;
  plan: FilterPlan;
};

export type SemanticDecisionAnswer = FilterDecision | "not-sure";

export type CaptureClassification =
  | {
      categoryId: string | undefined;
      filterRuleId: string;
      kind: "filed";
      matchedPredicates: readonly MatchedPredicate[];
      /**
       * Earlier semantic rules still waiting on a model, in rule order, kept so a later answer can
       * take over.
       */
      pendingFilterRuleIds?: readonly string[];
    }
  /** Rules that could have matched carry a semantic clause this runtime cannot resolve yet. */
  | { filterRuleIds: readonly string[]; kind: "awaiting-model" }
  /**
   * Nothing filed the capture and no rule is still waiting, but at least one model answered below
   * its confidence threshold. Settled: these rules are not asked again until the rule set changes.
   */
  | { filterRuleIds: readonly string[]; kind: "not-sure" }
  /** A rule that could have matched reads a field this runtime cannot supply. */
  | { fields: readonly FilterField[]; filterRuleId: string; kind: "field-unavailable" }
  /** Every rule was evaluated and none matched. */
  | { kind: "unfiled" };

// Mirrors the evaluator's own budget so a malformed in-memory plan cannot make this walk unbounded.
const MAX_NODES = 64;

function collectFields(
  node: FilterExpression,
  fields: Set<FilterField>,
  budget: { nodes: number },
): void {
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES) return;

  if ("all" in node) {
    for (const child of node.all) collectFields(child, fields, budget);
    return;
  }
  if ("any" in node) {
    for (const child of node.any) collectFields(child, fields, budget);
    return;
  }
  if ("not" in node) {
    collectFields(node.not, fields, budget);
    return;
  }
  if ("never" in node) return;
  fields.add(node.field);
}

/**
 * Every field a plan reads, deterministic and semantic parts alike.
 *
 * The semantic clause's `allowedFields` count: a clause this runtime cannot resolve is reported as
 * awaiting a model, but a caller that can resolve one still needs to know what it would have to read.
 */
export function referencedFilterFields(plan: FilterPlan): Set<FilterField> {
  const fields = new Set<FilterField>();
  if (plan.deterministic !== undefined) {
    collectFields(plan.deterministic, fields, { nodes: 0 });
  }
  for (const field of plan.semantic?.allowedFields ?? []) fields.add(field);
  return fields;
}

function unavailableFields(plan: FilterPlan, available: ReadonlySet<FilterField>): FilterField[] {
  const missing: FilterField[] = [];
  for (const field of referencedFilterFields(plan)) {
    if (!available.has(field)) missing.push(field);
  }
  return missing;
}

/**
 * Files a capture under the first rule that claims it.
 *
 * Rules are tried in the order given, and the caller owns that order so it can be shown to a person
 * and stays the same between runs. First match wins.
 *
 * A rule reading a field this runtime cannot supply still stops the walk, because its absence would
 * be mistaken for a failed predicate and would make the result depend on what this runtime happened
 * to be able to read. A semantic rule that is unresolved or failed does not stop the walk: it is
 * skipped so a later rule can still file the capture, and every skipped rule id is carried in
 * `pendingFilterRuleIds` so a model that answers later can take over. A settled low-confidence
 * answer (`not-sure`) is skipped without staying pending, so it is not asked again while a later
 * rule waits. When nothing else files, unresolved rules are reported as `awaiting-model`, and if none
 * are waiting but an answer was below the threshold the capture is reported as `not-sure`. See
 * [ADR-0019](../../../docs/decisions/0019-device-semantic-evaluation.md).
 *
 * `semanticDecisions` is how a runtime comes back with the answer. A caller that resolved a clause
 * supplies it by rule id and the walk continues as if the clause had been deterministic; an answer
 * of `undecided` is treated like no answer for rule order, skipping to the next rule. This stays
 * pure: the resolving is the caller's, and only the already-obtained answer crosses into here.
 */
export function classifyCapture(
  rules: readonly ClassifiableRule[],
  item: Record<string, unknown>,
  availableFields: ReadonlySet<FilterField>,
  semanticDecisions?: ReadonlyMap<string, SemanticDecisionAnswer>,
): CaptureClassification {
  const pendingFilterRuleIds: string[] = [];
  const notSureFilterRuleIds: string[] = [];

  for (const rule of rules) {
    const missing = unavailableFields(rule.plan, availableFields);
    if (missing.length > 0) {
      return { fields: missing, filterRuleId: rule.id, kind: "field-unavailable" };
    }

    const evaluation = evaluateFilterPlan(rule.plan, item);
    if (evaluation.decision === "match") {
      return {
        categoryId: rule.categoryId,
        filterRuleId: rule.id,
        kind: "filed",
        matchedPredicates: evaluation.matchedPredicates,
        ...(pendingFilterRuleIds.length === 0
          ? {}
          : { pendingFilterRuleIds: [...pendingFilterRuleIds] }),
      };
    }
    if (evaluation.decision === "undecided") {
      const resolved = semanticDecisions?.get(rule.id);
      if (resolved === "match") {
        return {
          categoryId: rule.categoryId,
          filterRuleId: rule.id,
          kind: "filed",
          matchedPredicates: evaluation.matchedPredicates,
          ...(pendingFilterRuleIds.length === 0
            ? {}
            : { pendingFilterRuleIds: [...pendingFilterRuleIds] }),
        };
      }
      if (resolved === "no-match") {
        // A resolved `no-match` is a decision, so the walk continues to the next rule.
        continue;
      }
      if (resolved === "not-sure") {
        // A low-confidence answer is settled for this rule set: skip the rule without keeping it
        // pending, so it is not asked again while a later rule waits.
        notSureFilterRuleIds.push(rule.id);
        continue;
      }
      // No answer or a failed attempt skips this rule so a later rule can still file the capture.
      // Every such rule stays pending so a later model match can take over.
      pendingFilterRuleIds.push(rule.id);
      continue;
    }
  }

  if (pendingFilterRuleIds.length > 0) {
    return { filterRuleIds: pendingFilterRuleIds, kind: "awaiting-model" };
  }
  if (notSureFilterRuleIds.length > 0) {
    return { filterRuleIds: notSureFilterRuleIds, kind: "not-sure" };
  }
  return { kind: "unfiled" };
}

/**
 * A short, value-free explanation of why a capture was filed.
 *
 * Names the fields and operators that decided it and never the values they matched, so a rationale
 * stored beside the classification cannot become a second copy of source content.
 */
export function classificationRationale(
  matched: readonly MatchedPredicate[],
  limit = 500,
): string | undefined {
  if (matched.length === 0) return undefined;
  const parts = matched.map((predicate) => `${predicate.field} ${predicate.operator}`);
  const text = `Matched ${parts.join(", ")}`;
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}\u2026`;
}
