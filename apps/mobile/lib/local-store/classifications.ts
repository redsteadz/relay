import { AppError } from "@relay/observability";
import { randomUUID } from "expo-crypto";

import { logMobileError } from "../observability";

import type { LocalStore } from "./database";
import { withExclusiveTransaction } from "./transaction";

/**
 * Recording and withdrawing this phone's classifications.
 *
 * The local mirror of `record_device_classification_v1` and `withdraw_device_classification_v1`:
 * only a device-authored current row can be superseded, a server-authored row is left alone, and
 * re-filing supersedes the previous current row so the partial unique index stays satisfied.
 *
 * Semantic rows are allowed here because the phone can evaluate a semantic clause against the
 * endpoint its reader configured (ADR-0019); the schema's v5 check refuses only a device `manual`
 * row, which the phone has no path to write.
 */

export type LocalClassificationWrite = {
  categoryId: string | undefined;
  /** Present for a semantic row that records the model's own below-threshold certainty. */
  confidence?: number | undefined;
  filterRuleId: string;
  /** Present only for a filing decided by the phone's model. */
  model?: string | undefined;
  method?: "deterministic" | "semantic" | undefined;
  rationale: string | undefined;
  sourceItemId: string;
};

export type LocalClassificationWithdrawal = { sourceItemId: string };

type CurrentClassificationRow = { id: string; origin: string };

function classificationWriteFailure(cause: unknown): AppError {
  const normalized = new AppError("Local classification write failed", {
    category: "database",
    cause,
    code: "LOCAL_CLASSIFICATION_WRITE_FAILED",
    integration: "expo-sqlite",
    operation: "recordLocalClassifications",
    retryable: true,
  });
  logMobileError("database.local_classification_write_failed", normalized, {
    code: normalized.code,
    integration: "expo-sqlite",
    operation: "recordLocalClassifications",
  });
  return normalized;
}

async function currentClassification(
  database: LocalStore,
  tenantId: string,
  sourceItemId: string,
): Promise<CurrentClassificationRow | null> {
  return database.getFirstAsync<CurrentClassificationRow>(
    `SELECT id, origin
       FROM classifications
      WHERE tenant_id = ? AND source_item_id = ? AND superseded_at IS NULL`,
    [tenantId, sourceItemId],
  );
}

/**
 * Files as many captures as the caller decided and withdraws the rest.
 *
 * One failed write does not abandon the pass, matching the server path: filing is advisory and a
 * capture that stayed unfiled is filed on the next pass. Failures are logged once at the end so a
 * systemic database problem is one incident rather than one per capture.
 */
export async function recordLocalClassifications(
  database: LocalStore,
  tenantId: string,
  writes: readonly LocalClassificationWrite[],
  withdrawals: readonly LocalClassificationWithdrawal[] = [],
  now: () => string = () => new Date().toISOString(),
  options: { requireLiveRules?: boolean } = {},
): Promise<{ changed: number; failed: number }> {
  let changed = 0;
  let failed = 0;
  let firstFailure: unknown;

  for (const write of writes) {
    try {
      const current = await currentClassification(database, tenantId, write.sourceItemId);
      // A capture classified where the whole payload was readable is left alone; the same rule the
      // server enforces. Withdrawal has the same guard below.
      if (current !== null && current.origin !== "device") continue;

      const createdAt = now();
      const method = write.method ?? "deterministic";
      const requireLiveRules = options.requireLiveRules === true;
      await withExclusiveTransaction(database, async (transaction) => {
        if (current !== null) {
          await transaction.runAsync(
            requireLiveRules
              ? `UPDATE classifications
                    SET superseded_at = ?
                  WHERE tenant_id = ? AND id = ?
                    AND EXISTS (
                      SELECT 1 FROM filter_rules WHERE tenant_id = ? AND id = ?
                    )`
              : `UPDATE classifications
                    SET superseded_at = ?
                  WHERE tenant_id = ? AND id = ?`,
            requireLiveRules
              ? [createdAt, tenantId, current.id, tenantId, write.filterRuleId]
              : [createdAt, tenantId, current.id],
          );
        }
        const insertValues = [
          tenantId,
          randomUUID(),
          write.sourceItemId,
          write.categoryId ?? null,
          method,
          method === "semantic" ? (write.confidence ?? null) : 1,
          write.rationale ?? null,
          write.model ?? null,
          write.filterRuleId,
          createdAt,
          tenantId,
          write.sourceItemId,
        ];
        if (requireLiveRules) {
          await transaction.runAsync(
            `INSERT INTO classifications (
               tenant_id, id, source_item_id, category_id, method, confidence, rationale, model,
               origin, filter_rule_id, superseded_at, created_at, profile_id, archive_id
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'device', ?, NULL, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM filter_rules WHERE tenant_id = ? AND id = ?
              )`,
            [...insertValues, tenantId, write.filterRuleId],
          );
        } else {
          await transaction.runAsync(
            `INSERT INTO classifications (
               tenant_id, id, source_item_id, category_id, method, confidence, rationale, model,
               origin, filter_rule_id, superseded_at, created_at, profile_id, archive_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'device', ?, NULL, ?, ?, ?)`,
            insertValues,
          );
        }
      });
      changed += 1;
    } catch (error: unknown) {
      failed += 1;
      firstFailure ??= error;
    }
  }

  for (const withdrawal of withdrawals) {
    try {
      const current = await currentClassification(database, tenantId, withdrawal.sourceItemId);
      if (current === null || current.origin !== "device") continue;
      await database.runAsync(
        `UPDATE classifications
            SET superseded_at = ?
          WHERE tenant_id = ? AND id = ?`,
        [now(), tenantId, current.id],
      );
      changed += 1;
    } catch (error: unknown) {
      failed += 1;
      firstFailure ??= error;
    }
  }

  if (firstFailure !== undefined) classificationWriteFailure(firstFailure);
  return { changed, failed };
}
