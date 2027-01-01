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
const { clearAllLocalStore, migrateLocalStore } = await import("./database");
const { BUILT_IN_CATEGORIES, createLocalCategory, listLocalCategories } =
  await import("./categories");

const sqlite = await loadNodeSqlite();

async function seedProfileCategories(
  store: Awaited<ReturnType<typeof nodeSqliteLocalStore>>["store"],
  profileId: string,
): Promise<void> {
  await createLocalCategory(store, profileId, { slug: "work", name: "Work" });
  await store.runAsync(
    `INSERT INTO classifications
       (tenant_id, id, source_item_id, method, origin, created_at, profile_id)
     VALUES (?, 'class-1', 'capture-1', 'deterministic', 'device', ?, ?)`,
    [profileId, "2027-01-01T10:00:00.000Z", profileId],
  );
  await store.runAsync(
    `INSERT INTO filing_marks
       (tenant_id, source_item_id, rules_key, marked_at, profile_id)
     VALUES (?, 'capture-1', 'rules-key', ?, ?)`,
    [profileId, "2027-01-01T10:00:00.000Z", profileId],
  );
  await store.runAsync(
    `INSERT INTO filing_pending
       (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
     VALUES (?, 'capture-2', 'rule-1', 'rules-key', ?, ?)`,
    [profileId, "2027-01-01T10:00:00.000Z", profileId],
  );
  await store.runAsync(
    `INSERT INTO filing_waiting
       (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
     VALUES (?, 'capture-2', 'rule-2', 'rules-key', ?, ?)`,
    [profileId, "2027-01-01T10:00:00.000Z", profileId],
  );
}

describe.skipIf(sqlite === undefined)("clearAllLocalStore", () => {
  it("seeds the built-in categories again for every profile it cleared", async () => {
    if (sqlite === undefined) return;
    const { close, store } = nodeSqliteLocalStore(sqlite, { migrated: false });
    driver.open.mockResolvedValue(store);
    try {
      await migrateLocalStore(store);
      await seedProfileCategories(store, "profile-a");
      await seedProfileCategories(store, "profile-b");

      const cleared = await clearAllLocalStore();

      expect(cleared).toEqual(["profile-a", "profile-b"]);
      for (const profileId of cleared) {
        const categories = await listLocalCategories(store, profileId);
        expect(categories.map((category) => category.slug)).toEqual(
          BUILT_IN_CATEGORIES.map((category) => category.slug),
        );
        expect(categories.every((category) => category.isSystem)).toBe(true);
        for (const table of [
          "classifications",
          "filing_marks",
          "filing_pending",
          "filing_waiting",
          "semantic_decisions",
        ]) {
          const row = await store.getFirstAsync<{ count: number }>(
            `SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = ?`,
            [profileId],
          );
          expect(row?.count, `${table} was not cleared`).toBe(0);
        }
      }
    } finally {
      close();
    }
  });
});
