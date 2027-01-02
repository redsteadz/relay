import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/lib/observability", () => ({ logMobileError: vi.fn() }));
vi.mock("./driver", () => ({ openSqliteDatabase: () => Promise.reject(new Error("unused")) }));

const { hasLocalSortingWork } = await import("./sortingWork");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./node-sqlite");

const sqlite = await loadNodeSqlite();
const TENANT = "profile-local";
const NOW = "2027-01-02T10:00:00.000Z";

function localStoreDouble() {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  return nodeSqliteLocalStore(sqlite);
}

async function insertRule(
  store: Awaited<ReturnType<typeof localStoreDouble>>["store"],
  id: string,
  seriesId: string,
  version: number,
  enabled: boolean,
  tenantId = TENANT,
): Promise<void> {
  await store.runAsync(
    `INSERT INTO filter_rules
       (tenant_id, id, series_id, version, name, intent, plan, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      tenantId,
      id,
      seriesId,
      version,
      `Rule ${version}`,
      "sender contains bank",
      "{}",
      enabled ? 1 : 0,
      NOW,
    ],
  );
}

describe.skipIf(sqlite === undefined)("local sorting work", () => {
  it("has no work on a fresh store", async () => {
    const { close, store } = localStoreDouble();
    try {
      await expect(hasLocalSortingWork(store, TENANT)).resolves.toBe(false);
    } finally {
      close();
    }
  });

  it("has work when the latest revision of a rule is enabled", async () => {
    const { close, store } = localStoreDouble();
    try {
      await insertRule(store, "rule-1", "series-1", 1, true);
      await expect(hasLocalSortingWork(store, TENANT)).resolves.toBe(true);
    } finally {
      close();
    }
  });

  it("has no work when the latest revision paused the only rule", async () => {
    const { close, store } = localStoreDouble();
    try {
      await insertRule(store, "rule-1", "series-1", 1, true);
      await insertRule(store, "rule-2", "series-1", 2, false);
      await expect(hasLocalSortingWork(store, TENANT)).resolves.toBe(false);
    } finally {
      close();
    }
  });

  it("has work when another rule stays enabled", async () => {
    const { close, store } = localStoreDouble();
    try {
      await insertRule(store, "rule-1", "series-1", 1, true);
      await insertRule(store, "rule-2", "series-1", 2, false);
      await insertRule(store, "rule-3", "series-2", 1, true);
      await expect(hasLocalSortingWork(store, TENANT)).resolves.toBe(true);
    } finally {
      close();
    }
  });

  it("has work when a capture is still waiting on a model", async () => {
    const { close, store } = localStoreDouble();
    try {
      await store.runAsync(
        `INSERT INTO filing_waiting
           (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [TENANT, "item-1", "rule-1", "key", NOW, TENANT],
      );
      await expect(hasLocalSortingWork(store, TENANT)).resolves.toBe(true);
    } finally {
      close();
    }
  });

  it("ignores another profile's rules and pending rows", async () => {
    const { close, store } = localStoreDouble();
    try {
      await insertRule(store, "rule-1", "series-1", 1, true, "other-profile");
      await store.runAsync(
        `INSERT INTO filing_pending
           (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["other-profile", "item-1", "rule-1", "key", NOW, "other-profile"],
      );
      await expect(hasLocalSortingWork(store, TENANT)).resolves.toBe(false);
    } finally {
      close();
    }
  });
});
