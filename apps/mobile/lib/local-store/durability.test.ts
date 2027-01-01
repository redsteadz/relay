import { describe, expect, it, vi } from "vitest";

import type { LocalStore } from "./database";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/lib/observability", () => ({ logMobileError: vi.fn() }));
vi.mock("./driver", () => ({ openSqliteDatabase: () => Promise.reject(new Error("unused")) }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000001" }));

const { clearAllLocalStoreTenants, migrateLocalStore, pruneLocalStore } =
  await import("./database");
import { storedCaptureCounts } from "./captures";
import { loadNodeSqlite, nodeSqliteLocalStore } from "./node-sqlite";
import { LOCAL_STORE_MIGRATIONS, LOCAL_STORE_SCHEMA_VERSION, LOCAL_STORE_TABLES } from "./schema";

/**
 * Checks 1 and 4 from `docs/operations/testing.md`: what the device captured stays readable, and
 * an app update keeps every row.
 *
 * The expected failures here reproduce the retention loss listed in `docs/product/direction.md`
 * under "Data that is lost". They are marked with Vitest's `it.fails`, so they pass while the bug
 * exists and fail the moment it is fixed, forcing the mark to be removed. See ADR-0024.
 */

const sqlite = await loadNodeSqlite();

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();

function localStoreDouble(options: { migrated?: boolean } = {}) {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  return nodeSqliteLocalStore(sqlite, options);
}

/** Seeds one capture with a fact, an event and a classification so retention's scope is visible. */
async function seedCapture(
  store: LocalStore,
  tenantId: string,
  id: string,
  capturedAt: string,
): Promise<void> {
  await store.withExclusiveTransactionAsync(async (transaction) => {
    await transaction.runAsync(
      `INSERT INTO source_items
         (tenant_id, id, source, application_id, sender, subject, occurred_at, captured_at,
          attributes, created_at)
       VALUES (?, ?, 'notification', 'com.example.syntheticbank', 'Example Bank', ?, ?, ?, '{}', ?)`,
      [tenantId, id, `Synthetic ${id}`, capturedAt, capturedAt, capturedAt],
    );
    await transaction.runAsync(
      `INSERT INTO source_facts
         (tenant_id, id, source_item_id, normalizer_version, ordinal, kind, certainty, value,
          provenance, created_at)
       VALUES (?, ?, ?, 1, 0, 'amount', 'certain', '"14.20"', '[]', ?)`,
      [tenantId, `fact-${id}`, id, capturedAt],
    );
    await transaction.runAsync(
      `INSERT INTO relay_events
         (tenant_id, id, source_item_id, normalizer_version, extractor_version, ordinal, kind,
          title, temporal_status, created_at)
       VALUES (?, ?, ?, 1, 1, 0, 'reminder', 'Synthetic event', 'upcoming', ?)`,
      [tenantId, `event-${id}`, id, capturedAt],
    );
    await transaction.runAsync(
      `INSERT INTO classifications
         (tenant_id, id, source_item_id, method, origin, created_at)
       VALUES (?, ?, ?, 'deterministic', 'device', ?)`,
      [tenantId, `classification-${id}`, id, capturedAt],
    );
  });
}

async function sourceItemIds(store: LocalStore, tenantId: string): Promise<string[]> {
  const rows = await store.getAllAsync<{ id: string }>(
    "SELECT id FROM source_items WHERE tenant_id = ? ORDER BY captured_at ASC, id ASC",
    [tenantId],
  );
  return rows.map((row) => row.id);
}

describe.skipIf(sqlite === undefined)("local store durability", () => {
  it("keeps a capture and its derived rows after 31 days (ADR-0024)", async () => {
    const { close, store } = localStoreDouble();
    const tenant = "tenant-thirty-one-days";
    try {
      await seedCapture(store, tenant, "aged", new Date(NOW - 31 * DAY).toISOString());

      const pruned = await pruneLocalStore(store, tenant, NOW);

      expect(pruned).toBe(0);
      expect(await sourceItemIds(store, tenant)).toEqual(["aged"]);
      await expect(storedCaptureCounts(store, tenant, "aged")).resolves.toEqual({
        events: 1,
        facts: 1,
      });
    } finally {
      close();
    }
  });

  it("keeps the oldest capture after 2,001 newer ones (ADR-0024)", async () => {
    const { close, store } = localStoreDouble();
    const tenant = "tenant-two-thousand-one";
    try {
      await seedCapture(store, tenant, "oldest", new Date(NOW - 2_001_000).toISOString());
      await store.withExclusiveTransactionAsync(async (transaction) => {
        for (let index = 0; index < 2_000; index += 1) {
          const capturedAt = new Date(NOW - 2_000_000 + index * 1_000).toISOString();
          await transaction.runAsync(
            `INSERT INTO source_items
               (tenant_id, id, source, application_id, sender, subject, occurred_at, captured_at,
                attributes, created_at)
             VALUES (?, ?, 'notification', 'com.example.syntheticbank', 'Example Bank', ?, ?, ?, '{}', ?)`,
            [tenant, `newer-${index}`, `Synthetic ${index}`, capturedAt, capturedAt, capturedAt],
          );
        }
      });

      const pruned = await pruneLocalStore(store, tenant, NOW);

      expect(pruned).toBe(0);
      expect(await sourceItemIds(store, tenant)).toHaveLength(2_001);
      await expect(storedCaptureCounts(store, tenant, "oldest")).resolves.toEqual({
        events: 1,
        facts: 1,
      });
    } finally {
      close();
    }
  });

  it("keeps every row when an existing store upgrades (ADR-0024)", async () => {
    const { close, store } = localStoreDouble({ migrated: false });
    const tenant = "tenant-update";
    try {
      await store.withExclusiveTransactionAsync(async (transaction) => {
        for (const statement of LOCAL_STORE_MIGRATIONS[0] ?? []) {
          await transaction.execAsync(statement);
        }
        await transaction.execAsync("PRAGMA user_version = 1");
      });
      await seedCapture(store, tenant, "before-update", new Date(NOW - DAY).toISOString());
      await store.runAsync(
        `INSERT INTO categories
           (tenant_id, id, slug, name, is_system, quiet_by_default)
         VALUES (?, 'category-1', 'synthetic', 'Synthetic', 0, 0)`,
        [tenant],
      );
      await store.runAsync(
        `INSERT INTO filter_rules
           (tenant_id, id, series_id, version, name, intent, plan, created_at)
         VALUES (?, 'rule-1', 'series-1', 1, 'Synthetic rule', 'synthetic intent', '{}', ?)`,
        [tenant, NOW_ISO],
      );
      await store.runAsync(
        "INSERT INTO hidden_inbox_events (tenant_id, event_id, hidden_at) VALUES (?, 'event-hidden', ?)",
        [tenant, NOW_ISO],
      );

      const version = await migrateLocalStore(store);
      expect(version).toBe(LOCAL_STORE_SCHEMA_VERSION);
      expect(await sourceItemIds(store, tenant)).toEqual(["before-update"]);
      await expect(storedCaptureCounts(store, tenant, "before-update")).resolves.toEqual({
        events: 1,
        facts: 1,
      });
      for (const table of ["categories", "filter_rules", "hidden_inbox_events"]) {
        const row = await store.getFirstAsync<{ count: number }>(
          `SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = ?`,
          [tenant],
        );
        expect(row?.count, `${table} lost its row on update`).toBe(1);
      }

      // A second update finds the store at the current version and must change nothing either.
      await migrateLocalStore(store);
      expect(await sourceItemIds(store, tenant)).toEqual(["before-update"]);
    } finally {
      close();
    }
  });

  it("links version 2 derived rows to the archive and profile without changing them", async () => {
    const { close, store } = localStoreDouble({ migrated: false });
    const tenant = "tenant-version-two";
    try {
      await store.withExclusiveTransactionAsync(async (transaction) => {
        for (const statement of LOCAL_STORE_MIGRATIONS[0] ?? []) {
          await transaction.execAsync(statement);
        }
        for (const statement of LOCAL_STORE_MIGRATIONS[1] ?? []) {
          await transaction.execAsync(statement);
        }
        await transaction.execAsync("PRAGMA user_version = 2");
      });
      await seedCapture(store, tenant, "capture-v2", new Date(NOW - DAY).toISOString());

      const version = await migrateLocalStore(store);
      expect(version).toBe(LOCAL_STORE_SCHEMA_VERSION);
      expect(await sourceItemIds(store, tenant)).toEqual(["capture-v2"]);

      const source = await store.getFirstAsync<{ archive_id: string; profile_id: string }>(
        "SELECT archive_id, profile_id FROM source_items WHERE tenant_id = ? AND id = ?",
        [tenant, "capture-v2"],
      );
      expect(source).toEqual({ archive_id: "capture-v2", profile_id: tenant });
      const fact = await store.getFirstAsync<{ archive_id: string; profile_id: string }>(
        "SELECT archive_id, profile_id FROM source_facts WHERE tenant_id = ? AND id = ?",
        [tenant, "fact-capture-v2"],
      );
      expect(fact).toEqual({ archive_id: "capture-v2", profile_id: tenant });
    } finally {
      close();
    }
  });

  it("upgrades version 8 waiting rules into one row per capture and rule", async () => {
    const { close, store } = localStoreDouble({ migrated: false });
    const tenant = "tenant-version-eight";
    try {
      await store.withExclusiveTransactionAsync(async (transaction) => {
        for (const migration of LOCAL_STORE_MIGRATIONS.slice(0, 8)) {
          for (const statement of migration) await transaction.execAsync(statement);
        }
        await transaction.execAsync("PRAGMA user_version = 8");
      });
      await store.runAsync(
        `INSERT INTO semantic_decisions
           (tenant_id, source_item_id, filter_rule_id, decision, model, updated_at, profile_id)
         VALUES (?, 'capture-1', 'rule-a', 'no-match', 'synthetic-model', ?, ?)`,
        [tenant, NOW_ISO, tenant],
      );
      await store.runAsync(
        `INSERT INTO filing_pending
           (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
         VALUES (?, 'capture-1', 'rule-b', 'rules-key', ?, ?)`,
        [tenant, NOW_ISO, tenant],
      );

      const version = await migrateLocalStore(store);
      expect(version).toBe(LOCAL_STORE_SCHEMA_VERSION);
      const decision = await store.getFirstAsync<{
        decision: string;
        confidence: number | null;
        not_sure: number;
      }>(
        `SELECT decision, not_sure, confidence
           FROM semantic_decisions
          WHERE tenant_id = ? AND source_item_id = 'capture-1'`,
        [tenant],
      );
      expect(decision).toEqual({ confidence: null, decision: "no-match", not_sure: 0 });

      // The old single-row table keeps its copy and the new table takes a second waiting rule.
      await store.runAsync(
        `INSERT INTO filing_waiting
           (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
         VALUES (?, 'capture-1', 'rule-c', 'rules-key', ?, ?)`,
        [tenant, NOW_ISO, tenant],
      );
      const pending = await store.getAllAsync<{ filter_rule_id: string }>(
        `SELECT filter_rule_id
           FROM filing_waiting
          WHERE tenant_id = ? AND source_item_id = 'capture-1'
          ORDER BY filter_rule_id ASC`,
        [tenant],
      );
      expect(pending).toEqual([{ filter_rule_id: "rule-b" }, { filter_rule_id: "rule-c" }]);
    } finally {
      close();
    }
  });

  it("leaves the previous version's filing_pending upsert working after version 9", async () => {
    const { close, store } = localStoreDouble();
    const tenant = "tenant-version-nine";
    try {
      const upsert = `INSERT INTO filing_pending
         (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
       VALUES (?, 'capture-1', ?, ?, ?, ?)
       ON CONFLICT (tenant_id, source_item_id) DO UPDATE SET
         filter_rule_id = excluded.filter_rule_id,
         rules_key = excluded.rules_key,
         pending_at = excluded.pending_at,
         profile_id = excluded.profile_id`;
      await store.runAsync(upsert, [tenant, "rule-a", "rules-key", NOW_ISO, tenant]);
      await store.runAsync(upsert, [tenant, "rule-b", "rules-key-2", NOW_ISO, tenant]);
      const row = await store.getFirstAsync<{ filter_rule_id: string; rules_key: string }>(
        `SELECT filter_rule_id, rules_key
           FROM filing_pending
          WHERE tenant_id = ? AND source_item_id = 'capture-1'`,
        [tenant],
      );
      expect(row).toEqual({ filter_rule_id: "rule-b", rules_key: "rules-key-2" });
    } finally {
      close();
    }
  });

  it("clears every profile in every table and reports the profiles it cleared", async () => {
    const { close, store } = localStoreDouble();
    const profileA = "profile-a";
    const profileB = "profile-b";
    try {
      await seedCapture(store, profileA, "a-capture", new Date(NOW - DAY).toISOString());
      await seedCapture(store, profileB, "b-capture", new Date(NOW - DAY).toISOString());
      await store.runAsync(
        `INSERT INTO categories
           (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'category-a', 'synthetic-a', 'Synthetic A', 'synthetic a', 0, 0, 0)`,
        [profileA],
      );
      await store.runAsync(
        `INSERT INTO categories
           (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'category-b', 'synthetic-b', 'Synthetic B', 'synthetic b', 0, 0, 0)`,
        [profileB],
      );
      await store.runAsync(
        `INSERT INTO filter_rules
           (tenant_id, id, series_id, version, name, intent, plan, created_at)
         VALUES (?, 'rule-b', 'series-b', 1, 'Synthetic rule', 'synthetic intent', '{}', ?)`,
        [profileB, NOW_ISO],
      );
      await store.runAsync(
        "INSERT INTO hidden_archive_items (tenant_id, archive_id, hidden_at) VALUES (?, ?, ?)",
        [profileA, "a-capture", NOW_ISO],
      );

      const cleared = await clearAllLocalStoreTenants(store);

      expect(cleared).toEqual([profileA, profileB]);
      for (const table of LOCAL_STORE_TABLES) {
        const row = await store.getFirstAsync<{ count: number }>(
          `SELECT COUNT(*) AS count FROM ${table}`,
          [],
        );
        expect(row?.count, `${table} was not cleared for every profile`).toBe(0);
      }
    } finally {
      close();
    }
  });
});
