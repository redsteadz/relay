import { logMobileError } from "../observability";

import type { LocalStore } from "./database";

/**
 * Whether this profile has anything the background sorting pass should run for.
 *
 * Registration follows the rules, not a flag written once at launch: saving an enabled rule needs
 * the task, pausing or deleting the last rule does not, and a capture still waiting on a model keeps
 * it until the pass settles it. Only the latest revision of a series decides whether the rule is
 * enabled, exactly as `classifiableRules` does.
 */
export async function hasLocalSortingWork(
  database: LocalStore,
  tenantId: string,
): Promise<boolean> {
  try {
    const row = await database.getFirstAsync<{ found: number }>(
      `SELECT 1 AS found
        WHERE EXISTS (
          SELECT 1
            FROM filter_rules fr
           WHERE fr.tenant_id = ?
             AND fr.enabled = 1
             AND fr.version = (
               SELECT MAX(latest.version)
                 FROM filter_rules latest
                WHERE latest.tenant_id = fr.tenant_id
                  AND latest.series_id = fr.series_id
             )
        )
           OR EXISTS (SELECT 1 FROM filing_waiting WHERE tenant_id = ?)
           OR EXISTS (SELECT 1 FROM filing_pending WHERE tenant_id = ?)
        LIMIT 1`,
      [tenantId, tenantId, tenantId],
    );
    return row !== null;
  } catch (error: unknown) {
    logMobileError("database.local_sorting_work_failed", error, {
      code: "LOCAL_SORTING_WORK_QUERY_FAILED",
      integration: "expo-sqlite",
      operation: "hasLocalSortingWork",
    });
    throw error;
  }
}
