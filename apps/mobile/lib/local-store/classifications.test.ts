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

const { recordLocalClassifications } = await import("./classifications");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./node-sqlite");

const sqlite = await loadNodeSqlite();
const TENANT = "profile-local";
const CAPTURE = "capture-1";
const RULE = "rule-1";
const CATEGORY = "category-1";
const NOW = "2027-01-01T10:00:00.000Z";

function localStoreDouble() {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  return nodeSqliteLocalStore(sqlite);
}

type ClassificationRow = {
  category_id: string | null;
  confidence: number | null;
  filter_rule_id: string | null;
  method: string;
  model: string | null;
  origin: string;
  superseded_at: string | null;
};

async function currentRows(
  store: Awaited<ReturnType<typeof localStoreDouble>>["store"],
): Promise<ClassificationRow[]> {
  return store.getAllAsync<ClassificationRow>(
    `SELECT category_id, confidence, filter_rule_id, method, model, origin, superseded_at
       FROM classifications
      WHERE tenant_id = ? AND source_item_id = ?
      ORDER BY created_at ASC, id ASC`,
    [TENANT, CAPTURE],
  );
}

describe.skipIf(sqlite === undefined)("local classification storage", () => {
  it("writes a deterministic device filing and supersedes it on re-filing", async () => {
    const { close, store } = localStoreDouble();
    try {
      const first = await recordLocalClassifications(
        store,
        TENANT,
        [
          {
            categoryId: CATEGORY,
            filterRuleId: RULE,
            method: "deterministic",
            rationale: "Matched sender contains",
            sourceItemId: CAPTURE,
          },
        ],
        [],
        () => NOW,
      );
      expect(first).toEqual({ changed: 1, failed: 0 });

      const second = await recordLocalClassifications(
        store,
        TENANT,
        [
          {
            categoryId: undefined,
            filterRuleId: "rule-2",
            rationale: "Matched subject contains",
            sourceItemId: CAPTURE,
          },
        ],
        [],
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(second).toEqual({ changed: 1, failed: 0 });

      const rows = await currentRows(store);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        category_id: CATEGORY,
        confidence: 1,
        filter_rule_id: RULE,
        method: "deterministic",
        origin: "device",
        superseded_at: "2027-01-02T00:00:00.000Z",
      });
      expect(rows[1]).toMatchObject({
        category_id: null,
        confidence: 1,
        filter_rule_id: "rule-2",
        method: "deterministic",
        origin: "device",
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("writes a semantic device filing with its model and no fabricated confidence", async () => {
    const { close, store } = localStoreDouble();
    try {
      await recordLocalClassifications(
        store,
        TENANT,
        [
          {
            categoryId: CATEGORY,
            filterRuleId: RULE,
            method: "semantic",
            model: "local-model",
            rationale: undefined,
            sourceItemId: CAPTURE,
          },
        ],
        [],
        () => NOW,
      );

      const rows = await currentRows(store);
      expect(rows).toEqual([
        {
          category_id: CATEGORY,
          confidence: null,
          filter_rule_id: RULE,
          method: "semantic",
          model: "local-model",
          origin: "device",
          superseded_at: null,
        },
      ]);
    } finally {
      close();
    }
  });

  it("never overwrites or withdraws a server classification", async () => {
    const { close, store } = localStoreDouble();
    try {
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, confidence, origin, created_at)
         VALUES (?, 'server-row', ?, 'server-category', 'semantic', 0.9, 'server', ?)`,
        [TENANT, CAPTURE, NOW],
      );

      const write = await recordLocalClassifications(
        store,
        TENANT,
        [
          {
            categoryId: CATEGORY,
            filterRuleId: RULE,
            rationale: "Matched sender contains",
            sourceItemId: CAPTURE,
          },
        ],
        [{ sourceItemId: CAPTURE }],
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(write).toEqual({ changed: 0, failed: 0 });

      const rows = await currentRows(store);
      expect(rows).toEqual([
        {
          category_id: "server-category",
          confidence: 0.9,
          filter_rule_id: null,
          method: "semantic",
          model: null,
          origin: "server",
          superseded_at: null,
        },
      ]);
    } finally {
      close();
    }
  });

  it("withdraws only the current device row", async () => {
    const { close, store } = localStoreDouble();
    try {
      await recordLocalClassifications(
        store,
        TENANT,
        [
          {
            categoryId: CATEGORY,
            filterRuleId: RULE,
            rationale: undefined,
            sourceItemId: CAPTURE,
          },
        ],
        [],
        () => NOW,
      );
      const withdrawn = await recordLocalClassifications(
        store,
        TENANT,
        [],
        [{ sourceItemId: CAPTURE }],
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(withdrawn).toEqual({ changed: 1, failed: 0 });

      const rows = await currentRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.superseded_at).toBe("2027-01-02T00:00:00.000Z");
    } finally {
      close();
    }
  });
});
