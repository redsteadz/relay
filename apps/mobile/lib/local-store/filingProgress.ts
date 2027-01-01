import { AppError } from "@relay/observability";

import { logMobileError } from "../observability";

import type { LocalStore } from "./database";
import { withExclusiveTransaction } from "./transaction";

/** One capture whose filing is still waiting on a model answer for one rule revision. */
export type PendingFiling = {
  filterRuleId: string;
  sourceItemId: string;
};

function progressStorageFailure(cause: unknown, operation: string): AppError {
  const normalized = new AppError("Local filing progress store failed", {
    category: "database",
    cause,
    code: "LOCAL_FILING_PROGRESS_FAILED",
    integration: "expo-sqlite",
    operation,
    retryable: true,
  });
  logMobileError("database.local_filing_progress_failed", normalized, {
    code: normalized.code,
    integration: "expo-sqlite",
    operation,
  });
  return normalized;
}

/**
 * True for a capture whose current classification does not point at an archived category.
 *
 * The filing pass never touches a message filed in an archived category until Restore or Delete.
 * Keeping this in the selection query means such a capture is not marked as evaluated, does not
 * consume a pending row or a model slot, and its envelope is not opened while the category is
 * archived.
 */
export const NOT_FILED_IN_ARCHIVED_CATEGORY_SQL = `NOT EXISTS (
  SELECT 1
    FROM classifications archived_classification
    JOIN categories archived_category
      ON archived_category.tenant_id = archived_classification.tenant_id
     AND archived_category.id = archived_classification.category_id
   WHERE archived_classification.tenant_id = si.tenant_id
     AND archived_classification.source_item_id = si.id
     AND archived_classification.superseded_at IS NULL
     AND archived_category.archived_at IS NOT NULL
)`;

/**
 * The capture-and-rule rows a pass should load to resolve model clauses, at most `limit` of them.
 *
 * A capture can have more than one waiting model rule. With a model configured the never-asked
 * queue comes first and previously failed attempts after it, so a few unreachable decisions cannot
 * starve later captures. Without a model only rows whose answer was already stored but not yet
 * applied are returned: they need no model call, and opening the rest would decrypt captures that
 * cannot progress.
 */
export async function listPendingFilingCaptures(
  database: LocalStore,
  tenantId: string,
  rulesKey: string,
  limit: number,
  options: {
    modelConfigured: boolean;
    allowExisting?: boolean;
    activeSince?: string | undefined;
  },
): Promise<PendingFiling[]> {
  try {
    const rows = await database.getAllAsync<{
      filter_rule_id: string;
      source_item_id: string;
    }>(
      `SELECT fp.source_item_id AS source_item_id,
              fp.filter_rule_id AS filter_rule_id
         FROM filing_waiting fp
         JOIN source_items si
           ON si.tenant_id = fp.tenant_id
          AND si.id = fp.source_item_id
         JOIN filter_rules fr
           ON fr.tenant_id = fp.tenant_id
          AND fr.id = fp.filter_rule_id
         LEFT JOIN semantic_decisions sd
           ON sd.tenant_id = fp.tenant_id
          AND sd.source_item_id = fp.source_item_id
          AND sd.filter_rule_id = fp.filter_rule_id
        WHERE fp.tenant_id = ?
          AND fp.rules_key = ?
          AND ${NOT_FILED_IN_ARCHIVED_CATEGORY_SQL}
          AND (? = 1 OR sd.decision IN ('match', 'no-match') OR sd.not_sure = 1)
          AND (
            ? = 1
            OR (
              si.captured_at >= COALESCE(
                (
                  SELECT first_fr.created_at
                    FROM filter_rules first_fr
                   WHERE first_fr.tenant_id = fr.tenant_id
                     AND first_fr.series_id = fr.series_id
                   ORDER BY first_fr.version ASC
                   LIMIT 1
                ),
                fr.created_at
              )
              AND (? IS NULL OR si.captured_at >= ?)
            )
          )
        ORDER BY
          CASE
            WHEN sd.decision IN ('match', 'no-match') THEN 0
            WHEN sd.decision IS NULL THEN 1
            ELSE 2
          END ASC,
          CASE WHEN sd.decision = 'undecided' THEN sd.updated_at ELSE '' END ASC,
          si.created_at DESC,
          si.id DESC
        LIMIT ?`,
      [
        tenantId,
        rulesKey,
        options.modelConfigured ? 1 : 0,
        options.allowExisting === true ? 1 : 0,
        options.activeSince ?? null,
        options.activeSince ?? null,
        limit,
      ],
    );
    return rows.map((row) => ({
      filterRuleId: row.filter_rule_id,
      sourceItemId: row.source_item_id,
    }));
  } catch (error: unknown) {
    throw progressStorageFailure(error, "listPendingFilingCaptures");
  }
}

/**
 * Records what one pass settled and what still waits on a model, in one transaction.
 *
 * A settled capture gets its filing mark and loses every pending row; a waiting capture keeps one
 * pending row per unresolved rule, replacing any rows for rules that settled. Rows for older rule
 * fingerprints are dropped so a rule change cannot leave captures skipped under the new rule set.
 */
export async function recordFilingProgress(
  database: LocalStore,
  tenantId: string,
  settledSourceItemIds: readonly string[],
  pending: readonly PendingFiling[],
  rulesKey: string,
  now: () => string = () => new Date().toISOString(),
): Promise<void> {
  if (settledSourceItemIds.length === 0 && pending.length === 0) return;
  try {
    const recordedAt = now();
    const pendingBySource = new Map<string, PendingFiling[]>();
    for (const entry of pending) {
      const entries = pendingBySource.get(entry.sourceItemId) ?? [];
      entries.push(entry);
      pendingBySource.set(entry.sourceItemId, entries);
    }
    await withExclusiveTransaction(database, async (transaction) => {
      for (const sourceItemId of settledSourceItemIds) {
        await transaction.runAsync(
          `INSERT INTO filing_marks
             (tenant_id, source_item_id, rules_key, marked_at, profile_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, source_item_id) DO UPDATE SET
             rules_key = excluded.rules_key,
             marked_at = excluded.marked_at,
             profile_id = excluded.profile_id`,
          [tenantId, sourceItemId, rulesKey, recordedAt, tenantId],
        );
        await transaction.runAsync(
          "DELETE FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
          [tenantId, sourceItemId],
        );
      }
      for (const [sourceItemId, entries] of pendingBySource) {
        // Replace the capture's waiting rules with exactly the rules still unresolved this pass.
        await transaction.runAsync(
          "DELETE FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
          [tenantId, sourceItemId],
        );
        for (const entry of entries) {
          await transaction.runAsync(
            `INSERT INTO filing_waiting
               (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
             SELECT ?, ?, ?, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM filter_rules WHERE tenant_id = ? AND id = ?
              )
             ON CONFLICT (tenant_id, source_item_id, filter_rule_id) DO UPDATE SET
               rules_key = excluded.rules_key,
               pending_at = excluded.pending_at,
               profile_id = excluded.profile_id`,
            [
              tenantId,
              entry.sourceItemId,
              entry.filterRuleId,
              rulesKey,
              recordedAt,
              tenantId,
              tenantId,
              entry.filterRuleId,
            ],
          );
        }
      }
      await transaction.runAsync(
        "DELETE FROM filing_waiting WHERE tenant_id = ? AND rules_key <> ?",
        [tenantId, rulesKey],
      );
    });
  } catch (error: unknown) {
    throw progressStorageFailure(error, "recordFilingProgress");
  }
}
