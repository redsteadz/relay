/**
 * Copying a signed-in account's categories, rules and current filing onto the phone once.
 *
 * The phone is the home for these rows now. A signed-in install reads what the account holds page
 * by page, writes insert-if-missing into `relay-local.db` and records a `local_imports` marker only
 * after every page succeeds. An interrupted or offline attempt retries on the next foreground; a
 * completed one does no network work on later launches.
 *
 * Server rows are never changed or deleted. Existing local rows win, and superseded classification
 * history stays on the paused server: only the current row per capture is copied.
 */

import {
  canonicalUuidSchema,
  categorySchema,
  filterCompilationSchema,
  filterRuleVersionSchema,
} from "@relay/contracts";
import type { SupabaseClient } from "@supabase/supabase-js";

import { notifyArchiveChanged } from "./archive-change-signal";
import { demoModeEnabled } from "./demo/mode";
import {
  ACCOUNT_IMPORT_KIND,
  completeLocalImport,
  importLocalCategories,
  importLocalClassifications,
  importLocalFilterRules,
  isLocalImportComplete,
  type ImportedCategory,
  type ImportedClassification,
  type ImportedRule,
} from "./local-store/import";
import { localStoreSupported, openLocalStore } from "./local-store/database";

const IMPORT_PAGE_SIZE = 500;

type CategoryRow = {
  archived_at: unknown;
  description: unknown;
  id: unknown;
  is_system: unknown;
  name: unknown;
  quiet_by_default: unknown;
  slug: unknown;
  sort_order: unknown;
};

type RuleRow = {
  category_id: unknown;
  created_at: unknown;
  creation_key: unknown;
  enabled: unknown;
  id: unknown;
  intent: unknown;
  name: unknown;
  plan: unknown;
  series_id: unknown;
  supported_predicates: unknown;
  unsupported_clauses: unknown;
  user_id: unknown;
  version: unknown;
};

type ClassificationRow = {
  category_id: unknown;
  confidence: unknown;
  created_at: unknown;
  filter_rule_id: unknown;
  id: unknown;
  method: unknown;
  model: unknown;
  origin: unknown;
  rationale: unknown;
  source_item_id: unknown;
};

function invalidImportRow(cause?: unknown): Error {
  // Fixed text only: the value that failed validation is source or account data and never belongs
  // in an error that may reach a log.
  return new Error("Imported account row failed contract validation", { cause });
}

function stringField(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw invalidImportRow();
  return value;
}

function parseCategory(row: CategoryRow): ImportedCategory {
  const parsed = categorySchema.safeParse({
    id: row.id,
    slug: row.slug,
    name: row.name,
    ...(row.description === null || row.description === undefined
      ? {}
      : { description: row.description }),
    isSystem: row.is_system === true,
    quietByDefault: row.quiet_by_default === true,
    sortOrder: row.sort_order,
    ...(row.archived_at === null || row.archived_at === undefined
      ? {}
      : { archivedAt: row.archived_at }),
  });
  if (!parsed.success) throw invalidImportRow(parsed.error);
  const category = parsed.data;
  return {
    archivedAt: category.archivedAt ?? null,
    description: category.description ?? null,
    id: category.id,
    isSystem: category.isSystem,
    name: category.name,
    quietByDefault: category.quietByDefault,
    slug: category.slug,
    sortOrder: category.sortOrder,
  };
}

function parseRule(row: RuleRow): ImportedRule {
  const rule = filterRuleVersionSchema.safeParse({
    id: row.id,
    userId: row.user_id,
    seriesId: row.series_id,
    name: row.name,
    intent: row.intent,
    plan: row.plan,
    version: row.version,
    enabled: row.enabled === true,
    ...(row.category_id === null || row.category_id === undefined
      ? {}
      : { categoryId: row.category_id }),
    createdAt: row.created_at,
  });
  if (!rule.success) throw invalidImportRow(rule.error);
  const compilation = filterCompilationSchema.safeParse({
    plan: row.plan,
    supportedPredicates: row.supported_predicates,
    unsupportedClauses: row.unsupported_clauses,
  });
  if (!compilation.success) throw invalidImportRow(compilation.error);

  let creationKey: string | null = null;
  if (row.creation_key !== null && row.creation_key !== undefined) {
    const parsedKey = canonicalUuidSchema.safeParse(row.creation_key);
    if (!parsedKey.success) throw invalidImportRow(parsedKey.error);
    creationKey = parsedKey.data;
  }

  return {
    categoryId: rule.data.categoryId ?? null,
    compilerVersion: rule.data.plan.compilerVersion,
    createdAt: rule.data.createdAt,
    creationKey,
    enabled: rule.data.enabled,
    id: rule.data.id,
    intent: rule.data.intent,
    name: rule.data.name,
    plan: rule.data.plan,
    seriesId: rule.data.seriesId,
    supportedPredicates: compilation.data.supportedPredicates,
    unsupportedClauses: compilation.data.unsupportedClauses,
    version: rule.data.version,
  };
}

function parseClassification(row: ClassificationRow): ImportedClassification {
  const method = row.method;
  if (method !== "deterministic" && method !== "semantic" && method !== "manual") {
    throw invalidImportRow();
  }
  const origin = row.origin;
  if (origin !== "device" && origin !== "server") throw invalidImportRow();

  let confidence: number | null = null;
  if (row.confidence !== null && row.confidence !== undefined) {
    const value = typeof row.confidence === "number" ? row.confidence : Number(row.confidence);
    if (!Number.isFinite(value)) throw invalidImportRow();
    confidence = value;
  }

  return {
    categoryId:
      row.category_id === null || row.category_id === undefined
        ? null
        : stringField(row.category_id),
    confidence,
    createdAt: stringField(row.created_at),
    filterRuleId:
      row.filter_rule_id === null || row.filter_rule_id === undefined
        ? null
        : stringField(row.filter_rule_id),
    id: stringField(row.id),
    method,
    model: row.model === null || row.model === undefined ? null : stringField(row.model),
    origin,
    rationale:
      row.rationale === null || row.rationale === undefined ? null : stringField(row.rationale),
    sourceItemId: stringField(row.source_item_id),
  };
}

async function readPages<T>(
  load: (from: number, to: number) => Promise<{ data: unknown[] | null; error: unknown }>,
  visit: (rows: readonly T[]) => Promise<void>,
  parse: (row: unknown) => T,
): Promise<void> {
  let from = 0;
  while (true) {
    const { data, error } = await load(from, from + IMPORT_PAGE_SIZE - 1);
    if (error !== null) {
      throw error instanceof Error ? error : new Error("Account import page read failed");
    }
    const rows = data ?? [];
    if (rows.length === 0) return;
    await visit(rows.map((row) => parse(row)));
    if (rows.length < IMPORT_PAGE_SIZE) return;
    from += IMPORT_PAGE_SIZE;
  }
}

async function runImport(client: SupabaseClient, tenantId: string): Promise<void> {
  if (demoModeEnabled() || !localStoreSupported()) return;
  const database = await openLocalStore();
  if (await isLocalImportComplete(database, tenantId, ACCOUNT_IMPORT_KIND)) return;

  const categoryIdMap = new Map<string, string>();
  await readPages<ImportedCategory>(
    async (from, to) => {
      const { data, error } = await client
        .from("categories")
        .select("id, slug, name, description, is_system, quiet_by_default, sort_order, archived_at")
        .order("id", { ascending: true })
        .range(from, to);
      return { data: data ?? null, error };
    },
    async (rows) => {
      const pageMap = await importLocalCategories(database, tenantId, rows);
      for (const [serverId, localId] of pageMap) categoryIdMap.set(serverId, localId);
    },
    (row) => parseCategory(row as CategoryRow),
  );

  const ruleIdMap = new Map<string, string>();
  await readPages<ImportedRule>(
    async (from, to) => {
      const { data, error } = await client
        .from("filter_rules")
        .select(
          "id, user_id, series_id, name, intent, plan, version, enabled, category_id, created_at, supported_predicates, unsupported_clauses, creation_key",
        )
        .order("id", { ascending: true })
        .range(from, to);
      return { data: data ?? null, error };
    },
    async (rows) => {
      const pageMap = await importLocalFilterRules(database, tenantId, rows, categoryIdMap);
      for (const [serverId, localId] of pageMap) ruleIdMap.set(serverId, localId);
    },
    (row) => parseRule(row as RuleRow),
  );

  await readPages<ImportedClassification>(
    async (from, to) => {
      const { data, error } = await client
        .from("classifications")
        .select(
          "id, source_item_id, category_id, method, confidence, rationale, model, origin, filter_rule_id, created_at",
        )
        .is("superseded_at", null)
        .order("id", { ascending: true })
        .range(from, to);
      return { data: data ?? null, error };
    },
    async (rows) => {
      await importLocalClassifications(database, tenantId, rows, categoryIdMap, ruleIdMap);
    },
    (row) => parseClassification(row as ClassificationRow),
  );

  await completeLocalImport(database, tenantId, ACCOUNT_IMPORT_KIND);
  notifyArchiveChanged("all");
}

const runningImports = new Map<string, Promise<void>>();

/**
 * Runs the one-time account import for `tenantId` if it has not completed yet.
 *
 * Concurrent callers for the same profile share one attempt. A failure leaves the marker unset so
 * the next foreground retries; the caller logs the rejection at its own boundary.
 */
export function importAccountToLocalIfNeeded(
  client: SupabaseClient,
  tenantId: string,
): Promise<void> {
  const existing = runningImports.get(tenantId);
  if (existing !== undefined) return existing;
  const run = runImport(client, tenantId).finally(() => {
    runningImports.delete(tenantId);
  });
  runningImports.set(tenantId, run);
  return run;
}
