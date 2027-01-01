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
const { deleteLocalFilterRule, listLocalFilterRevisions, saveLocalFilterRule } =
  await import("./filterRules");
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

  it("copies only settled model decisions to a revision with the same plan", async () => {
    const { close, store } = localStoreDouble();
    try {
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?" },
        () => NOW,
      );
      for (const [sourceItemId, decision, notSure, confidence] of [
        ["source-1", "match", 0, null],
        ["source-2", "no-match", 0, null],
        ["source-3", "undecided", 0, null],
        ["source-4", "undecided", 1, 0.6],
      ] as const) {
        await store.runAsync(
          `INSERT INTO semantic_decisions
             (tenant_id, source_item_id, filter_rule_id, decision, model, updated_at, profile_id,
              not_sure, confidence)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            TENANT,
            sourceItemId,
            first.rule.id,
            decision,
            "synthetic-model",
            NOW,
            TENANT,
            notSure,
            confidence,
          ],
        );
      }

      const renamed = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts renamed",
          intent: "Does this message contain a receipt?",
          expectedVersion: 1,
          seriesId: first.rule.seriesId,
        },
        () => "2027-01-01T11:00:00.000Z",
      );
      const copied = await store.getAllAsync<{
        confidence: number | null;
        decision: string;
        model: string | null;
        not_sure: number;
        source_item_id: string;
        updated_at: string;
      }>(
        `SELECT source_item_id, decision, model, not_sure, confidence, updated_at
           FROM semantic_decisions
          WHERE tenant_id = ? AND filter_rule_id = ?
          ORDER BY source_item_id ASC`,
        [TENANT, renamed.rule.id],
      );
      expect(copied).toEqual([
        {
          confidence: null,
          decision: "match",
          model: "synthetic-model",
          not_sure: 0,
          source_item_id: "source-1",
          updated_at: NOW,
        },
        {
          confidence: null,
          decision: "no-match",
          model: "synthetic-model",
          not_sure: 0,
          source_item_id: "source-2",
          updated_at: NOW,
        },
        {
          confidence: 0.6,
          decision: "undecided",
          model: "synthetic-model",
          not_sure: 1,
          source_item_id: "source-4",
          updated_at: NOW,
        },
      ]);

      const edited = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts renamed",
          intent: "Does this message mention an invoice?",
          expectedVersion: 2,
          seriesId: first.rule.seriesId,
        },
        () => "2027-01-01T11:01:00.000Z",
      );
      expect(
        await store.getFirstAsync<{ count: number }>(
          "SELECT COUNT(*) AS count FROM semantic_decisions WHERE tenant_id = ? AND filter_rule_id = ?",
          [TENANT, edited.rule.id],
        ),
      ).toEqual({ count: 0 });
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

  it("lets a rule keep its archived category when paused, resumed or renamed", async () => {
    const { close, store } = localStoreDouble();
    try {
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bills", intent: "sender contains bills", categoryId: bills.id },
        () => NOW,
      );
      await updateLocalCategory(store, TENANT, bills.id, { archived: true }, () => NOW);

      const paused = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bills",
          intent: "sender contains bills",
          categoryId: bills.id,
          expectedVersion: 1,
          seriesId: first.rule.seriesId,
          enabled: false,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(paused.rule).toMatchObject({
        categoryId: bills.id,
        enabled: false,
        version: 2,
      });

      const resumed = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bills",
          intent: "sender contains bills",
          categoryId: bills.id,
          expectedVersion: 2,
          seriesId: first.rule.seriesId,
          enabled: true,
        },
        () => "2027-01-03T00:00:00.000Z",
      );
      expect(resumed.rule).toMatchObject({
        categoryId: bills.id,
        enabled: true,
        version: 3,
      });

      const renamed = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bills and invoices",
          intent: "sender contains bills",
          categoryId: bills.id,
          expectedVersion: 3,
          seriesId: first.rule.seriesId,
          enabled: true,
        },
        () => "2027-01-04T00:00:00.000Z",
      );
      expect(renamed.rule).toMatchObject({
        categoryId: bills.id,
        enabled: true,
        name: "Bills and invoices",
        version: 4,
      });
    } finally {
      close();
    }
  });

  it("refuses to change a rule's target to an archived category", async () => {
    const { close, store } = localStoreDouble();
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Work", intent: "sender contains work", categoryId: work.id },
        () => NOW,
      );
      await updateLocalCategory(store, TENANT, bills.id, { archived: true }, () => NOW);

      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Work",
            intent: "sender contains work",
            categoryId: bills.id,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => NOW,
        ),
      ).rejects.toMatchObject({ reason: "unavailable" });

      const unfiled = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Unfiled", intent: "sender contains notices" },
        () => NOW,
      );
      await expect(
        saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Unfiled",
            intent: "sender contains notices",
            categoryId: bills.id,
            expectedVersion: 1,
            seriesId: unfiled.rule.seriesId,
          },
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

  it("deletes every revision with its answers and waiting rows, keeping filed messages and disclosures", async () => {
    const { close, store } = localStoreDouble();
    try {
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      const kept = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Kept", intent: "sender contains work" },
        () => NOW,
      );
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bills", intent: "sender contains bills", categoryId: bills.id },
        () => NOW,
      );
      const second = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bills renamed",
          intent: "sender contains bills",
          categoryId: bills.id,
          expectedVersion: 1,
          seriesId: first.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      await store.runAsync(
        `INSERT INTO semantic_decisions
           (tenant_id, source_item_id, filter_rule_id, decision, model, updated_at, profile_id)
         VALUES (?, 'capture-1', ?, 'match', 'model', ?, ?),
                (?, 'capture-1', ?, 'no-match', 'model', ?, ?),
                (?, 'capture-2', ?, 'no-match', 'model', ?, ?)`,
        [
          TENANT,
          first.rule.id,
          NOW,
          TENANT,
          TENANT,
          second.rule.id,
          NOW,
          TENANT,
          TENANT,
          kept.rule.id,
          NOW,
          TENANT,
        ],
      );
      await store.runAsync(
        `INSERT INTO filing_waiting
           (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
         VALUES (?, 'capture-1', ?, 'rules-key', ?, ?),
                (?, 'capture-3', ?, 'rules-key', ?, ?)`,
        [TENANT, first.rule.id, NOW, TENANT, TENANT, kept.rule.id, NOW, TENANT],
      );
      await store.runAsync(
        `INSERT INTO filing_pending
           (tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id)
         VALUES (?, 'capture-4', ?, 'rules-key', ?, ?)`,
        [TENANT, second.rule.id, NOW, TENANT],
      );
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, confidence, rationale, model,
            origin, filter_rule_id, superseded_at, created_at, profile_id, archive_id)
         VALUES (?, 'classification-1', 'capture-1', ?, 'semantic', 0.9, 'Matched', 'model',
                 'device', ?, NULL, ?, ?, 'capture-1')`,
        [TENANT, bills.id, first.rule.id, NOW, TENANT],
      );
      await store.runAsync(
        `INSERT INTO ai_disclosures
           (tenant_id, id, source_item_id, filter_rule_id, model, disclosed_fields, purpose,
            created_at, profile_id)
         VALUES (?, 'disclosure-1', 'capture-1', ?, 'model', '[]', 'filing', ?, ?)`,
        [TENANT, first.rule.id, NOW, TENANT],
      );

      await deleteLocalFilterRule(store, TENANT, first.rule.seriesId, () => NOW);

      const remainingRules = await listLocalFilterRevisions(store, TENANT);
      expect(remainingRules.map((rule) => rule.id)).toEqual([kept.rule.id]);
      const answers = await store.getAllAsync<{ filter_rule_id: string }>(
        "SELECT filter_rule_id FROM semantic_decisions WHERE tenant_id = ? ORDER BY filter_rule_id",
        [TENANT],
      );
      expect(answers).toEqual([{ filter_rule_id: kept.rule.id }]);
      const waiting = await store.getAllAsync<{ filter_rule_id: string }>(
        "SELECT filter_rule_id FROM filing_waiting WHERE tenant_id = ?",
        [TENANT],
      );
      expect(waiting).toEqual([{ filter_rule_id: kept.rule.id }]);
      const legacyPending = await store.getAllAsync<{ filter_rule_id: string }>(
        "SELECT filter_rule_id FROM filing_pending WHERE tenant_id = ?",
        [TENANT],
      );
      expect(legacyPending).toEqual([]);
      const classifications = await store.getAllAsync<{ filter_rule_id: string }>(
        "SELECT filter_rule_id FROM classifications WHERE tenant_id = ?",
        [TENANT],
      );
      expect(classifications).toEqual([{ filter_rule_id: first.rule.id }]);
      const disclosures = await store.getAllAsync<{ filter_rule_id: string }>(
        "SELECT filter_rule_id FROM ai_disclosures WHERE tenant_id = ?",
        [TENANT],
      );
      expect(disclosures).toEqual([{ filter_rule_id: first.rule.id }]);
      const tombstone = await store.getFirstAsync<{ series_id: string }>(
        "SELECT series_id FROM deleted_filter_series WHERE tenant_id = ?",
        [TENANT],
      );
      expect(tombstone).toEqual({ series_id: first.rule.seriesId });

      // Repeating the delete is safe and keeps the tombstone.
      await deleteLocalFilterRule(store, TENANT, first.rule.seriesId, () => NOW);
      expect(await listLocalFilterRevisions(store, TENANT)).toHaveLength(1);
    } finally {
      close();
    }
  });
});
