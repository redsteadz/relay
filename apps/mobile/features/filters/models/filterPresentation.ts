/**
 * Presentation logic for the filter rule editor.
 *
 * Pure, so it can be tested without rendering, matching how `categoryPresentation.ts` backs the
 * category editor and `openAiPresentation.ts` backs the credential panel.
 *
 * The compiler and evaluator come from `@relay/domain` rather than being restated here. That is the
 * point of the editor: what it shows before saving is produced by the same code the pipeline runs,
 * so the preview cannot drift into describing behaviour Relay would not actually have. The server
 * still recompiles on save and remains authoritative; this is a faithful preview, not a second
 * implementation.
 */

import {
  filterIntentSchema,
  type FilterCompilation,
  type FilterCompileRequest,
  type FilterExpression,
  type FilterField,
  type FilterPlan,
  type FilterPredicate,
  type FilterRuleVersion,
  type FilterUnsupportedClause,
  type SemanticDisclosure,
} from "@relay/contracts";
import {
  compileFilterPlan,
  evaluateFilterPlan,
  minimizeSemanticDisclosure,
  semanticDisclosureFields,
  type FilterCategoryDescriptor,
  type FilterDecision,
} from "@relay/domain";

import { FilterRuleStoreError } from "@/lib/filter-rule-errors";
import { RelayApiError } from "@/lib/relay-api";

const FIELD_LABELS: Readonly<Record<FilterField, string>> = {
  "attributes.amount": "Amount",
  "attributes.currency": "Currency",
  "attributes.merchant": "Merchant",
  body: "Body",
  category: "Category",
  sender: "Sender",
  "source.applicationId": "App",
  "source.kind": "Source",
  subject: "Subject",
};

export function filterFieldLabel(field: FilterField): string {
  return FIELD_LABELS[field];
}

/** The fields a compiled semantic clause actually sends, including the model's base fields. */
export function semanticClauseFields(plan: FilterPlan): FilterField[] {
  return plan.semantic === undefined
    ? []
    : semanticDisclosureFields(plan.semantic, { includeModelBaseFields: true });
}

const OPERATOR_LABELS: Readonly<Record<string, string>> = {
  contains: "contains",
  equals: "is",
  exists: "is present",
  in: "is any of",
  "starts-with": "starts with",
};

/** One line of the compiled plan, flattened with a depth so the screen can indent it. */
export type PlanLine = {
  depth: number;
  /** `group` lines introduce the connective that governs the lines beneath them. */
  kind: "group" | "predicate";
  text: string;
};

function describePredicate(predicate: FilterPredicate): string {
  const field = filterFieldLabel(predicate.field);
  const operator = OPERATOR_LABELS[predicate.operator] ?? predicate.operator;
  if (predicate.operator === "exists") return `${field} ${operator}`;
  const value = Array.isArray(predicate.value) ? predicate.value.join(", ") : predicate.value;
  return `${field} ${operator} ${value}`;
}

function isPredicate(expression: FilterExpression): expression is FilterPredicate {
  return "field" in expression;
}

function collectApplicationIds(expression: FilterExpression | undefined, named: Set<string>): void {
  if (expression === undefined || "never" in expression) return;
  if (isPredicate(expression)) {
    if (
      expression.field === "source.applicationId" &&
      (expression.operator === "equals" || expression.operator === "in")
    ) {
      for (const value of Array.isArray(expression.value) ? expression.value : [expression.value]) {
        named.add(value);
      }
    }
    return;
  }
  if ("not" in expression) {
    collectApplicationIds(expression.not, named);
    return;
  }
  const children = "all" in expression ? expression.all : expression.any;
  for (const child of children) collectApplicationIds(child, named);
}

function collectPositiveApplicationIds(
  expression: FilterExpression | undefined,
  named: Set<string>,
): void {
  if (expression === undefined || "never" in expression) return;
  if (isPredicate(expression)) {
    if (
      expression.field === "source.applicationId" &&
      (expression.operator === "equals" || expression.operator === "in")
    ) {
      for (const value of Array.isArray(expression.value) ? expression.value : [expression.value]) {
        named.add(value);
      }
    }
    return;
  }
  // An app mentioned under `not` is excluded by the rule, not named as something it covers.
  if ("not" in expression) return;
  const children = "all" in expression ? expression.all : expression.any;
  for (const child of children) collectPositiveApplicationIds(child, named);
}

/**
 * The applications a plan's deterministic clause names, including ones it excludes.
 *
 * Used where the apps a rule mentions are shown or searched; a rule that excludes an app still
 * mentions it. For turning turned-off apps back on, use `positiveApplicationIdsInPlan`.
 *
 * Mirrors `namedApplications` in `features/silence/models/silencePresentation.ts`, which walks the
 * device-evaluator's flattened clauses for the same `source.applicationId` test; this walks the
 * compiler's own nested `FilterExpression` tree instead, since a save happens before that
 * flattening exists.
 */
export function applicationIdsInPlan(plan: FilterPlan): string[] {
  const named = new Set<string>();
  collectApplicationIds(plan.deterministic, named);
  return [...named].sort((left, right) => left.localeCompare(right));
}

/**
 * Applications a plan positively names, for turning turned-off apps back on (ADR-0027).
 *
 * An app mentioned only under `not` is deliberately absent: a rule that excludes an app must not
 * turn capture back on for it.
 */
export function positiveApplicationIdsInPlan(plan: FilterPlan): string[] {
  const named = new Set<string>();
  collectPositiveApplicationIds(plan.deterministic, named);
  return [...named].sort((left, right) => left.localeCompare(right));
}

/**
 * Flattens a compiled expression into readable lines.
 *
 * `never` is shown rather than hidden. The compiler emits it when an intent produced no usable
 * predicate or carried a value it could not accept, and a rule that silently matches nothing is
 * exactly the surprise this editor exists to prevent.
 */
export function describeFilterExpression(
  expression: FilterExpression | undefined,
  depth = 0,
): PlanLine[] {
  if (expression === undefined) return [];
  if (isPredicate(expression)) {
    return [{ depth, kind: "predicate", text: describePredicate(expression) }];
  }
  if ("never" in expression) {
    return [{ depth, kind: "predicate", text: "Never matches" }];
  }
  if ("not" in expression) {
    return [
      { depth, kind: "group", text: "Not" },
      ...describeFilterExpression(expression.not, depth + 1),
    ];
  }
  const children = "all" in expression ? expression.all : expression.any;
  return [
    { depth, kind: "group", text: "all" in expression ? "All of" : "Any of" },
    ...children.flatMap((child) => describeFilterExpression(child, depth + 1)),
  ];
}

export type UnsupportedExplanation = {
  detail: string;
  reason: FilterUnsupportedClause["reason"];
  text: string;
};

const UNSUPPORTED_DETAIL: Readonly<Record<FilterUnsupportedClause["reason"], string>> = {
  "action-intent-not-allowed":
    "A filter decides what matches. It cannot choose an action; that stays an explicit, separate rule.",
  "invalid-value": "Relay could not read a usable value here, so this rule will match nothing.",
  "semantic-required": "No fixed check covers this, so the model decides this part when it cannot.",
};

export function explainUnsupportedClauses(
  clauses: readonly FilterUnsupportedClause[],
): UnsupportedExplanation[] {
  return clauses.map((clause) => ({
    detail: UNSUPPORTED_DETAIL[clause.reason],
    reason: clause.reason,
    text: clause.text,
  }));
}

/** Splits clauses a valid model rule owns from text the compiler truly could not use. */
export function partitionUnsupportedClauses(clauses: readonly FilterUnsupportedClause[]): {
  modelDecided: UnsupportedExplanation[];
  notUsed: UnsupportedExplanation[];
} {
  const explained = explainUnsupportedClauses(clauses);
  return {
    modelDecided: explained.filter((clause) => clause.reason === "semantic-required"),
    notUsed: explained.filter((clause) => clause.reason !== "semantic-required"),
  };
}

export type FilterPreviewCompilation =
  | { compilation: FilterCompilation; status: "compiled" }
  | { message: string; status: "incomplete" };

/**
 * Compiles an intent locally so the editor can show the plan before anything is written.
 *
 * `compileFilterPlan` parses the intent first and throws on one that cannot be a rule, which for a
 * field someone is still typing is an ordinary state rather than a failure.
 */
export function previewFilterCompilation(
  intent: string,
  categories: readonly FilterCategoryDescriptor[] = [],
): FilterPreviewCompilation {
  if (!filterIntentSchema.safeParse(intent).success) {
    return {
      message: "Describe the rule in plain language to see how Relay would compile it.",
      status: "incomplete",
    };
  }
  try {
    return { compilation: compileFilterPlan(intent, categories), status: "compiled" };
  } catch {
    return {
      message: "Relay could not compile that intent. Try describing one condition per sentence.",
      status: "incomplete",
    };
  }
}

export type PreviewItem = {
  id: string;
  item: Record<string, unknown>;
  label: string;
  synthetic: boolean;
};

export type PreviewOutcome = {
  decision: FilterDecision;
  /**
   * The exact minimized payload a semantic clause would disclose, built with the same function the
   * pipeline uses. Present only for an `undecided` item, because nothing is disclosed otherwise.
   */
  disclosure: SemanticDisclosure | undefined;
  id: string;
  label: string;
  matchedFields: FilterField[];
};

/**
 * Runs a compiled plan against items without contacting anything.
 *
 * `evaluateFilterPlan` is pure and returns `undecided` for a semantic clause rather than resolving
 * it, so a preview cannot reach a provider even when a key is configured, and cannot create an
 * action because it produces a decision and nothing else.
 */
export function previewFilterOutcomes(
  plan: FilterPlan,
  items: readonly PreviewItem[],
): PreviewOutcome[] {
  return items.map((entry) => {
    const evaluation = evaluateFilterPlan(plan, entry.item);
    return {
      decision: evaluation.decision,
      disclosure:
        evaluation.decision === "undecided" && plan.semantic !== undefined
          ? minimizeSemanticDisclosure(plan.semantic, entry.item, { includeModelBaseFields: true })
          : undefined,
      id: entry.id,
      label: entry.label,
      matchedFields: evaluation.matchedPredicates.map((predicate) => predicate.field),
    };
  });
}

const DECISION_LABELS: Readonly<Record<FilterDecision, string>> = {
  match: "Matches",
  "no-match": "No match",
  undecided: "Needs a model",
};

export function decisionLabel(decision: FilterDecision): string {
  return DECISION_LABELS[decision];
}

export function decisionTone(decision: FilterDecision): "info" | "success" | "warning" {
  if (decision === "match") return "success";
  return decision === "undecided" ? "warning" : "info";
}

/**
 * A fixed corpus for previewing a rule before any real item is chosen.
 *
 * Entirely invented: `example.test` addresses and an obviously fake card number, so a preview is
 * useful on a new account with nothing retained and never depends on someone's own data. The
 * receipt carries values the redactor should remove, which is what makes the disclosure preview
 * meaningful rather than decorative.
 */
export const syntheticPreviewItems: readonly PreviewItem[] = [
  {
    id: "synthetic-receipt",
    item: {
      attributes: { amount: "42.50", currency: "USD", merchant: "Corner Market" },
      body: "Card ending 4111 1111 1111 1111 charged. Questions? billing@example.test",
      category: "finance",
      sender: "receipts@example.test",
      source: { applicationId: "com.example.bank", kind: "sms" },
      subject: "Receipt for order 8891",
    },
    label: "Receipt · SMS",
    synthetic: true,
  },
  {
    id: "synthetic-delivery",
    item: {
      attributes: {},
      body: "Your parcel arrives tomorrow between 09:00 and 12:00.",
      category: "logistics",
      sender: "no-reply@example.test",
      source: { applicationId: "com.example.mail", kind: "gmail" },
      subject: "Delivery update",
    },
    label: "Delivery · Gmail",
    synthetic: true,
  },
  {
    id: "synthetic-promotion",
    item: {
      attributes: {},
      body: "Half price this weekend only. Unsubscribe at https://promo.example.test/stop",
      category: "promotions",
      sender: "offers@example.test",
      source: { applicationId: "com.example.shop", kind: "notification" },
      subject: "Weekend sale",
    },
    label: "Promotion · Notification",
    synthetic: true,
  },
];

/** The newest revision of each series, which is what the rule list shows. */
export function latestFilterRevisions(
  revisions: readonly FilterRuleVersion[],
): FilterRuleVersion[] {
  const newest = new Map<string, FilterRuleVersion>();
  for (const revision of revisions) {
    const current = newest.get(revision.seriesId);
    if (current === undefined || revision.version > current.version) {
      newest.set(revision.seriesId, revision);
    }
  }
  return [...newest.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/** Every revision of one series, newest first, so prior versions stay inspectable after an edit. */
export function filterRevisionHistory(
  revisions: readonly FilterRuleVersion[],
  seriesId: string,
): FilterRuleVersion[] {
  return revisions
    .filter((revision) => revision.seriesId === seriesId)
    .sort((left, right) => right.version - left.version);
}

export type FilterDraft = {
  /** Category a matching capture is filed into. Undefined files it without naming one. */
  categoryId: string | undefined;
  enabled: boolean;
  intent: string;
  name: string;
  /** Present when editing, so the save extends the existing series instead of starting one. */
  series: { expectedVersion: number; seriesId: string } | undefined;
};

export function filterDraftFor(revision: FilterRuleVersion | undefined): FilterDraft {
  if (revision === undefined) {
    return { categoryId: undefined, enabled: true, intent: "", name: "", series: undefined };
  }
  return {
    categoryId: revision.categoryId,
    enabled: revision.enabled,
    intent: revision.intent,
    name: revision.name,
    series: { expectedVersion: revision.version, seriesId: revision.seriesId },
  };
}

export type RuleCategoryChoice = {
  archived: boolean;
  id: string;
  label: string;
  name: string;
};

/**
 * The categories the rule editor offers as a filing target.
 *
 * Active categories are always offered. A rule that already files into an archived category also
 * shows that category, marked archived, so the stored target still looks selected when the rule is
 * opened to pause or rename it. Archived categories are never offered to a new rule.
 */
export function ruleCategoryChoices(
  active: readonly { id: string; name: string }[],
  archived: readonly { id: string; name: string }[],
  currentCategoryId: string | undefined,
): RuleCategoryChoice[] {
  const choices: RuleCategoryChoice[] = active.map((category) => ({
    archived: false,
    id: category.id,
    label: category.name,
    name: category.name,
  }));
  const archivedTarget =
    currentCategoryId === undefined
      ? undefined
      : archived.find((category) => category.id === currentCategoryId);
  if (archivedTarget !== undefined) {
    choices.push({
      archived: true,
      id: archivedTarget.id,
      label: `${archivedTarget.name} (archived)`,
      name: archivedTarget.name,
    });
  }
  return choices;
}

/**
 * The save body.
 *
 * `seriesId` and `expectedVersion` travel together — the contract refuses one without the other —
 * and carry the optimistic concurrency that makes a lost update a `409` rather than a silent
 * overwrite of someone else's edit.
 *
 * A new rule carries `creationKey` instead: the caller makes one per new rule and passes the same
 * one on every retry, so a save that committed after Relay stopped waiting is not stored twice.
 */
export function filterSaveRequest(draft: FilterDraft, creationKey?: string): FilterCompileRequest {
  const request: FilterCompileRequest = {
    // Sent explicitly as null when cleared, because an absent field reads as "unchanged" and would
    // leave a rule pointed at a category the editor no longer shows as selected.
    categoryId: draft.categoryId ?? null,
    enabled: draft.enabled,
    intent: draft.intent.trim(),
    name: draft.name.trim(),
  };
  if (draft.series !== undefined) {
    return {
      ...request,
      expectedVersion: draft.series.expectedVersion,
      seriesId: draft.series.seriesId,
    };
  }
  return creationKey === undefined ? request : { ...request, creationKey };
}

export function filterNameError(value: string): string | undefined {
  const candidate = value.trim();
  if (candidate.length === 0) return "Give the rule a name you will recognise later.";
  if (candidate.length > 80) return "Keep the name to 80 characters or fewer.";
  return undefined;
}

export function filterIntentError(value: string): string | undefined {
  const candidate = value.trim();
  if (candidate.length === 0) return "Describe what this rule should match.";
  if (candidate.length > 4000) return "Keep the description to 4000 characters or fewer.";
  return undefined;
}

export function filterDraftError(draft: FilterDraft): string | undefined {
  return filterNameError(draft.name) ?? filterIntentError(draft.intent);
}

const SAVE_MESSAGES: Readonly<Record<string, string>> = {
  filter_compilation_unavailable:
    "Relay could not compile the rule just now. Your draft is unchanged — try again shortly.",
  // The save may have landed after Relay stopped waiting, so retrying blind could add a second rule.
  filter_compilation_timeout:
    "The rule may already be saved. Check your rules before trying again.",
  filter_revision_conflict:
    "This rule changed somewhere else while you were editing. Reopen it to see the current version, then reapply your change.",
  invalid_filter_intent:
    "Relay could not read that rule. Try describing one condition per sentence.",
};

export function filterSaveErrorMessage(error: unknown): string {
  const apiCode =
    error instanceof RelayApiError || error instanceof FilterRuleStoreError
      ? error.apiCode
      : undefined;
  if (apiCode !== undefined) {
    const message = SAVE_MESSAGES[apiCode];
    if (message !== undefined) return message;
  }
  if (error instanceof RelayApiError) {
    if (error.reason === "unauthorized") return "Your session expired. Sign in again to continue.";
    if (error.reason === "rate-limit") return "Too many saves. Wait a moment before trying again.";
    if (error.reason === "network" || error.reason === "timeout") {
      return "Relay is temporarily unreachable. Check your connection and try again.";
    }
  }
  return "The rule could not be saved right now. Try again shortly.";
}

/**
 * A rule as one sentence: if this, then that.
 *
 * The list used to describe a rule by counting its parts -- "2 deterministic checks · semantic
 * fallback at 80% confidence" -- which says how a rule is built and not what it does. A person
 * scanning their rules is asking the second question, and the compiled plan can answer it in their
 * own words, so a rule can be checked against what they meant without opening the editor.
 *
 * The condition comes from the compiled plan rather than the intent that produced it, so the
 * sentence states what will actually run. A plan too branched to read as a clause says so plainly
 * instead of flattening its logic into a misleading list.
 */
export type RuleSentence = {
  /** The compiled condition, as a clause that reads after the word "if". */
  condition: string;
  /** The semantic clause, when one survives compilation. Always attributed to a model. */
  semantic: string | undefined;
};

/** The longest chain of predicates still readable as one sentence. */
const SENTENCE_LIMIT = 3;

/**
 * How much of a compiled question fits in a card's sentence.
 *
 * The compiler builds its question from the author's whole intent, which can run to a paragraph. Set
 * in full it pushed the "then …" clause -- the outcome, and the part a person is scanning for --
 * off the bottom of the card. The question is shown complete in the editor.
 */
const QUESTION_LIMIT = 68;
/** Boilerplate the surrounding sentence already says, stripped so the question itself leads. */
const QUESTION_PREFIX = /^does this item satisfy:\s*/iu;

function readableQuestion(question: string): string {
  const stripped = question.replace(QUESTION_PREFIX, "");
  if (stripped.length <= QUESTION_LIMIT) return stripped;
  return `${stripped.slice(0, QUESTION_LIMIT).trimEnd()}…`;
}

export function filterRuleSentence(plan: FilterPlan): RuleSentence {
  const semantic =
    plan.semantic === undefined
      ? undefined
      : `a model reads it as "${readableQuestion(plan.semantic.question)}"`;
  const confidence =
    plan.semantic === undefined
      ? undefined
      : `Decided by your configured model, at ${Math.round(
          plan.semantic.minimumConfidence * 100,
        ).toString()}% confidence or better. Nothing is checked on this device.`;

  // A rule the compiler could not reduce to any deterministic predicate is a question for a model
  // and nothing else. Leading such a rule with "if nothing is checked on this device" described the
  // absence rather than the rule, and buried the clause that actually decides it in the line below.
  if (plan.deterministic === undefined && semantic !== undefined) {
    return { condition: semantic, semantic: confidence };
  }
  return { condition: describeCondition(plan.deterministic), semantic: confidence };
}

function describeCondition(expression: FilterExpression | undefined): string {
  if (expression === undefined) return "nothing is checked on this device";
  const lines = describeFilterExpression(expression);
  const predicates = lines.filter((line) => line.kind === "predicate");
  if (predicates.length === 1 && predicates[0]?.text === "Never matches") return "never";
  // One connective governing a flat list of predicates reads as a sentence. Anything nested does
  // not, and claiming otherwise would describe a rule as simpler than it is.
  const groups = lines.filter((line) => line.kind === "group");
  const nested =
    groups.some((group) => group.depth > 0) || predicates.some((line) => line.depth > 1);
  if (nested || predicates.length > SENTENCE_LIMIT) {
    return `${predicates.length.toString()} ${predicates.length === 1 ? "check" : "checks"} match`;
  }
  const joiner = groups[0]?.text === "Any of" ? " or " : " and ";
  return predicates.map((line) => lowerFirst(line.text)).join(joiner);
}

function lowerFirst(text: string): string {
  const first = [...text][0];
  return first === undefined ? text : first.toLowerCase() + text.slice(first.length);
}

/** Short summary for a rule card: what decides it, and whether a model is ever involved. */
export function filterPlanSummary(plan: FilterPlan): string {
  const parts: string[] = [];
  if (plan.deterministic !== undefined) {
    const predicates = describeFilterExpression(plan.deterministic).filter(
      (line) => line.kind === "predicate",
    );
    parts.push(
      predicates.length === 1 && predicates[0]?.text === "Never matches"
        ? "Matches nothing"
        : `${predicates.length.toString()} deterministic ${predicates.length === 1 ? "check" : "checks"}`,
    );
  }
  if (plan.semantic !== undefined) {
    parts.push(
      `semantic fallback at ${Math.round(plan.semantic.minimumConfidence * 100).toString()}% confidence`,
    );
  }
  return parts.join(" · ");
}
