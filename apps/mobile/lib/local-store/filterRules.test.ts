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

const { createLocalCategory, updateLocalCategory } = await import("./categories");
const { listLocalFilterRevisions, saveLocalFilterRule } = await import("./filterRules");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./node-sqlite");

const sqlite = await loadNodeSqlite();
const TENANT = "profile-local";
const NOW = "2027-01-01T10:00:00.000Z";

function localStoreDouble() {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  return nodeSqliteLocalStore(sqlite);
}

describe.skipIf(sqlite === undefined)("local filter rules", () => {
  it("compiles and saves a new rule with local categories and returns the server-shaped response", async () => {
    const { close, store } = localStoreDouble();
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Work mail",
          intent: "sender contains work",
          categoryId: work.id,
        },
        () => NOW,
      );

      expect(saved.rule).toMatchObject({
        name: "Work mail",
        intent: "sender contains work",
        version: 1,
        enabled: true,
        categoryId: work.id,
        userId: TENANT,
        createdAt: NOW,
      });
      expect(saved.rule.plan).toMatchObject({
        schemaVersion: 1,
        compilerVersion: 1,
        deterministic: { field: "sender", operator: "contains", value: "work" },
      });
      expect(saved.supportedPredicates.length).toBeGreaterThan(0);
      expect(saved.unsupportedClauses).toEqual([]);

      const revisions = await listLocalFilterRevisions(store, TENANT);
      expect(revisions).toEqual([saved.rule]);
      const count = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM categories WHERE tenant_id = ?",
        [TENANT],
      );
      expect(count?.count).toBe(11);
    } finally {
      close();
    }
  });

  it("returns the stored first revision on a retried creation key and refuses a reused key", async () => {
    const { close, store } = localStoreDouble();
    try {
      const creationKey = "11111111-1111-4111-8111-111111111111";
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", creationKey },
        () => NOW,
      );
      const retry = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", creationKey },
        () => "2027-01-02T00:00:00.000Z",
      );

      expect(retry).toEqual(first);
      const rows = await store.getAllAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM filter_rules WHERE tenant_id = ?",
        [TENANT],
      );
      expect(rows[0]?.count).toBe(1);

      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          { name: "Different", intent: "sender contains bank", creationKey },
          () => NOW,
        ),
      ).rejects.toMatchObject({
        reason: "conflict",
        apiCode: "filter_revision_conflict",
      });
    } finally {
      close();
    }
  });

  it("appends an edit only when expectedVersion matches the current revision", async () => {
    const { close, store } = localStoreDouble();
    try {
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank" },
        () => NOW,
      );
      const second = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bank",
          intent: "sender contains card",
          expectedVersion: 1,
          seriesId: first.rule.seriesId,
          enabled: false,
        },
        () => "2027-01-02T00:00:00.000Z",
      );

      expect(second.rule).toMatchObject({
        version: 2,
        enabled: false,
        seriesId: first.rule.seriesId,
      });
      expect(second.rule.id).not.toBe(first.rule.id);

      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Bank",
            intent: "sender contains bill",
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => NOW,
        ),
      ).rejects.toMatchObject({
        reason: "conflict",
        apiCode: "filter_revision_conflict",
      });

      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Bank",
            intent: "sender contains bill",
            expectedVersion: 1,
            seriesId: "99999999-9999-4999-8999-999999999999",
          },
          () => NOW,
        ),
      ).rejects.toMatchObject({ reason: "unavailable" });

      const revisions = await listLocalFilterRevisions(store, TENANT);
      expect(revisions.map((revision) => revision.version)).toEqual([2, 1]);
    } finally {
      close();
    }
  });

  it("refuses to file a new rule into an archived category", async () => {
    const { close, store } = localStoreDouble();
    try {
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      await updateLocalCategory(store, TENANT, bills.id, { archived: true }, () => NOW);

      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          { name: "Bills", intent: "sender contains bills", categoryId: bills.id },
          () => NOW,
        ),
      ).rejects.toMatchObject({ reason: "unavailable" });
    } finally {
      close();
    }
  });

  it("accepts a semantic rule and refuses invalid or foreign references", async () => {
    const { close, store } = localStoreDouble();
    try {
      const semantic = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?" },
        () => NOW,
      );
      expect(semantic.rule.plan.semantic).toBeDefined();
      expect(semantic.rule.enabled).toBe(true);

      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          { name: "Bank", intent: "  sender contains bank  " },
          () => NOW,
        ),
      ).rejects.toMatchObject({ reason: "invalid", apiCode: "invalid_filter_intent" });

      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Bank",
            intent: "sender contains bank",
            categoryId: "99999999-9999-4999-8999-999999999999",
          },
          () => NOW,
        ),
      ).rejects.toMatchObject({ reason: "unavailable" });
    } finally {
      close();
    }
  });

  it("refuses to file a rule into an archived category", async () => {
    const { close, store } = localStoreDouble();
    try {
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      await updateLocalCategory(store, TENANT, bills.id, { archived: true }, () => NOW);
      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          { name: "Bills", intent: "sender contains bills", categoryId: bills.id },
          () => NOW,
        ),
      ).rejects.toMatchObject({ reason: "unavailable" });
    } finally {
      close();
    }
  });
});
