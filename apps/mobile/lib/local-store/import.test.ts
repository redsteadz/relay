import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/lib/observability", () => ({ logMobileError: vi.fn() }));
vi.mock("./driver", () => ({ openSqliteDatabase: () => Promise.reject(new Error("unused")) }));
vi.mock("expo-crypto", () => {
  let counter = 0;
  return {
    randomUUID: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
    },
  };
});

const { createLocalCategory, listLocalCategories } = await import("./categories");
const { deleteLocalFilterRule, listLocalFilterRevisions, saveLocalFilterRule } =
  await import("./filterRules");
const {
  ACCOUNT_IMPORT_KIND,
  completeLocalImport,
  importLocalCategories,
  importLocalClassifications,
  importLocalFilterRules,
  isLocalImportComplete,
} = await import("./import");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./node-sqlite");

const sqlite = await loadNodeSqlite();
const TENANT = "638ce145-a77d-4c32-b798-cb398e881fc9";
const CREATED_AT = "2027-01-01T10:00:00.000Z";

const SERVER_TRANSACTION = "10000000-0000-4000-8000-000000000001";
const SERVER_WORK = "10000000-0000-4000-8000-000000000002";
const SERVER_OLD = "10000000-0000-4000-8000-000000000003";
const SERVER_RULE_TRANSACTION = "20000000-0000-4000-8000-000000000001";
const SERVER_RULE_WORK = "20000000-0000-4000-8000-000000000002";
const SERVER_SERIES_1 = "30000000-0000-4000-8000-000000000001";
const SERVER_SERIES_2 = "30000000-0000-4000-8000-000000000002";

function localStoreDouble() {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  return nodeSqliteLocalStore(sqlite);
}

function plan(intent: string) {
  return {
    compilerVersion: 1,
    deterministic: { field: "sender", operator: "contains", value: "bank" },
    intent,
    schemaVersion: 1,
  };
}

describe.skipIf(sqlite === undefined)("local account import", () => {
  it("keeps existing local categories, maps server ids and imports archived categories", async () => {
    const { close, store } = localStoreDouble();
    try {
      const localWork = await createLocalCategory(store, TENANT, {
        slug: "work",
        name: "Work",
      });

      const map = await importLocalCategories(store, TENANT, [
        {
          archivedAt: null,
          description: null,
          id: SERVER_TRANSACTION,
          isSystem: true,
          name: "Transactions",
          quietByDefault: false,
          slug: "transaction",
          sortOrder: 0,
        },
        {
          archivedAt: null,
          description: "Server work",
          id: SERVER_WORK,
          isSystem: false,
          name: "Server Work",
          quietByDefault: false,
          slug: "work",
          sortOrder: 0,
        },
        {
          archivedAt: "2026-12-01T00:00:00.000Z",
          description: "Old notes",
          id: SERVER_OLD,
          isSystem: false,
          name: "Old",
          quietByDefault: true,
          slug: "old",
          sortOrder: 1,
        },
      ]);

      const all = await listLocalCategories(store, TENANT, { includeArchived: true });
      expect(all).toHaveLength(12);
      expect(all.filter((category) => category.isSystem)).toHaveLength(10);
      const transaction = all.find((category) => category.slug === "transaction");
      expect(transaction).toBeDefined();
      expect(map.get(SERVER_TRANSACTION)).toBe(transaction?.id);
      expect(map.get(SERVER_WORK)).toBe(localWork.id);
      expect(map.get(SERVER_OLD)).toBe(SERVER_OLD);
      expect(all.find((category) => category.id === localWork.id)?.name).toBe("Work");
      expect(all.find((category) => category.id === SERVER_OLD)).toMatchObject({
        archivedAt: "2026-12-01T00:00:00.000Z",
        quietByDefault: true,
        sortOrder: 1,
      });

      const again = await importLocalCategories(store, TENANT, [
        {
          archivedAt: null,
          description: null,
          id: SERVER_TRANSACTION,
          isSystem: true,
          name: "Transactions",
          quietByDefault: false,
          slug: "transaction",
          sortOrder: 0,
        },
      ]);
      expect(again.get(SERVER_TRANSACTION)).toBe(transaction?.id);
      expect(await listLocalCategories(store, TENANT, { includeArchived: true })).toHaveLength(12);
    } finally {
      close();
    }
  });

  it("imports rules with mapped categories, keeps an existing local revision and is idempotent", async () => {
    const { close, store } = localStoreDouble();
    try {
      const categoryMap = await importLocalCategories(store, TENANT, [
        {
          archivedAt: null,
          description: null,
          id: SERVER_TRANSACTION,
          isSystem: true,
          name: "Transactions",
          quietByDefault: false,
          slug: "transaction",
          sortOrder: 0,
        },
      ]);
      const localTransaction = categoryMap.get(SERVER_TRANSACTION);
      expect(localTransaction).toBeDefined();
      if (localTransaction === undefined) return;

      // An existing local series revision wins over the server row with the same series/version.
      await store.runAsync(
        `INSERT INTO filter_rules
           (tenant_id, id, series_id, version, name, intent, plan, enabled, category_id,
            compiler_version, created_at, profile_id)
         VALUES (?, '20000000-0000-4000-8000-000000000099', ?, 1, 'Local rule', 'sender contains bank', ?, 1, ?, 1, ?, ?)`,
        [
          TENANT,
          SERVER_SERIES_1,
          JSON.stringify(plan("sender contains bank")),
          localTransaction,
          CREATED_AT,
          TENANT,
        ],
      );

      const rules = [
        {
          categoryId: SERVER_TRANSACTION,
          compilerVersion: 1,
          createdAt: CREATED_AT,
          creationKey: "40000000-0000-4000-8000-000000000001",
          enabled: true,
          id: SERVER_RULE_TRANSACTION,
          intent: "sender contains bank",
          name: "Server transaction rule",
          plan: plan("sender contains bank"),
          seriesId: SERVER_SERIES_1,
          supportedPredicates: [{ field: "sender", operators: ["contains"] }],
          unsupportedClauses: [],
          version: 1,
        },
        {
          categoryId: SERVER_TRANSACTION,
          compilerVersion: 1,
          createdAt: CREATED_AT,
          creationKey: "40000000-0000-4000-8000-000000000002",
          enabled: true,
          id: SERVER_RULE_WORK,
          intent: "sender contains work",
          name: "Server work rule",
          plan: plan("sender contains work"),
          seriesId: SERVER_SERIES_2,
          supportedPredicates: [{ field: "sender", operators: ["contains"] }],
          unsupportedClauses: [],
          version: 1,
        },
      ];

      const ruleMap = await importLocalFilterRules(store, TENANT, rules, categoryMap);
      expect(ruleMap.get(SERVER_RULE_TRANSACTION)).toBe("20000000-0000-4000-8000-000000000099");
      expect(ruleMap.get(SERVER_RULE_WORK)).toBe(SERVER_RULE_WORK);

      const revisions = await listLocalFilterRevisions(store, TENANT);
      expect(revisions).toHaveLength(2);
      expect(
        revisions.find((revision) => revision.id === "20000000-0000-4000-8000-000000000099")?.name,
      ).toBe("Local rule");
      expect(revisions.find((revision) => revision.id === SERVER_RULE_WORK)).toMatchObject({
        categoryId: localTransaction,
        name: "Server work rule",
        version: 1,
      });

      const stored = await store.getFirstAsync<{
        supported_predicates: string;
        unsupported_clauses: string;
      }>(
        "SELECT supported_predicates, unsupported_clauses FROM filter_rules WHERE tenant_id = ? AND id = ?",
        [TENANT, SERVER_RULE_WORK],
      );
      expect(JSON.parse(stored?.supported_predicates ?? "[]")).toEqual([
        { field: "sender", operators: ["contains"] },
      ]);
      expect(JSON.parse(stored?.unsupported_clauses ?? "[]")).toEqual([]);

      const again = await importLocalFilterRules(store, TENANT, rules, categoryMap);
      expect(again).toEqual(ruleMap);
      expect(await listLocalFilterRevisions(store, TENANT)).toHaveLength(2);
    } finally {
      close();
    }
  });

  it("does not import a rule series that was deleted on the phone", async () => {
    const { close, store } = localStoreDouble();
    try {
      const deletedLocal = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Deleted locally", intent: "sender contains deleted" },
        () => CREATED_AT,
      );
      await deleteLocalFilterRule(store, TENANT, deletedLocal.rule.seriesId, () => CREATED_AT);
      const categoryMap = new Map<string, string>();

      const rules = [
        {
          categoryId: null,
          compilerVersion: 1,
          createdAt: CREATED_AT,
          creationKey: "40000000-0000-4000-8000-000000000011",
          enabled: true,
          id: SERVER_RULE_TRANSACTION,
          intent: "sender contains deleted",
          name: "Deleted locally",
          plan: plan("sender contains deleted"),
          seriesId: deletedLocal.rule.seriesId,
          supportedPredicates: [{ field: "sender", operators: ["contains"] }],
          unsupportedClauses: [],
          version: 1,
        },
        {
          categoryId: null,
          compilerVersion: 1,
          createdAt: CREATED_AT,
          creationKey: "40000000-0000-4000-8000-000000000012",
          enabled: true,
          id: SERVER_RULE_WORK,
          intent: "sender contains work",
          name: "Kept on another phone",
          plan: plan("sender contains work"),
          seriesId: SERVER_SERIES_2,
          supportedPredicates: [{ field: "sender", operators: ["contains"] }],
          unsupportedClauses: [],
          version: 1,
        },
      ];

      const ruleMap = await importLocalFilterRules(store, TENANT, rules, categoryMap);
      expect(ruleMap.has(SERVER_RULE_TRANSACTION)).toBe(false);
      expect(ruleMap.get(SERVER_RULE_WORK)).toBe(SERVER_RULE_WORK);
      const revisions = await listLocalFilterRevisions(store, TENANT);
      expect(revisions.map((revision) => revision.id)).toEqual([SERVER_RULE_WORK]);
    } finally {
      close();
    }
  });

  it("imports current classifications with mapped ids without adding a second current row", async () => {
    const { close, store } = localStoreDouble();
    try {
      const categoryMap = await importLocalCategories(store, TENANT, [
        {
          archivedAt: null,
          description: null,
          id: SERVER_TRANSACTION,
          isSystem: true,
          name: "Transactions",
          quietByDefault: false,
          slug: "transaction",
          sortOrder: 0,
        },
      ]);
      const localTransaction = categoryMap.get(SERVER_TRANSACTION);
      const ruleMap = new Map([[SERVER_RULE_TRANSACTION, "20000000-0000-4000-8000-000000000099"]]);

      const classifications = [
        {
          categoryId: SERVER_TRANSACTION,
          confidence: 1,
          createdAt: CREATED_AT,
          filterRuleId: SERVER_RULE_TRANSACTION,
          id: "50000000-0000-4000-8000-000000000001",
          method: "deterministic" as const,
          model: null,
          origin: "server" as const,
          rationale: "Matched sender contains",
          sourceItemId: "60000000-0000-4000-8000-000000000001",
        },
      ];
      await importLocalClassifications(store, TENANT, classifications, categoryMap, ruleMap);

      const rows = await store.getAllAsync<Record<string, unknown>>(
        "SELECT * FROM classifications WHERE tenant_id = ?",
        [TENANT],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        archive_id: "60000000-0000-4000-8000-000000000001",
        category_id: localTransaction,
        filter_rule_id: "20000000-0000-4000-8000-000000000099",
        id: "50000000-0000-4000-8000-000000000001",
        origin: "server",
        profile_id: TENANT,
        superseded_at: null,
      });

      // A second current row for the same capture cannot coexist; the existing one wins.
      await importLocalClassifications(
        store,
        TENANT,
        [
          ...classifications,
          {
            ...classifications[0],
            id: "50000000-0000-4000-8000-000000000002",
          },
        ],
        categoryMap,
        ruleMap,
      );
      expect(
        await store.getAllAsync("SELECT id FROM classifications WHERE tenant_id = ?", [TENANT]),
      ).toHaveLength(1);
    } finally {
      close();
    }
  });

  it("records import completion per profile", async () => {
    const { close, store } = localStoreDouble();
    try {
      expect(await isLocalImportComplete(store, TENANT, ACCOUNT_IMPORT_KIND)).toBe(false);
      await completeLocalImport(store, TENANT, ACCOUNT_IMPORT_KIND, CREATED_AT);
      expect(await isLocalImportComplete(store, TENANT, ACCOUNT_IMPORT_KIND)).toBe(true);
      expect(await isLocalImportComplete(store, "other-profile", ACCOUNT_IMPORT_KIND)).toBe(false);
    } finally {
      close();
    }
  });
});
