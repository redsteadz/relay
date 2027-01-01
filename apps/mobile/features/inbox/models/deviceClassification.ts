/**
 * Filing captures from this device.
 *
 * The decision itself is `classifyCapture` in `@relay/domain`, shared with any runtime that could
 * make it. What lives here is everything specific to being a phone: which fields this device can
 * actually supply for a given capture, and which classifications are worth writing.
 *
 * The field question is the important one. A capture Relay received through Gmail keeps its body
 * only in `raw_ciphertext`, encrypted to a key the device does not hold, while a capture this device
 * made itself keeps a local copy for thirty days. So `body` is readable for some captures and not
 * others, and the evaluator cannot tell an unreadable field from an absent one -- it would read the
 * gap as `no-match` and, under a negated predicate, as a match the capture never earned. Declaring
 * availability up front is what stops that.
 */

import {
  classificationRationale,
  classifyCapture,
  filterItem,
  type CaptureClassification,
  type ClassifiableRule,
  type SemanticDecisionAnswer,
} from "@relay/domain";
import type { FilterField, FilterRuleVersion } from "@relay/contracts";

import type { InboxItem } from "./inboxPresentation";

/**
 * Every field except `body`, which depends on whether this device holds the capture.
 *
 * Exported so the demo files a capture against exactly this list rather than a copy of it.
 */
export const DEVICE_READABLE_FIELDS: readonly FilterField[] = [
  "source.kind",
  "source.applicationId",
  "sender",
  "subject",
  "category",
  "attributes.currency",
  "attributes.merchant",
  "attributes.amount",
];

/** An assembled inbox item carries everything filing needs, so nothing is read twice. */
export type ClassifiableCapture = Pick<
  InboxItem,
  "category" | "content" | "factValues" | "source" | "sourceItemId"
> & {
  /** When the phone saved this capture, used to keep old messages from a model without agreement. */
  capturedAt?: string;
};

/** Rationale written on a classification that records a model's low-confidence answer. */
export const NOT_SURE_RATIONALE = "Not sure";

/**
 * The record the evaluator reads, shaped like the envelope a rule was written against.
 *
 * `attributes.*` come from derived facts rather than `source_items.attributes`, which no adapter
 * populates. That is also why a Gmail capture can still be filed on an amount or a merchant: the
 * pipeline extracted those from the body server-side, so the signal survives even though the body
 * itself never reaches the device.
 *
 * The sender follows the same rule. A notification envelope carries its sender in
 * `attributes.sender` rather than the top-level field, so the normalizer derives a sender fact and
 * the source column can be empty. Falling back to that fact is what lets a sender rule file a
 * notification capture.
 */
export function classificationItemFor(capture: ClassifiableCapture): Record<string, unknown> {
  const attributes: Record<string, string> = {};
  for (const kind of ["amount", "currency", "merchant"] as const) {
    const value = capture.factValues[kind];
    if (value !== undefined) attributes[kind] = value;
  }

  // The retained subject is this device's own record of what arrived; the server column is a
  // normalized copy of the same thing. Either answers the field.
  const subject = capture.content?.subject ?? capture.source.subject;
  const sender = capture.source.sender ?? capture.factValues.sender;

  return filterItem({
    attributes,
    ...(capture.content?.body === undefined ? {} : { body: capture.content.body }),
    ...(sender === undefined ? {} : { sender }),
    source: {
      ...(capture.source.applicationId === undefined
        ? {}
        : { applicationId: capture.source.applicationId }),
      kind: capture.source.kind,
    },
    ...(subject === undefined ? {} : { subject }),
  });
}

/** What this device can read for one capture. `body` only when it kept its own copy. */
export function availableFieldsFor(capture: ClassifiableCapture): Set<FilterField> {
  const fields = new Set<FilterField>(DEVICE_READABLE_FIELDS);
  if (capture.content?.body !== undefined) fields.add("body");
  return fields;
}

/** The parts of a revision that decide whether and in what order it is tried. */
export type ClassifiableRevision = Pick<
  FilterRuleVersion,
  "categoryId" | "enabled" | "id" | "name" | "plan" | "seriesId" | "version"
>;

/**
 * The rules to try, newest revision of each series, in a stable order.
 *
 * Ordered by name so the sequence is the one a person sees in the Rules tab, and broken by series id
 * so two rules sharing a name still resolve the same way on every device and every run.
 */
export function classifiableRules(revisions: readonly ClassifiableRevision[]): ClassifiableRule[] {
  const newest = new Map<string, ClassifiableRevision>();
  for (const revision of revisions) {
    const current = newest.get(revision.seriesId);
    if (current === undefined || revision.version > current.version) {
      newest.set(revision.seriesId, revision);
    }
  }

  return [...newest.values()]
    .filter((revision) => revision.enabled)
    .sort((left, right) =>
      left.name === right.name
        ? left.seriesId.localeCompare(right.seriesId)
        : left.name.localeCompare(right.name),
    )
    .map((revision) => ({
      categoryId: revision.categoryId,
      id: revision.id,
      plan: revision.plan,
    }));
}

/**
 * A capture whose device classification no longer follows from any rule.
 *
 * Withdrawal is what makes filing reversible. A rule that is disabled or edited so it no longer
 * matches must stop filing, or the inbox keeps asserting a category no rule would now produce.
 */
export type ClassificationWithdrawal = { sourceItemId: string };

export type ClassificationWrite = {
  categoryId: string | undefined;
  filterRuleId: string;
  rationale: string | undefined;
  sourceItemId: string;
};

/**
 * The classifications worth writing.
 *
 * Only a capture whose decision actually changed is written. Without this every inbox open would
 * supersede every row and the history that makes a re-filing explainable would fill with rows saying
 * the same thing.
 *
 * A capture the server already classified is left alone. A device refines its own earlier answer but
 * never overrules one made where the whole payload was readable -- the database enforces that too,
 * and agreeing with it here saves a round trip rather than relying on it.
 */
/**
 * A capture whose filing is waiting on a model, and the rule that needs one.
 *
 * Reported rather than discarded so a runtime that can reach a model knows exactly what to ask and
 * about which capture. The device can now reach one (ADR-0019), which is what turns this from a
 * dead end into a second phase.
 */
export type AwaitingModel = {
  capture: ClassifiableCapture;
  filterRuleId: string;
};

export function classificationPass(
  captures: readonly ClassifiableCapture[],
  rules: readonly ClassifiableRule[],
  /** Answers a caller already obtained, keyed by capture and then rule. */
  semanticDecisions?: ReadonlyMap<string, ReadonlyMap<string, SemanticDecisionAnswer>>,
): {
  /** Rule that currently files each capture, including unchanged filings, keyed by capture id. */
  filed: Map<string, string>;
  pending: AwaitingModel[];
  /** Settled low-confidence rules to show as Not sure when nothing files and nothing waits. */
  notSure: AwaitingModel[];
  withdrawals: ClassificationWithdrawal[];
  writes: ClassificationWrite[];
} {
  const writes: ClassificationWrite[] = [];
  const withdrawals: ClassificationWithdrawal[] = [];
  const pending: AwaitingModel[] = [];
  const notSure: AwaitingModel[] = [];
  const filed = new Map<string, string>();
  const seen = new Set<string>();

  for (const capture of captures) {
    // Several events can derive from one capture, and a capture is filed once.
    if (seen.has(capture.sourceItemId)) continue;
    seen.add(capture.sourceItemId);

    const existing = capture.category;
    if (existing?.origin === "server") continue;

    const outcome =
      rules.length === 0
        ? ({ kind: "unfiled" } as const)
        : classifyCapture(
            rules,
            classificationItemFor(capture),
            availableFieldsFor(capture),
            semanticDecisions?.get(capture.sourceItemId),
          );

    if (outcome.kind === "filed") {
      filed.set(capture.sourceItemId, outcome.filterRuleId);
      // Every earlier semantic rule that was skipped stays pending even when a later rule files,
      // so a model match that arrives later can take over in rule order.
      for (const filterRuleId of outcome.pendingFilterRuleIds ?? []) {
        pending.push({ capture, filterRuleId });
      }
      // Already filed here by this device. Rewriting would supersede a row with an identical one
      // and fill the history that explains a re-filing with entries that explain nothing.
      if (existing !== undefined && existing.filterRuleId === outcome.filterRuleId) continue;
      writes.push({
        categoryId: outcome.categoryId,
        filterRuleId: outcome.filterRuleId,
        rationale: classificationRationale(outcome.matchedPredicates),
        sourceItemId: capture.sourceItemId,
      });
      continue;
    }

    // Waiting on a model rather than undecidable in principle, so it is reported for a second phase
    // to resolve. Every skipped model rule is named, in rule order, so a failing or held-back rule
    // does not hide the next one.
    if (outcome.kind === "awaiting-model") {
      for (const filterRuleId of outcome.filterRuleIds) {
        pending.push({ capture, filterRuleId });
      }
      continue;
    }

    // Nothing filed and nothing waits, but a model answer fell below its threshold. Reported so a
    // Not sure row can be written; it is not pending and will not be asked again.
    if (outcome.kind === "not-sure") {
      for (const filterRuleId of outcome.filterRuleIds) {
        notSure.push({ capture, filterRuleId });
      }
      continue;
    }

    // Nothing claims it any more. `unfiled` withdraws; an undecidable outcome does not, because a
    // rule this device merely cannot evaluate is not evidence that the earlier decision was wrong.
    if (outcome.kind === "unfiled" && existing !== undefined) {
      withdrawals.push({ sourceItemId: capture.sourceItemId });
    }
  }

  return { filed, notSure, pending, withdrawals, writes };
}

/** Why a capture is not filed, for a card to state plainly instead of leaving a gap. */
export function unfiledReason(outcome: CaptureClassification): string | undefined {
  if (outcome.kind === "awaiting-model" || outcome.kind === "not-sure") {
    return "A rule needs a model to decide this one.";
  }
  if (outcome.kind === "field-unavailable") {
    return outcome.fields.includes("body")
      ? "A rule reads the message body, which this device cannot read for this capture."
      : "A rule reads something this device cannot read for this capture.";
  }
  return undefined;
}
