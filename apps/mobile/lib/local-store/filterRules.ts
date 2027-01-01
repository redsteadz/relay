import {
  filterCompilationSchema,
  filterCompileRequestSchema,
  filterCompilerCategorySchema,
  filterRuleVersionSchema,
  type FilterCompileRequest,
  type FilterCompileResponse,
  type FilterRuleVersion,
} from "@relay/contracts";
import { compileFilterPlan } from "@relay/domain";
import { randomUUID } from "expo-crypto";

import { FilterRuleStoreError } from "../filter-rule-errors";
import { logMobileError } from "../observability";

import { ensureBuiltInCategories } from "./categories";
import type { LocalStore } from "./database";
import { withExclusiveTransaction } from "./transaction";

/**
 * Filter rules on the phone.
 *
 * Revisions are append-only, exactly as they are on the server: saving a new rule creates version 1
 * of a series, editing appends the next version after checking `expectedVersion`, and a repeated
 * create carrying the same `creationKey` returns the stored first revision instead of adding a
 * second series. The plan is compiled here with the same `@relay/domain` compiler the editor
 * previews with, against this profile's active local categories.
 */

type LocalRuleRow = {
  category_id: string | null;
  created_at: string;
  enabled: number;
  id: string;
  intent: string;
  name: string;
  plan: string;
  series_id: string;
  supported_predicates?: string;
  unsupported_clauses?: string;
  version: number;
};

const RULE_COLUMNS = "id, series_id, version, name, intent, plan, enabled, category_id, created_at";

// `filterRuleVersionSchema.userId` is a canonical UUID because the server contract identifies an
// account. A local-only profile's tenant id is the synthetic archive profile id, so the stored
// fields are validated through the same schema minus that one server assumption.
const localRuleShapeSchema = filterRuleVersionSchema.omit({ userId: true });

function storeFailure(
  reason: "conflict" | "invalid" | "unavailable",
  operation: string,
  options: { apiCode?: string; cause?: unknown } = {},
): FilterRuleStoreError {
  const code =
    operation === "listLocalFilterRevisions"
      ? "FILTER_RULE_QUERY_FAILED"
      : operation === "deleteLocalFilterRule"
        ? "FILTER_RULE_DELETE_FAILED"
        : "FILTER_RULE_SAVE_FAILED";
  const normalized = new FilterRuleStoreError(reason, options.apiCode, {
    ...(options.cause === undefined ? {} : { cause: options.cause }),
    code,
    integration: "expo-sqlite",
    operation,
  });
  logMobileError("database.local_filter_rule_failed", normalized, {
    ...(normalized.apiCode === undefined ? {} : { apiCode: normalized.apiCode }),
    code: normalized.code,
    integration: "expo-sqlite",
    operation,
  });
  return normalized;
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function parseStoredRule(
  row: LocalRuleRow,
  tenantId: string,
  operation: string,
): { rule: FilterRuleVersion; supportedPredicates?: unknown; unsupportedClauses?: unknown } {
  let plan: unknown;
  try {
    plan = parseJson(row.plan);
  } catch (error: unknown) {
    throw storeFailure("unavailable", operation, { cause: error });
  }

  const parsed = localRuleShapeSchema.safeParse({
    id: row.id,
    seriesId: row.series_id,
    name: row.name,
    intent: row.intent,
    plan,
    version: row.version,
    enabled: row.enabled === 1,
    ...(row.category_id === null ? {} : { categoryId: row.category_id }),
    createdAt: row.created_at,
  });
  if (!parsed.success) {
    throw storeFailure("unavailable", operation, { cause: parsed.error });
  }

  let supportedPredicates: unknown;
  let unsupportedClauses: unknown;
  if (row.supported_predicates !== undefined && row.unsupported_clauses !== undefined) {
    try {
      supportedPredicates = parseJson(row.supported_predicates);
      unsupportedClauses = parseJson(row.unsupported_clauses);
    } catch (error: unknown) {
      throw storeFailure("unavailable", operation, { cause: error });
    }
  }

  return {
    rule: { ...parsed.data, userId: tenantId },
    ...(supportedPredicates === undefined ? {} : { supportedPredicates }),
    ...(unsupportedClauses === undefined ? {} : { unsupportedClauses }),
  };
}

/**
 * Every revision this profile owns, newest first, matching the server read's shape and order.
 */
export async function listLocalFilterRevisions(
  database: LocalStore,
  tenantId: string,
): Promise<FilterRuleVersion[]> {
  try {
    const rows = await database.getAllAsync<LocalRuleRow>(
      `SELECT ${RULE_COLUMNS}
         FROM filter_rules
        WHERE tenant_id = ?
        ORDER BY name ASC, version DESC`,
      [tenantId],
    );
    return rows.map((row) => parseStoredRule(row, tenantId, "listLocalFilterRevisions").rule);
  } catch (error: unknown) {
    if (error instanceof FilterRuleStoreError) throw error;
    throw storeFailure("unavailable", "listLocalFilterRevisions", { cause: error });
  }
}

function compileResponseFromRow(
  row: LocalRuleRow,
  tenantId: string,
  operation: string,
): FilterCompileResponse {
  const stored = parseStoredRule(row, tenantId, operation);
  const compilation = filterCompilationSchema.safeParse({
    plan: stored.rule.plan,
    supportedPredicates: stored.supportedPredicates,
    unsupportedClauses: stored.unsupportedClauses,
  });
  if (!compilation.success) {
    throw storeFailure("unavailable", operation, { cause: compilation.error });
  }
  return {
    rule: stored.rule,
    supportedPredicates: compilation.data.supportedPredicates,
    unsupportedClauses: compilation.data.unsupportedClauses,
  };
}

function isUniqueConstraint(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/iu.test(message);
}

/**
 * Compiles and appends one revision for this profile.
 *
 * Mirrors `create_filter_rule_revision` and `/api/filters/compile`: the request is validated, the
 * plan is compiled from the intent against the profile's active categories, edits must present the
 * current version, and a repeated creation key with the same content returns what was stored while
 * the same key with different content is a conflict.
 */
export async function saveLocalFilterRule(
  database: LocalStore,
  tenantId: string,
  request: FilterCompileRequest,
  now: () => string = () => new Date().toISOString(),
): Promise<FilterCompileResponse> {
  const operation = "saveLocalFilterRule";
  const parsedRequest = filterCompileRequestSchema.safeParse(request);
  if (!parsedRequest.success) {
    throw storeFailure("invalid", operation, {
      apiCode: "invalid_filter_intent",
      cause: parsedRequest.error,
    });
  }
  const input = parsedRequest.data;

  try {
    await ensureBuiltInCategories(database, tenantId);

    const categoryRows = await database.getAllAsync<{ name: string; slug: string }>(
      `SELECT slug, name
         FROM categories
        WHERE tenant_id = ? AND archived_at IS NULL
        ORDER BY sort_order ASC, id ASC`,
      [tenantId],
    );
    const categories = [];
    for (const row of categoryRows) {
      const category = filterCompilerCategorySchema.safeParse(row);
      if (!category.success) {
        throw storeFailure("unavailable", operation, { cause: category.error });
      }
      categories.push(category.data);
    }

    if (input.categoryId !== null && input.categoryId !== undefined) {
      const category = await database.getFirstAsync<{
        archived_at: string | null;
        id: string;
      }>("SELECT id, archived_at FROM categories WHERE tenant_id = ? AND id = ?", [
        tenantId,
        input.categoryId,
      ]);
      if (category === null) {
        throw storeFailure("unavailable", operation);
      }
      if (category.archived_at !== null) {
        // An archived category still belongs to the rule already filing into it, so that rule can
        // be paused, resumed or renamed. It cannot be chosen for a new rule or as a changed target.
        const current =
          input.seriesId === undefined
            ? null
            : await database.getFirstAsync<{ category_id: string | null }>(
                `SELECT category_id
                   FROM filter_rules
                  WHERE tenant_id = ? AND series_id = ?
                  ORDER BY version DESC
                  LIMIT 1`,
                [tenantId, input.seriesId],
              );
        if (current === null || current === undefined || current.category_id !== input.categoryId) {
          throw storeFailure("unavailable", operation);
        }
      }
    }

    let compilation;
    try {
      compilation = compileFilterPlan(input.intent, categories);
    } catch (error: unknown) {
      throw storeFailure("invalid", operation, {
        apiCode: "invalid_filter_intent",
        cause: error,
      });
    }
    const enabled = input.enabled ?? true;
    const categoryId = input.categoryId ?? null;

    if (input.creationKey !== undefined) {
      const existing = await database.getFirstAsync<LocalRuleRow>(
        `SELECT ${RULE_COLUMNS}, supported_predicates, unsupported_clauses
           FROM filter_rules
          WHERE tenant_id = ? AND creation_key = ?`,
        [tenantId, input.creationKey],
      );
      if (existing !== null) {
        const sameRule =
          existing.name === input.name &&
          existing.intent === input.intent &&
          (existing.category_id ?? null) === categoryId &&
          (existing.enabled === 1) === enabled;
        if (!sameRule) {
          throw storeFailure("conflict", operation, {
            apiCode: "filter_revision_conflict",
          });
        }
        return compileResponseFromRow(existing, tenantId, operation);
      }
    }

    let seriesId: string;
    let version: number;
    let previous: FilterRuleVersion | undefined;
    if (input.seriesId !== undefined) {
      if (input.expectedVersion === undefined || input.expectedVersion <= 0) {
        throw storeFailure("invalid", operation, {
          apiCode: "invalid_filter_intent",
        });
      }
      const currentRow = await database.getFirstAsync<LocalRuleRow>(
        `SELECT ${RULE_COLUMNS}
           FROM filter_rules
          WHERE tenant_id = ? AND series_id = ?
          ORDER BY version DESC
          LIMIT 1`,
        [tenantId, input.seriesId],
      );
      if (currentRow === null || currentRow === undefined) {
        throw storeFailure("unavailable", operation);
      }
      if (currentRow.version !== input.expectedVersion) {
        throw storeFailure("conflict", operation, {
          apiCode: "filter_revision_conflict",
        });
      }
      previous = parseStoredRule(currentRow, tenantId, operation).rule;
      seriesId = input.seriesId;
      version = currentRow.version + 1;
    } else {
      if (input.expectedVersion !== undefined) {
        throw storeFailure("invalid", operation, {
          apiCode: "invalid_filter_intent",
        });
      }
      seriesId = randomUUID();
      version = 1;
    }

    const id = randomUUID();
    const createdAt = now();
    const supportedPredicates = compilation.supportedPredicates;
    const unsupportedClauses = compilation.unsupportedClauses;
    // A revision with the same plan asks the model the same question: carry settled answers,
    // including below-threshold answers, to the new rule id so pause, enable and rename do not
    // re-ask or send anything. An edited plan copies nothing, and a failed undecided attempt stays
    // an attempt rather than becoming an answer.
    const copyPreviousDecisions =
      previous !== undefined && JSON.stringify(previous.plan) === JSON.stringify(compilation.plan);

    await withExclusiveTransaction(database, async (transaction) => {
      await transaction.runAsync(
        `INSERT INTO filter_rules (
           tenant_id, id, series_id, version, name, intent, plan, enabled, category_id,
           compiler_version, created_at, profile_id, supported_predicates, unsupported_clauses,
           creation_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          tenantId,
          id,
          seriesId,
          version,
          input.name,
          input.intent,
          JSON.stringify(compilation.plan),
          enabled ? 1 : 0,
          categoryId,
          compilation.plan.compilerVersion,
          createdAt,
          tenantId,
          JSON.stringify(supportedPredicates),
          JSON.stringify(unsupportedClauses),
          input.creationKey ?? null,
        ],
      );
      if (copyPreviousDecisions && previous !== undefined) {
        await transaction.runAsync(
          `INSERT OR IGNORE INTO semantic_decisions (
             tenant_id, source_item_id, filter_rule_id, decision, model, updated_at, profile_id,
             not_sure, confidence
           )
           SELECT tenant_id, source_item_id, ?, decision, model, updated_at, profile_id,
                  not_sure, confidence
             FROM semantic_decisions
            WHERE tenant_id = ?
              AND filter_rule_id = ?
              AND (decision IN ('match', 'no-match') OR not_sure = 1)`,
          [id, tenantId, previous.id],
        );
      }
    });

    const rule: FilterRuleVersion = {
      id,
      userId: tenantId,
      seriesId,
      name: input.name,
      intent: input.intent,
      plan: compilation.plan,
      version,
      enabled,
      ...(categoryId === null ? {} : { categoryId }),
      createdAt,
    };
    return { rule, supportedPredicates, unsupportedClauses };
  } catch (error: unknown) {
    if (error instanceof FilterRuleStoreError) throw error;
    if (isUniqueConstraint(error)) {
      throw storeFailure("conflict", operation, {
        apiCode: "filter_revision_conflict",
        cause: error,
      });
    }
    throw storeFailure("unavailable", operation, { cause: error });
  }
}

/**
 * Deletes every revision of one rule series, its saved model answers and its waiting rows in one
 * transaction.
 *
 * Classifications already made stay where they are: a message already filed keeps its category.
 * Disclosures stay too, because they record what actually left the phone. The series id is kept as
 * a tombstone so the one-time account import cannot restore the hosted copy of a deleted rule.
 * Since the rule is gone from the active list, filing and quieting stop for it as they do when it
 * is paused.
 */
export async function deleteLocalFilterRule(
  database: LocalStore,
  tenantId: string,
  seriesId: string,
  now: () => string = () => new Date().toISOString(),
): Promise<void> {
  const operation = "deleteLocalFilterRule";
  if (seriesId.trim().length === 0) {
    throw storeFailure("invalid", operation, { apiCode: "invalid_filter_intent" });
  }
  try {
    await withExclusiveTransaction(database, async (transaction) => {
      const seriesRuleIds = "SELECT id FROM filter_rules WHERE tenant_id = ? AND series_id = ?";
      for (const table of ["semantic_decisions", "filing_waiting", "filing_pending"]) {
        await transaction.runAsync(
          `DELETE FROM ${table}
            WHERE tenant_id = ?
              AND filter_rule_id IN (${seriesRuleIds})`,
          [tenantId, tenantId, seriesId],
        );
      }
      await transaction.runAsync("DELETE FROM filter_rules WHERE tenant_id = ? AND series_id = ?", [
        tenantId,
        seriesId,
      ]);
      await transaction.runAsync(
        `INSERT INTO deleted_filter_series (tenant_id, series_id, deleted_at, profile_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, series_id) DO UPDATE SET
           deleted_at = excluded.deleted_at,
           profile_id = excluded.profile_id`,
        [tenantId, seriesId, now(), tenantId],
      );
    });
  } catch (error: unknown) {
    if (error instanceof FilterRuleStoreError) throw error;
    throw storeFailure("unavailable", operation, { cause: error });
  }
}
