import type { FilterDecision } from "@relay/domain";
import { AppError } from "@relay/observability";

import { logMobileError } from "../observability";

import type { LocalStore } from "./database";
import { withExclusiveTransaction } from "./transaction";

/**
 * What the device model already answered for one capture and one rule revision.
 *
 * A no-match is a decision, not an absence: remembering it keeps the same capture from being sent
 * to the model on every filing pass and lets the queue move on to later captures. A revision with
 * the same plan carries settled answers to its new rule id; an edited plan asks the model again.
 * An `undecided` row records a failed attempt only; the capture stays eligible for a retry and is
 * moved behind captures never asked.
 */
export type StoredSemanticDecision = {
  /** Present only when `notSureConfidence` is null: a real answer or a failed attempt. */
  decision: FilterDecision;
  filterRuleId: string;
  model: string | null;
  /** Present when the model answered below the threshold; null for any other row. */
  notSureConfidence: number | null;
  sourceItemId: string;
  updatedAt: string;
};

type SemanticDecisionRow = {
  confidence: number | null;
  decision: FilterDecision;
  filter_rule_id: string;
  model: string | null;
  not_sure: number;
  source_item_id: string;
  updated_at: string;
};

function decisionStorageFailure(cause: unknown, operation: string): AppError {
  const normalized = new AppError("Local semantic decision store failed", {
    category: "database",
    cause,
    code:
      operation === "listSemanticDecisions"
        ? "LOCAL_SEMANTIC_DECISIONS_READ_FAILED"
        : "LOCAL_SEMANTIC_DECISIONS_WRITE_FAILED",
    integration: "expo-sqlite",
    operation,
    retryable: true,
  });
  logMobileError("database.semantic_decision_failed", normalized, {
    code: normalized.code,
    integration: "expo-sqlite",
    operation,
  });
  return normalized;
}

export async function listSemanticDecisions(
  database: LocalStore,
  tenantId: string,
): Promise<StoredSemanticDecision[]> {
  try {
    const rows = await database.getAllAsync<SemanticDecisionRow>(
      `SELECT source_item_id, filter_rule_id, decision, model, not_sure, confidence, updated_at
         FROM semantic_decisions
        WHERE tenant_id = ?`,
      [tenantId],
    );
    return rows.map((row) => ({
      decision: row.decision,
      filterRuleId: row.filter_rule_id,
      model: row.model,
      notSureConfidence: row.not_sure === 1 ? (row.confidence ?? null) : null,
      sourceItemId: row.source_item_id,
      updatedAt: row.updated_at,
    }));
  } catch (error: unknown) {
    throw decisionStorageFailure(error, "listSemanticDecisions");
  }
}

/**
 * Persists every answer a resolution pass returned, failures included.
 *
 * A failure never overwrites a real answer: an `undecided` from a retry is only an attempt marker.
 * A low-confidence answer is recorded as `not_sure = 1` with its confidence so it is a settled
 * result and is not asked again while a later rule waits; its `decision` stays `undecided` because
 * it resolved nothing. A failed attempt has `not_sure = 0` and remains eligible for retry.
 */
export async function recordSemanticDecisionAnswers(
  database: LocalStore,
  tenantId: string,
  decisions: ReadonlyMap<string, ReadonlyMap<string, FilterDecision>>,
  options: {
    model?: string | undefined;
    notSure?: ReadonlyMap<string, ReadonlyMap<string, { confidence: number }>> | undefined;
    now?: (() => string) | undefined;
  } = {},
): Promise<number> {
  const entries: {
    confidence: number | null;
    decision: FilterDecision;
    filterRuleId: string;
    notSure: boolean;
    sourceItemId: string;
  }[] = [];
  const seen = new Set<string>();
  for (const [sourceItemId, byRule] of decisions) {
    for (const [filterRuleId, decision] of byRule) {
      const confidence = options.notSure?.get(sourceItemId)?.get(filterRuleId)?.confidence;
      seen.add(`${sourceItemId}\u0000${filterRuleId}`);
      entries.push({
        confidence: confidence ?? null,
        decision,
        filterRuleId,
        notSure: confidence !== undefined,
        sourceItemId,
      });
    }
  }
  for (const [sourceItemId, byRule] of options.notSure ?? []) {
    for (const [filterRuleId, answer] of byRule) {
      if (seen.has(`${sourceItemId}\u0000${filterRuleId}`)) continue;
      entries.push({
        confidence: answer.confidence,
        decision: "undecided",
        filterRuleId,
        notSure: true,
        sourceItemId,
      });
    }
  }
  if (entries.length === 0) return 0;

  try {
    const updatedAt = (options.now ?? (() => new Date().toISOString()))();
    const model = options.model ?? null;
    await withExclusiveTransaction(database, async (transaction) => {
      for (const entry of entries) {
        await transaction.runAsync(
          `INSERT INTO semantic_decisions
             (tenant_id, source_item_id, filter_rule_id, decision, model, updated_at, profile_id,
              not_sure, confidence)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM filter_rules WHERE tenant_id = ? AND id = ?
            )
           ON CONFLICT (tenant_id, source_item_id, filter_rule_id) DO UPDATE SET
             decision = CASE
               WHEN semantic_decisions.decision IN ('match', 'no-match')
                AND excluded.decision = 'undecided'
               THEN semantic_decisions.decision
               ELSE excluded.decision
             END,
             not_sure = CASE
               WHEN semantic_decisions.decision IN ('match', 'no-match') THEN 0
               WHEN excluded.decision = 'undecided' THEN excluded.not_sure
               ELSE 0
             END,
             confidence = CASE
               WHEN semantic_decisions.decision IN ('match', 'no-match') THEN semantic_decisions.confidence
               WHEN excluded.decision = 'undecided' THEN excluded.confidence
               ELSE NULL
             END,
             model = COALESCE(excluded.model, semantic_decisions.model),
             updated_at = excluded.updated_at,
             profile_id = excluded.profile_id`,
          [
            tenantId,
            entry.sourceItemId,
            entry.filterRuleId,
            entry.decision,
            model,
            updatedAt,
            tenantId,
            entry.notSure ? 1 : 0,
            entry.confidence,
            tenantId,
            entry.filterRuleId,
          ],
        );
      }
    });
    return entries.length;
  } catch (error: unknown) {
    throw decisionStorageFailure(error, "recordSemanticDecisionAnswers");
  }
}
