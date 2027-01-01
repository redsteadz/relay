import { normalizeCategoryName } from "@relay/domain";

import { ensureBuiltInCategories } from "./categories";
import type { LocalStore } from "./database";

/**
 * The one-time copy of an account's categories, rules and current filing onto the phone.
 *
 * Imported rows keep their server ids. A built-in or custom category that already exists locally is
 * kept as it is and the server id is mapped onto the local row, so classifications and rules that
 * point at the old id are rewritten through the map instead of dangling. Existing local rows win on
 * a retry, and every write is insert-if-missing, so an interrupted import can run again from the
 * beginning without duplicating anything or overwriting a local edit.
 */

export const ACCOUNT_IMPORT_KIND = "account";

export type ImportedCategory = {
  archivedAt: string | null;
  description: string | null;
  id: string;
  isSystem: boolean;
  name: string;
  quietByDefault: boolean;
  slug: string;
  sortOrder: number;
};

export type ImportedRule = {
  categoryId: string | null;
  compilerVersion: number;
  createdAt: string;
  creationKey: string | null;
  enabled: boolean;
  id: string;
  intent: string;
  name: string;
  plan: unknown;
  seriesId: string;
  supportedPredicates: unknown;
  unsupportedClauses: unknown;
  version: number;
};

export type ImportedClassification = {
  categoryId: string | null;
  confidence: number | null;
  createdAt: string;
  filterRuleId: string | null;
  id: string;
  method: "deterministic" | "manual" | "semantic";
  model: string | null;
  origin: "device" | "server";
  rationale: string | null;
  sourceItemId: string;
};

export async function isLocalImportComplete(
  database: LocalStore,
  tenantId: string,
  kind: string,
): Promise<boolean> {
  const row = await database.getFirstAsync<{ kind: string }>(
    "SELECT kind FROM local_imports WHERE tenant_id = ? AND kind = ?",
    [tenantId, kind],
  );
  return row !== null;
}

export async function completeLocalImport(
  database: LocalStore,
  tenantId: string,
  kind: string,
  now = new Date().toISOString(),
): Promise<void> {
  await database.runAsync(
    `INSERT INTO local_imports (tenant_id, kind, completed_at, profile_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (tenant_id, kind) DO UPDATE SET
       completed_at = excluded.completed_at,
       profile_id = excluded.profile_id`,
    [tenantId, kind, now, tenantId],
  );
}

type LocalCategoryIdRow = {
  id: string;
  normalized_name: string;
  slug: string;
};

/**
 * Imports one batch of server categories and returns the server-to-local id map.
 *
 * The map includes every server category in the batch, whether it was inserted with its server id
 * or matched to an existing local row by id, slug or normalized name.
 */
export async function importLocalCategories(
  database: LocalStore,
  tenantId: string,
  categories: readonly ImportedCategory[],
): Promise<Map<string, string>> {
  await ensureBuiltInCategories(database, tenantId);
  const idMap = new Map<string, string>();
  if (categories.length === 0) return idMap;

  const existing = await database.getAllAsync<LocalCategoryIdRow>(
    "SELECT id, slug, normalized_name FROM categories WHERE tenant_id = ?",
    [tenantId],
  );
  const byId = new Map(existing.map((row) => [row.id, row]));
  const bySlug = new Map(existing.map((row) => [row.slug, row]));
  const byName = new Map(existing.map((row) => [row.normalized_name, row]));

  for (const category of categories) {
    const normalizedName = normalizeCategoryName(category.name);
    const matched =
      byId.get(category.id) ?? bySlug.get(category.slug) ?? byName.get(normalizedName);
    if (matched !== undefined) {
      idMap.set(category.id, matched.id);
      continue;
    }

    await database.runAsync(
      `INSERT INTO categories
         (tenant_id, id, slug, name, normalized_name, description, is_system,
          quiet_by_default, sort_order, archived_at, profile_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenantId,
        category.id,
        category.slug,
        category.name,
        normalizedName,
        category.description,
        category.isSystem ? 1 : 0,
        category.quietByDefault ? 1 : 0,
        category.sortOrder,
        category.archivedAt,
        tenantId,
      ],
    );
    const inserted = { id: category.id, slug: category.slug, normalized_name: normalizedName };
    byId.set(category.id, inserted);
    bySlug.set(category.slug, inserted);
    byName.set(normalizedName, inserted);
    idMap.set(category.id, category.id);
  }
  return idMap;
}

type LocalRuleIdentityRow = {
  creation_key: string | null;
  id: string;
  series_id: string;
  version: number;
};

export async function importLocalFilterRules(
  database: LocalStore,
  tenantId: string,
  rules: readonly ImportedRule[],
  categoryIdMap: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const idMap = new Map<string, string>();
  if (rules.length === 0) return idMap;

  const existing = await database.getAllAsync<LocalRuleIdentityRow>(
    "SELECT id, series_id, version, creation_key FROM filter_rules WHERE tenant_id = ?",
    [tenantId],
  );
  const deleted = new Set(
    (
      await database.getAllAsync<{ series_id: string }>(
        "SELECT series_id FROM deleted_filter_series WHERE tenant_id = ?",
        [tenantId],
      )
    ).map((row) => row.series_id),
  );
  const byId = new Set(existing.map((row) => row.id));
  const byRevision = new Map(
    existing.map((row) => [`${row.series_id}\u0000${String(row.version)}`, row.id]),
  );
  const byCreationKey = new Map(
    existing
      .filter(
        (row): row is LocalRuleIdentityRow & { creation_key: string } => row.creation_key !== null,
      )
      .map((row) => [row.creation_key, row.id]),
  );

  for (const rule of rules) {
    if (deleted.has(rule.seriesId)) continue;
    const revisionKey = `${rule.seriesId}\u0000${String(rule.version)}`;
    const matched =
      (byId.has(rule.id) ? rule.id : undefined) ??
      byRevision.get(revisionKey) ??
      (rule.creationKey === null ? undefined : byCreationKey.get(rule.creationKey));
    if (matched !== undefined) {
      idMap.set(rule.id, matched);
      continue;
    }

    const categoryId =
      rule.categoryId === null ? null : (categoryIdMap.get(rule.categoryId) ?? null);
    await database.runAsync(
      `INSERT INTO filter_rules
         (tenant_id, id, series_id, version, name, intent, plan, enabled, category_id,
          compiler_version, created_at, profile_id, supported_predicates, unsupported_clauses,
          creation_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenantId,
        rule.id,
        rule.seriesId,
        rule.version,
        rule.name,
        rule.intent,
        JSON.stringify(rule.plan),
        rule.enabled ? 1 : 0,
        categoryId,
        rule.compilerVersion,
        rule.createdAt,
        tenantId,
        JSON.stringify(rule.supportedPredicates),
        JSON.stringify(rule.unsupportedClauses),
        rule.creationKey,
      ],
    );
    byId.add(rule.id);
    byRevision.set(revisionKey, rule.id);
    if (rule.creationKey !== null) byCreationKey.set(rule.creationKey, rule.id);
    idMap.set(rule.id, rule.id);
  }
  return idMap;
}

/**
 * Imports the current classification per capture.
 *
 * A capture that already has a current local classification is left alone: the partial unique
 * index would refuse a second current row, and an existing local answer wins over the server copy.
 * Superseded server history is deliberately not copied.
 */
export async function importLocalClassifications(
  database: LocalStore,
  tenantId: string,
  classifications: readonly ImportedClassification[],
  categoryIdMap: ReadonlyMap<string, string>,
  ruleIdMap: ReadonlyMap<string, string>,
): Promise<void> {
  for (const classification of classifications) {
    const categoryId =
      classification.categoryId === null
        ? null
        : (categoryIdMap.get(classification.categoryId) ?? null);
    const filterRuleId =
      classification.filterRuleId === null
        ? null
        : (ruleIdMap.get(classification.filterRuleId) ?? classification.filterRuleId);
    await database.runAsync(
      `INSERT OR IGNORE INTO classifications
         (tenant_id, id, source_item_id, category_id, method, confidence, rationale, model,
          origin, filter_rule_id, superseded_at, created_at, profile_id, archive_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      [
        tenantId,
        classification.id,
        classification.sourceItemId,
        categoryId,
        classification.method,
        classification.confidence,
        classification.rationale,
        classification.model,
        classification.origin,
        filterRuleId,
        classification.createdAt,
        tenantId,
        classification.sourceItemId,
      ],
    );
  }
}
