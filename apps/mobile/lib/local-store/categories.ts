import {
  categoryCreateRequestSchema,
  categorySchema,
  categoryUpdateRequestSchema,
  type Category,
  type CategoryCreateRequest,
  type CategoryUpdateRequest,
} from "@relay/contracts";
import { normalizeCategoryName } from "@relay/domain";
import { randomUUID } from "expo-crypto";

import { CategoryError, type CategoryFailure } from "../category-errors";
import { logMobileError } from "../observability";

import type { LocalStore } from "./database";
import { withExclusiveTransaction } from "./transaction";

/**
 * Categories on the phone.
 *
 * The local table is the only home for categories once this module is wired in: create, edit,
 * reorder, archive and delete all work with no session. The SQLite triggers in migration v5 carry
 * the invariants the server enforced: built-in categories are read-only, names and slugs are unique
 * per profile, and deleting a custom category moves its classifications to Unfiled and clears any
 * rule target in the same transaction.
 */

export type BuiltInCategory = {
  name: string;
  quietByDefault: boolean;
  slug: string;
  sortOrder: number;
};

/** The ten built-in categories seeded for every profile, matching `public.handle_new_user`. */
export const BUILT_IN_CATEGORIES: readonly BuiltInCategory[] = [
  { name: "Transactions", quietByDefault: false, slug: "transaction", sortOrder: 0 },
  { name: "Tasks", quietByDefault: false, slug: "task", sortOrder: 1 },
  { name: "Events", quietByDefault: false, slug: "event", sortOrder: 2 },
  { name: "Reminders", quietByDefault: false, slug: "reminder", sortOrder: 3 },
  { name: "Deliveries", quietByDefault: false, slug: "delivery", sortOrder: 4 },
  { name: "Travel", quietByDefault: false, slug: "travel", sortOrder: 5 },
  { name: "Security", quietByDefault: false, slug: "security", sortOrder: 6 },
  { name: "Communication", quietByDefault: false, slug: "communication", sortOrder: 7 },
  { name: "Promotions", quietByDefault: true, slug: "promotion", sortOrder: 8 },
  { name: "Other", quietByDefault: false, slug: "other", sortOrder: 9 },
];

type LocalCategoryRow = {
  archived_at: string | null;
  description: string | null;
  id: string;
  is_system: number;
  name: string;
  normalized_name: string;
  quiet_by_default: number;
  slug: string;
  sort_order: number;
};

const CATEGORY_COLUMNS =
  "id, slug, name, description, normalized_name, is_system, quiet_by_default, sort_order, archived_at";

function failureReason(error: unknown): CategoryFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed: categories\./iu.test(message)) return "duplicate-name";
  if (message.includes("protected-system-category")) return "protected-system-category";
  return "unavailable";
}

function categoryFailure(
  reason: CategoryFailure,
  operation: string,
  cause?: unknown,
): CategoryError {
  const normalized = new CategoryError(reason, cause, operation, "expo-sqlite");
  logMobileError("database.category_operation_failed", normalized, {
    code: normalized.code,
    integration: "expo-sqlite",
    operation,
  });
  return normalized;
}

function rowToCategory(row: LocalCategoryRow, operation: string): Category {
  try {
    return categorySchema.parse({
      id: row.id,
      slug: row.slug,
      name: row.name,
      ...(row.description === null ? {} : { description: row.description }),
      isSystem: row.is_system === 1,
      quietByDefault: row.quiet_by_default === 1,
      sortOrder: row.sort_order,
      ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
    });
  } catch (error: unknown) {
    throw categoryFailure("unavailable", operation, error);
  }
}

function parseRequest<T>(
  parse: {
    safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown };
  },
  request: unknown,
  operation: string,
): T {
  const parsed = parse.safeParse(request);
  if (!parsed.success) throw categoryFailure("unavailable", operation, parsed.error);
  return parsed.data;
}

/**
 * Adds any missing built-in categories for a profile.
 *
 * Called by every read and write so the ten built-ins exist on a fresh profile and come back after
 * Delete all data clears the profile's rows. Idempotent: existing rows, including imported server
 * categories matched by slug, are left alone.
 */
export async function ensureBuiltInCategories(
  database: LocalStore,
  tenantId: string,
): Promise<void> {
  try {
    const existingRows = await database.getAllAsync<{ slug: string }>(
      "SELECT slug FROM categories WHERE tenant_id = ? AND is_system = 1",
      [tenantId],
    );
    const existing = new Set(existingRows.map((row) => row.slug));
    const missing = BUILT_IN_CATEGORIES.filter((category) => !existing.has(category.slug));
    if (missing.length === 0) return;

    await withExclusiveTransaction(database, async (transaction) => {
      for (const category of missing) {
        await transaction.runAsync(
          `INSERT OR IGNORE INTO categories
             (tenant_id, id, slug, name, normalized_name, description, is_system,
              quiet_by_default, sort_order, archived_at, profile_id)
           VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?, NULL, ?)`,
          [
            tenantId,
            randomUUID(),
            category.slug,
            category.name,
            normalizeCategoryName(category.name),
            category.quietByDefault ? 1 : 0,
            category.sortOrder,
            tenantId,
          ],
        );
      }
    });
  } catch (error: unknown) {
    throw categoryFailure(failureReason(error), "ensureBuiltInCategories", error);
  }
}

/**
 * Every category for one profile, active custom first and built-ins last.
 *
 * Ordering is part of the screen contract: custom categories (active, then archived when requested)
 * come before the fixed built-in set, and each group keeps `sort_order` with id as a stable tiebreak.
 */
export async function listLocalCategories(
  database: LocalStore,
  tenantId: string,
  options: { includeArchived?: boolean } = {},
): Promise<Category[]> {
  await ensureBuiltInCategories(database, tenantId);
  try {
    const archivedClause = options.includeArchived === true ? "" : " AND archived_at IS NULL";
    const rows = await database.getAllAsync<LocalCategoryRow>(
      `SELECT ${CATEGORY_COLUMNS}
         FROM categories
        WHERE tenant_id = ?${archivedClause}
        ORDER BY is_system ASC,
                 CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END ASC,
                 sort_order ASC,
                 id ASC`,
      [tenantId],
    );
    return rows.map((row) => rowToCategory(row, "listLocalCategories"));
  } catch (error: unknown) {
    if (error instanceof CategoryError) throw error;
    throw categoryFailure(failureReason(error), "listLocalCategories", error);
  }
}

export async function createLocalCategory(
  database: LocalStore,
  tenantId: string,
  request: CategoryCreateRequest,
): Promise<Category> {
  const input = parseRequest(categoryCreateRequestSchema, request, "createLocalCategory");
  await ensureBuiltInCategories(database, tenantId);

  try {
    let sortOrder = input.sortOrder;
    if (sortOrder === undefined) {
      const orderRow = await database.getFirstAsync<{ next: number }>(
        `SELECT COALESCE(MAX(sort_order) + 1, 0) AS next
           FROM categories
          WHERE tenant_id = ? AND is_system = 0`,
        [tenantId],
      );
      sortOrder = Number(orderRow?.next ?? 0);
    }

    const id = randomUUID();
    const normalizedName = normalizeCategoryName(input.name);
    const row: LocalCategoryRow = {
      archived_at: null,
      description: input.description ?? null,
      id,
      is_system: 0,
      name: input.name,
      normalized_name: normalizedName,
      quiet_by_default: input.quietByDefault === true ? 1 : 0,
      slug: input.slug,
      sort_order: sortOrder,
    };

    await database.runAsync(
      `INSERT INTO categories
         (tenant_id, id, slug, name, normalized_name, description, is_system,
          quiet_by_default, sort_order, archived_at, profile_id)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?)`,
      [
        tenantId,
        row.id,
        row.slug,
        row.name,
        row.normalized_name,
        row.description,
        row.quiet_by_default,
        row.sort_order,
        tenantId,
      ],
    );
    return rowToCategory(row, "createLocalCategory");
  } catch (error: unknown) {
    if (error instanceof CategoryError) throw error;
    throw categoryFailure(failureReason(error), "createLocalCategory", error);
  }
}

export async function updateLocalCategory(
  database: LocalStore,
  tenantId: string,
  id: string,
  request: CategoryUpdateRequest,
  now: () => string = () => new Date().toISOString(),
): Promise<Category> {
  const input = parseRequest(categoryUpdateRequestSchema, request, "updateLocalCategory");
  await ensureBuiltInCategories(database, tenantId);

  try {
    const current = await database.getFirstAsync<LocalCategoryRow>(
      `SELECT ${CATEGORY_COLUMNS}
         FROM categories
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, id],
    );
    if (current === null) throw categoryFailure("unavailable", "updateLocalCategory");
    if (current.is_system === 1) {
      throw categoryFailure("protected-system-category", "updateLocalCategory");
    }

    const next: LocalCategoryRow = {
      ...current,
      archived_at:
        input.archived === undefined ? current.archived_at : input.archived ? now() : null,
      description: input.description === undefined ? current.description : input.description,
      name: input.name ?? current.name,
      normalized_name:
        input.name === undefined ? current.normalized_name : normalizeCategoryName(input.name),
      quiet_by_default:
        input.quietByDefault === undefined
          ? current.quiet_by_default
          : input.quietByDefault
            ? 1
            : 0,
      sort_order: input.sortOrder ?? current.sort_order,
    };

    const restored = current.archived_at !== null && next.archived_at === null;
    await withExclusiveTransaction(database, async (transaction) => {
      await transaction.runAsync(
        `UPDATE categories
            SET name = ?, normalized_name = ?, description = ?, quiet_by_default = ?,
                sort_order = ?, archived_at = ?
          WHERE tenant_id = ? AND id = ?`,
        [
          next.name,
          next.normalized_name,
          next.description,
          next.quiet_by_default,
          next.sort_order,
          next.archived_at,
          tenantId,
          id,
        ],
      );
      if (restored) {
        // Messages that matched this category while it was archived went to Unfiled and were
        // marked as evaluated under the unchanged rules key. Restoring drops only those marks,
        // for this profile and this category's rules, so the next pass files them normally; a
        // capture filed elsewhere or by another rule keeps its mark and stays untouched.
        await transaction.runAsync(
          `DELETE FROM filing_marks
            WHERE tenant_id = ?
              AND profile_id = ?
              AND EXISTS (
                SELECT 1
                  FROM classifications current_classification
                  JOIN filter_rules fr
                    ON fr.tenant_id = current_classification.tenant_id
                   AND fr.id = current_classification.filter_rule_id
                 WHERE current_classification.tenant_id = filing_marks.tenant_id
                   AND current_classification.source_item_id = filing_marks.source_item_id
                   AND current_classification.superseded_at IS NULL
                   AND current_classification.category_id IS NULL
                   AND fr.category_id = ?
              )`,
          [tenantId, tenantId, id],
        );
      }
    });
    return rowToCategory(next, "updateLocalCategory");
  } catch (error: unknown) {
    if (error instanceof CategoryError) throw error;
    throw categoryFailure(failureReason(error), "updateLocalCategory", error);
  }
}

/**
 * Rewrites the order of custom categories in one transaction.
 *
 * Built-ins are read-only and keep their seeded order; passing one is refused. Every id must belong
 * to the profile, so a stale screen cannot reorder someone else's row.
 */
export async function reorderLocalCategories(
  database: LocalStore,
  tenantId: string,
  orderedIds: readonly string[],
): Promise<void> {
  await ensureBuiltInCategories(database, tenantId);
  if (orderedIds.length === 0) return;

  try {
    if (new Set(orderedIds).size !== orderedIds.length) {
      throw categoryFailure("unavailable", "reorderLocalCategories");
    }

    const rows = await database.getAllAsync<{ id: string; is_system: number }>(
      "SELECT id, is_system FROM categories WHERE tenant_id = ?",
      [tenantId],
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of orderedIds) {
      const row = byId.get(id);
      if (row === undefined) throw categoryFailure("unavailable", "reorderLocalCategories");
      if (row.is_system === 1) {
        throw categoryFailure("protected-system-category", "reorderLocalCategories");
      }
    }

    await withExclusiveTransaction(database, async (transaction) => {
      for (const [index, id] of orderedIds.entries()) {
        await transaction.runAsync(
          "UPDATE categories SET sort_order = ? WHERE tenant_id = ? AND id = ?",
          [index, tenantId, id],
        );
      }
    });
  } catch (error: unknown) {
    if (error instanceof CategoryError) throw error;
    throw categoryFailure(failureReason(error), "reorderLocalCategories", error);
  }
}

/**
 * Deletes a custom category.
 *
 * Built-ins cannot be deleted. A category that is in use is not refused: the schema's delete trigger
 * moves its classifications to Unfiled and clears `filter_rules.category_id` in the same
 * transaction, so history keeps existing without a dangling category reference.
 */
export async function deleteLocalCategory(
  database: LocalStore,
  tenantId: string,
  id: string,
): Promise<void> {
  await ensureBuiltInCategories(database, tenantId);
  try {
    const current = await database.getFirstAsync<{ is_system: number }>(
      "SELECT is_system FROM categories WHERE tenant_id = ? AND id = ?",
      [tenantId, id],
    );
    if (current === null) throw categoryFailure("unavailable", "deleteLocalCategory");
    if (current.is_system === 1) {
      throw categoryFailure("protected-system-category", "deleteLocalCategory");
    }

    await withExclusiveTransaction(database, async (transaction) => {
      await transaction.runAsync("DELETE FROM categories WHERE tenant_id = ? AND id = ?", [
        tenantId,
        id,
      ]);
    });
  } catch (error: unknown) {
    if (error instanceof CategoryError) throw error;
    throw categoryFailure(failureReason(error), "deleteLocalCategory", error);
  }
}
