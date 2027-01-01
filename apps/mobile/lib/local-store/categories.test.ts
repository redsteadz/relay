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

const { migrateLocalStore } = await import("./database");
const {
  BUILT_IN_CATEGORIES,
  createLocalCategory,
  deleteLocalCategory,
  ensureBuiltInCategories,
  listLocalCategories,
  reorderLocalCategories,
  updateLocalCategory,
} = await import("./categories");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./node-sqlite");
const { LOCAL_STORE_MIGRATIONS, LOCAL_STORE_SCHEMA_VERSION } = await import("./schema");

const sqlite = await loadNodeSqlite();

function localStoreDouble(options: { migrated?: boolean } = {}) {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  return nodeSqliteLocalStore(sqlite, options);
}

const TENANT = "profile-local";
const OTHER_TENANT = "profile-other";
const ARCHIVED_AT = "2027-01-01T10:00:00.000Z";

async function activeCustom(store: Awaited<ReturnType<typeof localStoreDouble>>["store"]) {
  return (await listLocalCategories(store, TENANT)).filter((category) => !category.isSystem);
}

describe.skipIf(sqlite === undefined)("local category storage", () => {
  it("adds the ten built-in categories once per profile on first read", async () => {
    const { close, store } = localStoreDouble();
    try {
      const categories = await listLocalCategories(store, TENANT);

      expect(categories).toHaveLength(10);
      expect(categories.every((category) => category.isSystem)).toBe(true);
      expect(categories.map((category) => category.slug)).toEqual(
        BUILT_IN_CATEGORIES.map((category) => category.slug),
      );
      expect(categories.map((category) => category.sortOrder)).toEqual(
        BUILT_IN_CATEGORIES.map((category) => category.sortOrder),
      );
      expect(categories.find((category) => category.slug === "promotion")?.quietByDefault).toBe(
        true,
      );
      expect(categories.filter((category) => category.quietByDefault)).toHaveLength(1);

      await ensureBuiltInCategories(store, TENANT);
      expect(await listLocalCategories(store, TENANT)).toHaveLength(10);
    } finally {
      close();
    }
  });

  it("creates custom categories, lists them before built-ins and refuses duplicate names", async () => {
    const { close, store } = localStoreDouble();
    try {
      const work = await createLocalCategory(store, TENANT, {
        slug: "work",
        name: "Work",
        description: "Work notes",
        quietByDefault: true,
      });
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });

      expect(work).toMatchObject({
        slug: "work",
        name: "Work",
        description: "Work notes",
        isSystem: false,
        quietByDefault: true,
        sortOrder: 0,
      });
      expect(bills.sortOrder).toBe(1);

      const listed = await listLocalCategories(store, TENANT);
      expect(listed.slice(0, 2).map((category) => category.id)).toEqual([work.id, bills.id]);
      expect(listed[0]?.description).toBe("Work notes");
      expect(listed[2]?.isSystem).toBe(true);
      expect(listed).toHaveLength(12);

      await expect(
        createLocalCategory(store, TENANT, { slug: "work-2", name: "  WORK  " }),
      ).rejects.toMatchObject({ reason: "duplicate-name" });
      await expect(
        createLocalCategory(store, TENANT, { slug: "work", name: "Different" }),
      ).rejects.toMatchObject({ reason: "duplicate-name" });
      await expect(
        createLocalCategory(store, TENANT, { slug: "travel-2", name: "Travel" }),
      ).rejects.toMatchObject({ reason: "duplicate-name" });
    } finally {
      close();
    }
  });

  it("edits a custom category and archives and restores it", async () => {
    const { close, store } = localStoreDouble();
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });

      const edited = await updateLocalCategory(store, TENANT, work.id, {
        name: "Work Team",
        description: "Shared queue",
        quietByDefault: false,
      });
      expect(edited).toMatchObject({
        name: "Work Team",
        description: "Shared queue",
        quietByDefault: false,
        isSystem: false,
      });

      await expect(
        updateLocalCategory(store, TENANT, work.id, { name: " work   team " }),
      ).resolves.toMatchObject({ name: " work   team " });

      await expect(
        updateLocalCategory(store, TENANT, work.id, { name: "BILLS" }),
      ).rejects.toMatchObject({ reason: "duplicate-name" });

      const archived = await updateLocalCategory(
        store,
        TENANT,
        bills.id,
        { archived: true },
        () => ARCHIVED_AT,
      );
      expect(archived.archivedAt).toBe(ARCHIVED_AT);
      expect((await activeCustom(store)).map((category) => category.id)).toEqual([work.id]);

      const withArchived = await listLocalCategories(store, TENANT, { includeArchived: true });
      const customOrder = withArchived
        .filter((category) => !category.isSystem)
        .map((category) => category.id);
      expect(customOrder).toEqual([work.id, bills.id]);
      expect(withArchived.find((category) => category.id === bills.id)?.archivedAt).toBe(
        ARCHIVED_AT,
      );
      expect(withArchived.findIndex((category) => category.isSystem)).toBeGreaterThan(1);

      const restored = await updateLocalCategory(store, TENANT, bills.id, { archived: false });
      expect(restored.archivedAt).toBeUndefined();
    } finally {
      close();
    }
  });

  it("keeps built-in categories read-only for update, archive, reorder and delete", async () => {
    const { close, store } = localStoreDouble();
    try {
      const builtIn = (await listLocalCategories(store, TENANT))[0];
      expect(builtIn).toBeDefined();
      if (builtIn === undefined) return;

      await expect(
        updateLocalCategory(store, TENANT, builtIn.id, { name: "Changed" }),
      ).rejects.toMatchObject({ reason: "protected-system-category" });
      await expect(
        updateLocalCategory(store, TENANT, builtIn.id, { archived: true }),
      ).rejects.toMatchObject({ reason: "protected-system-category" });
      await expect(
        updateLocalCategory(store, TENANT, builtIn.id, { quietByDefault: false }),
      ).rejects.toMatchObject({ reason: "protected-system-category" });
      await expect(reorderLocalCategories(store, TENANT, [builtIn.id])).rejects.toMatchObject({
        reason: "protected-system-category",
      });
      await expect(deleteLocalCategory(store, TENANT, builtIn.id)).rejects.toMatchObject({
        reason: "protected-system-category",
      });

      expect((await listLocalCategories(store, TENANT))[0]).toEqual(builtIn);
    } finally {
      close();
    }
  });

  it("rewrites custom order in one transaction and refuses unknown or duplicate ids", async () => {
    const { close, store } = localStoreDouble();
    try {
      const first = await createLocalCategory(store, TENANT, { slug: "first", name: "First" });
      const second = await createLocalCategory(store, TENANT, { slug: "second", name: "Second" });
      const third = await createLocalCategory(store, TENANT, { slug: "third", name: "Third" });

      await reorderLocalCategories(store, TENANT, [third.id, first.id, second.id]);

      const reordered = await activeCustom(store);
      expect(reordered.map((category) => category.id)).toEqual([third.id, first.id, second.id]);
      expect(reordered.map((category) => category.sortOrder)).toEqual([0, 1, 2]);

      await expect(
        reorderLocalCategories(store, TENANT, [first.id, first.id]),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await expect(
        reorderLocalCategories(store, TENANT, [first.id, "missing-category"]),
      ).rejects.toMatchObject({ reason: "unavailable" });
    } finally {
      close();
    }
  });

  it("moves a deleted category's messages to Unfiled and clears rule targets in the same transaction", async () => {
    const { close, store } = localStoreDouble();
    try {
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      const keep = await createLocalCategory(store, TENANT, { slug: "keep", name: "Keep" });
      const createdAt = "2027-01-01T09:00:00.000Z";

      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at, profile_id)
         VALUES (?, 'class-current', 'capture-current', ?, 'deterministic', 'device', ?, ?)`,
        [TENANT, bills.id, createdAt, TENANT],
      );
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, superseded_at, created_at, profile_id)
         VALUES (?, 'class-old', 'capture-old', ?, 'deterministic', 'device', ?, ?, ?)`,
        [TENANT, bills.id, createdAt, createdAt, TENANT],
      );
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at, profile_id)
         VALUES (?, 'class-other', 'capture-other', ?, 'deterministic', 'device', ?, ?)`,
        [OTHER_TENANT, bills.id, createdAt, OTHER_TENANT],
      );
      await store.runAsync(
        `INSERT INTO filter_rules
           (tenant_id, id, series_id, version, name, intent, plan, category_id, created_at, profile_id)
         VALUES (?, 'rule-bills', 'series-bills', 1, 'Bills rule', 'bills', '{}', ?, ?, ?)`,
        [TENANT, bills.id, createdAt, TENANT],
      );
      await store.runAsync(
        `INSERT INTO filter_rules
           (tenant_id, id, series_id, version, name, intent, plan, category_id, created_at, profile_id)
         VALUES (?, 'rule-other', 'series-other', 1, 'Other rule', 'other', '{}', ?, ?, ?)`,
        [OTHER_TENANT, bills.id, createdAt, OTHER_TENANT],
      );
      await store.runAsync(
        `INSERT INTO filter_rules
           (tenant_id, id, series_id, version, name, intent, plan, category_id, created_at, profile_id)
         VALUES (?, 'rule-keep', 'series-keep', 1, 'Keep rule', 'keep', '{}', ?, ?, ?)`,
        [TENANT, keep.id, createdAt, TENANT],
      );

      await expect(deleteLocalCategory(store, TENANT, bills.id)).resolves.toBeUndefined();

      const categories = await listLocalCategories(store, TENANT, { includeArchived: true });
      expect(categories.some((category) => category.id === bills.id)).toBe(false);

      const tenantClassifications = await store.getAllAsync<{
        category_id: string | null;
        id: string;
      }>("SELECT id, category_id FROM classifications WHERE tenant_id = ? ORDER BY id ASC", [
        TENANT,
      ]);
      expect(tenantClassifications).toEqual([
        { id: "class-current", category_id: null },
        { id: "class-old", category_id: null },
      ]);

      const otherClassification = await store.getFirstAsync<{ category_id: string | null }>(
        "SELECT category_id FROM classifications WHERE tenant_id = ? AND id = 'class-other'",
        [OTHER_TENANT],
      );
      expect(otherClassification?.category_id).toBe(bills.id);

      const tenantRules = await store.getAllAsync<{
        category_id: string | null;
        id: string;
      }>("SELECT id, category_id FROM filter_rules WHERE tenant_id = ? ORDER BY id ASC", [TENANT]);
      expect(tenantRules).toEqual([
        { id: "rule-bills", category_id: null },
        { id: "rule-keep", category_id: keep.id },
      ]);

      const otherRule = await store.getFirstAsync<{ category_id: string | null }>(
        "SELECT category_id FROM filter_rules WHERE tenant_id = ? AND id = 'rule-other'",
        [OTHER_TENANT],
      );
      expect(otherRule?.category_id).toBe(bills.id);

      await expect(deleteLocalCategory(store, TENANT, bills.id)).rejects.toMatchObject({
        reason: "unavailable",
      });
    } finally {
      close();
    }
  });

  it("archives a category without moving its messages and restores its saved order", async () => {
    const { close, store } = localStoreDouble();
    try {
      const first = await createLocalCategory(store, TENANT, { slug: "first", name: "First" });
      const second = await createLocalCategory(store, TENANT, { slug: "second", name: "Second" });
      const third = await createLocalCategory(store, TENANT, { slug: "third", name: "Third" });
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at, profile_id)
         VALUES (?, 'class-second', 'capture-second', ?, 'deterministic', 'device', ?, ?)`,
        [TENANT, second.id, "2027-01-01T09:00:00.000Z", TENANT],
      );

      await updateLocalCategory(store, TENANT, second.id, { archived: true }, () => ARCHIVED_AT);

      expect((await activeCustom(store)).map((category) => category.id)).toEqual([
        first.id,
        third.id,
      ]);
      expect((await listLocalCategories(store, TENANT)).some((c) => c.id === second.id)).toBe(
        false,
      );
      const archived = await listLocalCategories(store, TENANT, { includeArchived: true });
      expect(archived.find((category) => category.id === second.id)?.archivedAt).toBe(ARCHIVED_AT);
      const kept = await store.getFirstAsync<{ category_id: string | null }>(
        "SELECT category_id FROM classifications WHERE tenant_id = ? AND id = 'class-second'",
        [TENANT],
      );
      expect(kept?.category_id).toBe(second.id);

      const fourth = await createLocalCategory(store, TENANT, { slug: "fourth", name: "Fourth" });
      expect(fourth.sortOrder).toBe(3);

      await updateLocalCategory(store, TENANT, second.id, { archived: false });
      expect((await activeCustom(store)).map((category) => category.id)).toEqual([
        first.id,
        second.id,
        third.id,
        fourth.id,
      ]);
    } finally {
      close();
    }
  });

  it("keeps archived messages filed, restores the saved order, and puts new categories after archived slots", async () => {
    const { close, store } = localStoreDouble();
    try {
      const first = await createLocalCategory(store, TENANT, { slug: "first", name: "First" });
      const second = await createLocalCategory(store, TENANT, { slug: "second", name: "Second" });
      const third = await createLocalCategory(store, TENANT, { slug: "third", name: "Third" });
      const createdAt = "2027-01-01T09:00:00.000Z";
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at, profile_id)
         VALUES (?, 'class-second', 'capture-second', ?, 'deterministic', 'device', ?, ?)`,
        [TENANT, second.id, createdAt, TENANT],
      );

      await updateLocalCategory(store, TENANT, second.id, { archived: true }, () => ARCHIVED_AT);

      expect((await activeCustom(store)).map((category) => category.id)).toEqual([
        first.id,
        third.id,
      ]);
      const listed = await listLocalCategories(store, TENANT, { includeArchived: true });
      expect(listed.find((category) => category.id === second.id)?.archivedAt).toBe(ARCHIVED_AT);
      const kept = await store.getFirstAsync<{ category_id: string | null }>(
        "SELECT category_id FROM classifications WHERE tenant_id = ? AND id = 'class-second'",
        [TENANT],
      );
      expect(kept?.category_id).toBe(second.id);

      const fourth = await createLocalCategory(store, TENANT, { slug: "fourth", name: "Fourth" });
      expect(fourth.sortOrder).toBe(3);

      await updateLocalCategory(store, TENANT, second.id, { archived: false });
      expect((await activeCustom(store)).map((category) => category.id)).toEqual([
        first.id,
        second.id,
        third.id,
        fourth.id,
      ]);
    } finally {
      close();
    }
  });

  it("drops only this profile's unfiled marks for rules targeting the restored category", async () => {
    const { close, store } = localStoreDouble();
    try {
      const trips = await createLocalCategory(store, TENANT, { slug: "trips", name: "Trips" });
      const keep = await createLocalCategory(store, TENANT, { slug: "keep", name: "Keep" });
      const createdAt = "2027-01-01T09:00:00.000Z";
      await updateLocalCategory(store, TENANT, trips.id, { archived: true }, () => ARCHIVED_AT);

      for (const [tenant, id, series, categoryId, profile] of [
        [TENANT, "rule-trips", "series-trips", trips.id, TENANT],
        [TENANT, "rule-keep", "series-keep", keep.id, TENANT],
        [OTHER_TENANT, "rule-other", "series-other", trips.id, OTHER_TENANT],
      ] as const) {
        await store.runAsync(
          `INSERT INTO filter_rules
             (tenant_id, id, series_id, version, name, intent, plan, category_id, created_at, profile_id)
           VALUES (?, ?, ?, 1, 'Rule', 'rule', '{}', ?, ?, ?)`,
          [tenant, id, series, categoryId, createdAt, profile],
        );
      }
      for (const [tenant, id, sourceItemId, categoryId, ruleId, supersededAt, profile] of [
        [TENANT, "c-unfiled", "capture-unfiled", null, "rule-trips", null, TENANT],
        [TENANT, "c-keep", "capture-keep", null, "rule-keep", null, TENANT],
        [TENANT, "c-filed", "capture-filed", trips.id, "rule-trips", null, TENANT],
        [TENANT, "c-old", "capture-old", null, "rule-trips", ARCHIVED_AT, TENANT],
        [OTHER_TENANT, "c-other", "capture-other", null, "rule-other", null, OTHER_TENANT],
      ] as const) {
        await store.runAsync(
          `INSERT INTO classifications
             (tenant_id, id, source_item_id, category_id, method, origin, filter_rule_id,
              superseded_at, created_at, profile_id)
           VALUES (?, ?, ?, ?, 'deterministic', 'device', ?, ?, ?, ?)`,
          [tenant, id, sourceItemId, categoryId, ruleId, supersededAt, createdAt, profile],
        );
        await store.runAsync(
          `INSERT INTO filing_marks
             (tenant_id, source_item_id, rules_key, marked_at, profile_id)
           VALUES (?, ?, 'rules-key', ?, ?)`,
          [tenant, sourceItemId, createdAt, profile],
        );
      }

      await updateLocalCategory(
        store,
        TENANT,
        trips.id,
        { archived: false },
        () => "2027-01-01T11:00:00.000Z",
      );

      const marks = await store.getAllAsync<{ source_item_id: string; tenant_id: string }>(
        `SELECT source_item_id, tenant_id FROM filing_marks
          ORDER BY source_item_id ASC`,
        [],
      );
      expect(marks).toEqual([
        { source_item_id: "capture-filed", tenant_id: TENANT },
        { source_item_id: "capture-keep", tenant_id: TENANT },
        { source_item_id: "capture-old", tenant_id: TENANT },
        { source_item_id: "capture-other", tenant_id: OTHER_TENANT },
      ]);
    } finally {
      close();
    }
  });

  it("adds the built-ins again after all data is cleared", async () => {
    const { close, store } = localStoreDouble();
    try {
      await listLocalCategories(store, TENANT);
      await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });

      await store.runAsync("DELETE FROM categories WHERE tenant_id = ?", [TENANT]);

      const reseeded = await listLocalCategories(store, TENANT);
      expect(reseeded).toHaveLength(10);
      expect(reseeded.every((category) => category.isSystem)).toBe(true);
      expect(reseeded.map((category) => category.slug)).toEqual(
        BUILT_IN_CATEGORIES.map((category) => category.slug),
      );
    } finally {
      close();
    }
  });

  it("upgrades v4 rows to the current schema without losing categories or classifications", async () => {
    const { close, store } = localStoreDouble({ migrated: false });
    try {
      await store.withExclusiveTransactionAsync(async (transaction) => {
        for (const statement of LOCAL_STORE_MIGRATIONS.slice(0, 4).flat()) {
          await transaction.execAsync(statement);
        }
        await transaction.execAsync("PRAGMA user_version = 4");
      });
      await store.runAsync(
        `INSERT INTO categories
           (tenant_id, id, slug, name, is_system, quiet_by_default, sort_order, archived_at, profile_id)
         VALUES (?, '11111111-1111-4111-8111-111111111111', 'synthetic', 'Synthetic', 0, 0, NULL, NULL, ?)`,
        [TENANT, TENANT],
      );
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, confidence, rationale, origin,
            filter_rule_id, superseded_at, created_at, profile_id, archive_id)
         VALUES (?, 'legacy-class', 'capture-1', '11111111-1111-4111-8111-111111111111', 'deterministic', 1.0,
                 'Matched sender contains', 'device', 'rule-1', NULL, '2026-12-01T00:00:00Z', ?, 'capture-1')`,
        [TENANT, TENANT],
      );

      await expect(migrateLocalStore(store)).resolves.toBe(LOCAL_STORE_SCHEMA_VERSION);

      const migrated = await store.getFirstAsync<{
        archived_at: string | null;
        description: string | null;
        normalized_name: string;
        sort_order: number;
      }>(
        `SELECT description, normalized_name, sort_order, archived_at
           FROM categories WHERE tenant_id = ? AND id = '11111111-1111-4111-8111-111111111111'`,
        [TENANT],
      );
      expect(migrated).toEqual({
        archived_at: null,
        description: null,
        normalized_name: "synthetic",
        sort_order: 0,
      });

      const classification = await store.getFirstAsync<Record<string, unknown>>(
        "SELECT * FROM classifications WHERE tenant_id = ? AND id = 'legacy-class'",
        [TENANT],
      );
      expect(classification).toMatchObject({
        archive_id: "capture-1",
        category_id: "11111111-1111-4111-8111-111111111111",
        confidence: 1,
        filter_rule_id: "rule-1",
        method: "deterministic",
        origin: "device",
        profile_id: TENANT,
        rationale: "Matched sender contains",
        source_item_id: "capture-1",
      });

      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, method, origin, created_at, profile_id, archive_id)
         VALUES (?, 'semantic-class', 'capture-2', 'semantic', 'device',
                 '2027-01-01T00:00:00Z', ?, 'capture-2')`,
        [TENANT, TENANT],
      );
      await expect(async () =>
        store.runAsync(
          `INSERT INTO classifications
             (tenant_id, id, source_item_id, method, origin, created_at, profile_id, archive_id)
           VALUES (?, 'manual-class', 'capture-3', 'manual', 'device',
                   '2027-01-01T00:00:00Z', ?, 'capture-3')`,
          [TENANT, TENANT],
        ),
      ).rejects.toThrow(/CHECK/iu);

      const categories = await listLocalCategories(store, TENANT);
      expect(categories.map((category) => category.id)[0]).toBe(
        "11111111-1111-4111-8111-111111111111",
      );
      expect(categories).toHaveLength(11);
    } finally {
      close();
    }
  });
});
