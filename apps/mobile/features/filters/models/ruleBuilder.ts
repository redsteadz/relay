/**
 * The rule builder's two inputs: chosen apps and one sentence.
 *
 * The stored rule format already holds both without a schema change. An intent beginning
 * `app in com.example.one, com.example.two and <sentence>` compiles into a deterministic
 * `source.applicationId` predicate for the selected apps and a semantic question for the sentence,
 * which is exactly what the old free-text editor could produce. These pure functions write that
 * intent and read it back for editing.
 *
 * A rule whose intent does not have that shape is not guessed at. It opens as its stored text
 * unchanged, so an older rule can still be edited without losing words to the builder's parser.
 */

import type { FilterRuleVersion } from "@relay/contracts";

import { filterDraftFor, type FilterDraft } from "./filterPresentation";

export const RULE_BUILDER_MAX_APPS = 32;
export const RULE_BUILDER_MAX_INTENT_LENGTH = 4000;
export const RULE_BUILDER_NAME_MAX_LENGTH = 80;

/** The builder inputs for a new rule or an existing one that fits the builder. */
export type RuleBuilderCondition = {
  applicationIds: readonly string[];
  sentence: string;
};

/** What editing a stored rule starts from: the builder, or the rule's text unchanged. */
export type EditableRuleCondition =
  | ({ kind: "apps" } & { applicationIds: string[]; sentence: string })
  | { kind: "text"; intent: string };

export type RuleBuilderDraftInput = RuleBuilderCondition & {
  categoryId?: string | undefined;
  enabled?: boolean | undefined;
  /** Preserves a saved rule's name when editing; a new rule derives one from the sentence. */
  name?: string | undefined;
  series?: { expectedVersion: number; seriesId: string } | undefined;
};

type ValidRuleParts =
  | { ok: true; applicationIds: string[]; intent: string; sentence: string }
  | { message: string; ok: false };

function normalizeApplicationIds(applicationIds: readonly string[]): string[] {
  const unique: string[] = [];
  for (const raw of applicationIds) {
    const id = raw.trim();
    if (id.length === 0) continue;
    if (!unique.includes(id)) unique.push(id);
  }
  return unique;
}

function validateParts(condition: RuleBuilderCondition): ValidRuleParts {
  const applicationIds = normalizeApplicationIds(condition.applicationIds);
  if (applicationIds.length === 0) return { message: "Choose at least one app.", ok: false };
  if (applicationIds.length > RULE_BUILDER_MAX_APPS) {
    return { message: "Choose 32 apps or fewer.", ok: false };
  }
  for (const id of applicationIds) {
    if (id.length > 1024 || /[,\s]/u.test(id)) {
      return { message: "Choose apps from the list.", ok: false };
    }
  }
  const sentence = condition.sentence.trim();
  if (sentence.length === 0) return { message: "Type what should match.", ok: false };
  const intent = `app in ${applicationIds.join(", ")} and ${sentence}`;
  if (intent.length > RULE_BUILDER_MAX_INTENT_LENGTH) {
    return { message: "Keep the sentence shorter.", ok: false };
  }
  return { applicationIds, intent, ok: true, sentence };
}

/** A short message for the builder form, or undefined when the parts can be saved. */
export function rulePartsError(condition: RuleBuilderCondition): string | undefined {
  const result = validateParts(condition);
  return result.ok ? undefined : result.message;
}

/**
 * The stored intent for selected apps and a sentence.
 *
 * Throws when the parts cannot be a rule. Screens validate with `rulePartsError` first so a person
 * sees a message next to the field rather than an exception.
 */
export function ruleIntentFromAppsAndSentence(condition: RuleBuilderCondition): string {
  const result = validateParts(condition);
  if (!result.ok) throw new RangeError(result.message);
  return result.intent;
}

/**
 * The name a new rule takes from its sentence.
 *
 * Filled in so making a rule never asks for a name. It is a starting value only: the saved rule can
 * still be renamed.
 */
export function ruleNameFromSentence(sentence: string): string {
  const collapsed = sentence
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[.!?]+$/u, "");
  const base = collapsed.length > 0 ? collapsed : sentence.trim();
  if (base.length === 0) return "";
  const capitalized = base.slice(0, 1).toLocaleUpperCase("en-US") + base.slice(1);
  if (capitalized.length <= RULE_BUILDER_NAME_MAX_LENGTH) return capitalized;
  const clipped = capitalized.slice(0, RULE_BUILDER_NAME_MAX_LENGTH);
  const lastSpace = clipped.lastIndexOf(" ");
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped).trimEnd();
}

function unquoteValue(value: string): string {
  const trimmed = value.trim();
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' || first === "'") && first === last && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseApplicationClause(intent: string): RuleBuilderCondition | undefined {
  const match = /^(?:app|application)\s+(is|in)\s+/iu.exec(intent);
  if (match === null) return undefined;
  const clauseStart = match[0].length;
  const separator = intent.indexOf(" and ", clauseStart);
  if (separator === -1) return undefined;
  const right = intent.slice(clauseStart, separator);
  const sentence = intent.slice(separator + " and ".length);
  if (sentence.length === 0 || sentence !== sentence.trim()) return undefined;

  const operator = match[1]?.toLocaleLowerCase("en-US");
  const values = operator === "is" ? [right] : right.split(",");
  const applicationIds = values.map(unquoteValue).filter((value) => value.length > 0);
  if (applicationIds.length === 0 || applicationIds.length !== values.length) return undefined;
  if (applicationIds.some((id) => /[,\s]/u.test(id) || id.length > 1024)) return undefined;
  if (new Set(applicationIds).size !== applicationIds.length) return undefined;
  if (applicationIds.length > RULE_BUILDER_MAX_APPS) return undefined;

  const validated = validateParts({ applicationIds, sentence });
  if (!validated.ok) return undefined;
  return { applicationIds: validated.applicationIds, sentence };
}

/**
 * The builder inputs for a stored revision, or its text unchanged when it does not fit.
 *
 * A revision fits when its intent starts with an app clause naming one to 32 apps and continues
 * with a sentence. `app is X and ...`, `app in X, Y and ...` and the `application` spelling all
 * read as the builder's shape; anything else returns `kind: "text"` with the stored intent intact,
 * including its spacing.
 */
export function ruleConditionFromRevision(
  revision: Pick<FilterRuleVersion, "intent">,
): EditableRuleCondition {
  const parsed = parseApplicationClause(revision.intent);
  return parsed === undefined
    ? { intent: revision.intent, kind: "text" }
    : { applicationIds: [...parsed.applicationIds], kind: "apps", sentence: parsed.sentence };
}

/**
 * The save draft for selected apps and a sentence.
 *
 * Only the two builder inputs and the chosen category decide the new rule's content; enabled stays
 * true for a new rule, and an existing series carries its name and expected version so editing is
 * an ordinary next revision.
 */
export function ruleDraftFromAppsAndSentence(input: RuleBuilderDraftInput): FilterDraft {
  const intent = ruleIntentFromAppsAndSentence(input);
  const explicitName = input.name?.trim();
  return {
    categoryId: input.categoryId,
    enabled: input.enabled ?? true,
    intent,
    name:
      explicitName !== undefined && explicitName.length > 0
        ? explicitName
        : ruleNameFromSentence(input.sentence),
    series: input.series,
  };
}

export type EditableRule = {
  condition: EditableRuleCondition;
  draft: FilterDraft;
};

/**
 * What editing a saved rule opens with.
 *
 * A rule in the builder's shape opens as apps and a sentence, ready to change either. Any other
 * rule opens with its name, category, enabled state, series and text exactly as stored.
 */
export function editableRuleFromRevision(revision: FilterRuleVersion): EditableRule {
  const condition = ruleConditionFromRevision(revision);
  if (condition.kind === "text") return { condition, draft: filterDraftFor(revision) };
  return {
    condition,
    draft: ruleDraftFromAppsAndSentence({
      applicationIds: condition.applicationIds,
      categoryId: revision.categoryId,
      enabled: revision.enabled,
      name: revision.name,
      sentence: condition.sentence,
      series: { expectedVersion: revision.version, seriesId: revision.seriesId },
    }),
  };
}
