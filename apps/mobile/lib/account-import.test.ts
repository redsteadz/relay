import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const shared = vi.hoisted(() => {
  const state: { notifications: ReturnType<typeof vi.fn>; store: unknown } = {
    notifications: vi.fn(),
    store: undefined,
  };
  return state;
});

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/lib/observability", () => ({ logMobileError: vi.fn() }));
vi.mock("expo-crypto", () => {
  let counter = 0;
  return {
    randomUUID: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
    },
  };
});
vi.mock("./local-store/database", () => ({
  localStoreSupported: () => true,
  openLocalStore: () => Promise.resolve(shared.store),
}));
vi.mock("./demo/mode", () => ({ demoModeEnabled: () => false }));
vi.mock("./archive-change-signal", () => ({
  notifyArchiveChanged: shared.notifications,
}));

const { importAccountToLocalIfNeeded } = await import("./account-import");
const { deleteLocalFilterRule } = await import("./local-store/filterRules");
const { isLocalImportComplete, ACCOUNT_IMPORT_KIND } = await import("./local-store/import");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./local-store/node-sqlite");

const sqlite = await loadNodeSqlite();
const TENANT = "638ce145-a77d-4c32-b798-cb398e881fc9";
const CREATED_AT = "2027-01-01T10:00:00.000Z";
const SERVER_TRANSACTION = "10000000-0000-4000-8000-000000000001";
const SERVER_WORK = "10000000-0000-4000-8000-000000000002";
const SERVER_RULE = "20000000-0000-4000-8000-000000000001";
const SERVER_SERIES = "30000000-0000-4000-8000-000000000001";

type TableRows = {
  categories: unknown[];
  classifications: unknown[];
  filter_rules: unknown[];
};

function serverRows(): TableRows {
  return {
    categories: [
      {
        archived_at: null,
        description: null,
        id: SERVER_TRANSACTION,
        is_system: true,
        name: "Transactions",
        quiet_by_default: false,
        slug: "transaction",
        sort_order: 0,
      },
      {
        archived_at: null,
        description: "Work items",
        id: SERVER_WORK,
        is_system: false,
        name: "Work",
        quiet_by_default: false,
        slug: "work",
        sort_order: 0,
      },
    ],
    filter_rules: [
      {
        category_id: SERVER_TRANSACTION,
        created_at: CREATED_AT,
        creation_key: null,
        enabled: true,
        id: SERVER_RULE,
        intent: "sender contains bank",
        name: "Bank",
        plan: {
          compilerVersion: 1,
          deterministic: { field: "sender", operator: "contains", value: "bank" },
          intent: "sender contains bank",
          schemaVersion: 1,
        },
        series_id: SERVER_SERIES,
        supported_predicates: [{ field: "sender", operators: ["contains"] }],
        unsupported_clauses: [],
        user_id: TENANT,
        version: 1,
      },
    ],
    classifications: [
      {
        category_id: SERVER_TRANSACTION,
        confidence: 1,
        created_at: CREATED_AT,
        filter_rule_id: SERVER_RULE,
        id: "50000000-0000-4000-8000-000000000001",
        method: "deterministic",
        model: null,
        origin: "server",
        rationale: "Matched sender contains",
        source_item_id: "60000000-0000-4000-8000-000000000001",
      },
    ],
  };
}

function fakeClient(
  rows: TableRows,
  calls: { table: string; from: number; to: number }[],
  failTable?: string,
): SupabaseClient {
  return {
    from: (table: keyof TableRows) => {
      let selected = "";
      const builder = {
        is: () => builder,
        order: () => builder,
        range: (from: number, to: number) => {
          calls.push({ from, table, to });
          if (failTable === table) {
            return Promise.resolve({ data: null, error: new Error("synthetic offline failure") });
          }
          return Promise.resolve({
            data: rows[table].slice(from, to + 1),
            error: null,
          });
        },
        select: (columns: string) => {
          selected = columns;
          void selected;
          return builder;
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe.skipIf(sqlite === undefined)("account import", () => {
  it("copies categories, rules and current filing with mapped ids, then skips on later launches", async () => {
    if (sqlite === undefined) return;
    const { close, store } = nodeSqliteLocalStore(sqlite);
    shared.store = store;
    try {
      const calls: { table: string; from: number; to: number }[] = [];
      const client = fakeClient(serverRows(), calls);

      await importAccountToLocalIfNeeded(client, TENANT);

      expect(calls.map((call) => call.table)).toEqual([
        "categories",
        "filter_rules",
        "classifications",
      ]);
      expect(await isLocalImportComplete(store, TENANT, ACCOUNT_IMPORT_KIND)).toBe(true);
      expect(shared.notifications).toHaveBeenCalledWith("all");

      const categories = await store.getAllAsync<{ id: string; slug: string }>(
        "SELECT id, slug FROM categories WHERE tenant_id = ?",
        [TENANT],
      );
      expect(categories).toHaveLength(11);
      const localTransaction = categories.find((category) => category.slug === "transaction");
      expect(localTransaction?.id).not.toBe(SERVER_TRANSACTION);

      const rule = await store.getFirstAsync<{ category_id: string | null }>(
        "SELECT category_id FROM filter_rules WHERE tenant_id = ? AND id = ?",
        [TENANT, SERVER_RULE],
      );
      expect(rule?.category_id).toBe(localTransaction?.id ?? "");

      const classification = await store.getFirstAsync<{
        category_id: string | null;
        filter_rule_id: string | null;
      }>("SELECT category_id, filter_rule_id FROM classifications WHERE tenant_id = ? AND id = ?", [
        TENANT,
        "50000000-0000-4000-8000-000000000001",
      ]);
      expect(classification).toEqual({
        category_id: localTransaction?.id ?? "",
        filter_rule_id: SERVER_RULE,
      });

      shared.notifications.mockClear();
      calls.length = 0;
      await importAccountToLocalIfNeeded(client, TENANT);
      expect(calls).toHaveLength(0);
      expect(shared.notifications).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("does not restore a rule deleted locally when the account import runs again", async () => {
    if (sqlite === undefined) return;
    const { close, store } = nodeSqliteLocalStore(sqlite);
    shared.store = store;
    try {
      const firstCalls: { table: string; from: number; to: number }[] = [];
      await importAccountToLocalIfNeeded(fakeClient(serverRows(), firstCalls), TENANT);
      await deleteLocalFilterRule(store, TENANT, SERVER_SERIES);
      // Simulate a later import pass on this profile (the marker is what normally prevents it).
      await store.runAsync("DELETE FROM local_imports WHERE tenant_id = ? AND kind = ?", [
        TENANT,
        ACCOUNT_IMPORT_KIND,
      ]);

      await importAccountToLocalIfNeeded(fakeClient(serverRows(), []), TENANT);

      const rules = await store.getAllAsync<{ id: string }>(
        "SELECT id FROM filter_rules WHERE tenant_id = ?",
        [TENANT],
      );
      expect(rules).toEqual([]);
    } finally {
      close();
    }
  });

  it("leaves the marker unset when a page fails so the next foreground retries", async () => {
    if (sqlite === undefined) return;
    const { close, store } = nodeSqliteLocalStore(sqlite);
    shared.store = store;
    try {
      const calls: { table: string; from: number; to: number }[] = [];
      await expect(
        importAccountToLocalIfNeeded(fakeClient(serverRows(), calls, "classifications"), TENANT),
      ).rejects.toThrow(/offline failure/u);
      expect(await isLocalImportComplete(store, TENANT, ACCOUNT_IMPORT_KIND)).toBe(false);

      const retryCalls: { table: string; from: number; to: number }[] = [];
      await importAccountToLocalIfNeeded(fakeClient(serverRows(), retryCalls), TENANT);
      expect(await isLocalImportComplete(store, TENANT, ACCOUNT_IMPORT_KIND)).toBe(true);
      const categories = await store.getAllAsync<{ category_id: string | null }>(
        "SELECT category_id FROM classifications WHERE tenant_id = ?",
        [TENANT],
      );
      expect(categories).toHaveLength(1);
    } finally {
      close();
    }
  });
});
