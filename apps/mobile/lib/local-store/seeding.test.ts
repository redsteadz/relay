import { describe, expect, it, vi } from "vitest";

const driver = vi.hoisted(() => ({ open: vi.fn() }));

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/lib/observability", () => ({ logMobileError: vi.fn() }));
vi.mock("./driver", () => ({ openSqliteDatabase: driver.open }));
vi.mock("expo-crypto", () => {
  let counter = 0;
  return {
    randomUUID: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
    },
  };
});

const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./node-sqlite");
const { clearLocalStoreForTenant } = await import("./database");
const { BUILT_IN_CATEGORIES, createLocalCategory, listLocalCategories } =
  await import("./categories");
const { openLocalStoreForLaunch } = await import("./launch");

const sqlite = await loadNodeSqlite();
const TENANT = "profile-local";

describe.skipIf(sqlite === undefined)("built-in category seeding", () => {
  it("seeds built-ins at launch and adds them again after Delete all data", async () => {
    if (sqlite === undefined) return;
    const { close, store } = nodeSqliteLocalStore(sqlite, { migrated: false });
    driver.open.mockResolvedValue(store);
    try {
      await openLocalStoreForLaunch(TENANT);

      let categories = await listLocalCategories(store, TENANT);
      expect(categories.map((category) => category.slug)).toEqual(
        BUILT_IN_CATEGORIES.map((category) => category.slug),
      );

      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at, profile_id)
         VALUES (?, 'class-1', 'capture-1', ?, 'deterministic', 'device', ?, ?)`,
        [TENANT, work.id, "2027-01-01T10:00:00.000Z", TENANT],
      );
      await store.runAsync(
        `INSERT INTO filter_rules
           (tenant_id, id, series_id, version, name, intent, plan, category_id, created_at, profile_id)
         VALUES (?, 'rule-1', 'series-1', 1, 'Work', 'sender contains work', '{}', ?, ?, ?)`,
        [TENANT, work.id, "2027-01-01T10:00:00.000Z", TENANT],
      );
      await store.runAsync(
        "INSERT INTO local_imports (tenant_id, kind, completed_at, profile_id) VALUES (?, 'account', ?, ?)",
        [TENANT, "2027-01-01T10:00:00.000Z", TENANT],
      );

      await clearLocalStoreForTenant(TENANT);

      categories = await listLocalCategories(store, TENANT);
      expect(categories).toHaveLength(10);
      expect(categories.every((category) => category.isSystem)).toBe(true);
      expect(categories.map((category) => category.slug)).toEqual(
        BUILT_IN_CATEGORIES.map((category) => category.slug),
      );
      expect(categories.some((category) => category.slug === "work")).toBe(false);

      for (const table of ["classifications", "filter_rules", "local_imports"]) {
        const row = await store.getFirstAsync<{ count: number }>(
          `SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = ?`,
          [TENANT],
        );
        expect(row?.count, `${table} was not cleared`).toBe(0);
      }
    } finally {
      close();
    }
  });
});
