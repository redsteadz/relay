import { AppError } from "@relay/observability";

import { logMobileError } from "../observability";

import type { LocalStore } from "./database";

function markStorageFailure(cause: unknown): AppError {
  const normalized = new AppError("Local filing mark failed", {
    category: "database",
    cause,
    code: "LOCAL_FILING_MARK_FAILED",
    integration: "expo-sqlite",
    operation: "recordFilingMarks",
    retryable: true,
  });
  logMobileError("database.local_filing_mark_failed", normalized, {
    code: normalized.code,
    integration: "expo-sqlite",
    operation: "recordFilingMarks",
  });
  return normalized;
}

/**
 * Records which captures were fully evaluated against one rules fingerprint.
 *
 * A capture whose mark matches the current key is skipped on later passes, which is what keeps a
 * body rule from decrypting the whole archive again. Any rule change produces a different key, so
 * all captures are evaluated once against the new rules.
 */
export async function recordFilingMarks(
  database: LocalStore,
  tenantId: string,
  sourceItemIds: readonly string[],
  rulesKey: string,
  now: () => string = () => new Date().toISOString(),
): Promise<void> {
  if (sourceItemIds.length === 0) return;
  try {
    const markedAt = now();
    await database.withExclusiveTransactionAsync(async (transaction) => {
      for (const sourceItemId of sourceItemIds) {
        await transaction.runAsync(
          `INSERT INTO filing_marks
             (tenant_id, source_item_id, rules_key, marked_at, profile_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, source_item_id) DO UPDATE SET
             rules_key = excluded.rules_key,
             marked_at = excluded.marked_at,
             profile_id = excluded.profile_id`,
          [tenantId, sourceItemId, rulesKey, markedAt, tenantId],
        );
      }
    });
  } catch (error: unknown) {
    throw markStorageFailure(error);
  }
}
