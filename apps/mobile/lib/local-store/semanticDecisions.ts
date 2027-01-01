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
  decision: FilterDecision;
  filterRuleId: string;
  model: string | null;
  sourceItemId: string;
  updatedAt: string;
};

type SemanticDecisionRow = {
  decision: FilterDecision;
  filter_rule_id: string;
  model: string | null;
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
      `SELECT source_item_id, filter_rule_id, decision, model, updated_at
         FROM semantic_decisions
        WHERE tenant_id = ?`,
      [tenantId],
    );
    return rows.map((row) => ({
      decision: row.decision,
      filterRuleId: row.filter_rule_id,
      model: row.model,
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
 */
export async function recordSemanticDecisionAnswers(
  database: LocalStore,
  tenantId: string,
  decisions: ReadonlyMap<string, ReadonlyMap<string, FilterDecision>>,
  options: { model?: string | undefined; now?: (() => string) | undefined } = {},
): Promise<number> {
  const entries: {
    decision: FilterDecision;
    filterRuleId: string;
    sourceItemId: string;
  }[] = [];
  for (const [sourceItemId, byRule] of decisions) {
    for (const [filterRuleId, decision] of byRule) {
      entries.push({ decision, filterRuleId, sourceItemId });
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
             (tenant_id, source_item_id, filter_rule_id, decision, model, updated_at, profile_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, source_item_id, filter_rule_id) DO UPDATE SET
             decision = CASE
               WHEN semantic_decisions.decision IN ('match', 'no-match')
                AND excluded.decision = 'undecided'
               THEN semantic_decisions.decision
               ELSE excluded.decision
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
          ],
        );
      }
    });
    return entries.length;
  } catch (error: unknown) {
    throw decisionStorageFailure(error, "recordSemanticDecisionAnswers");
  }
}
