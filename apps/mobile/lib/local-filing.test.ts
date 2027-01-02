import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const shared = vi.hoisted(() => {
  const state: {
    getArchiveEnvelopes: Mock<(entries: { id: string; profileId: string }[]) => Promise<unknown[]>>;
    deriveArchivedCaptures: Mock<(options?: unknown) => Promise<unknown>>;
    notifications: Mock<(...args: unknown[]) => void>;
    readConfig: Mock<(tenantId?: string) => Promise<unknown>>;
    resolveAwaitingModel: Mock<
      (
        pending: { capture: { sourceItemId: string }; filterRuleId: string }[],
        rules: unknown,
        options: unknown,
      ) => Promise<{
        decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
        evaluated: number;
        notSure?: Map<string, Map<string, { confidence: number }>>;
      }>
    >;
    store: unknown;
  } = {
    getArchiveEnvelopes: vi.fn(),
    deriveArchivedCaptures: vi.fn(),
    notifications: vi.fn(),
    readConfig: vi.fn(),
    resolveAwaitingModel: vi.fn(),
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
vi.mock("./device-derivation", () => ({
  deriveArchivedCaptures: shared.deriveArchivedCaptures,
}));
vi.mock("./device-semantic-config", () => ({
  readDeviceSemanticConfig: shared.readConfig,
}));
vi.mock("./device-semantic-filing", () => ({
  resolveAwaitingModel: shared.resolveAwaitingModel,
}));
vi.mock("./archive-change-signal", () => ({
  notifyArchiveChanged: shared.notifications,
}));
vi.mock("../modules/relay-device-ingress", () => ({
  default: { getArchiveEnvelopes: shared.getArchiveEnvelopes },
}));

const { deleteLocalFilterRule, listLocalFilterRevisions, saveLocalFilterRule } =
  await import("./local-store/filterRules");
const { createLocalCategory, updateLocalCategory } = await import("./local-store/categories");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./local-store/node-sqlite");
const { resetLocalFilingPassForTests, runLocalFilingPass } = await import("./local-filing");

const sqlite = await loadNodeSqlite();
const TENANT = "profile-local";
const CAPTURE = "20000000-0000-4000-8000-000000000001";
const NOW = "2027-01-01T10:00:00.000Z";

type LocalStore = Parameters<typeof saveLocalFilterRule>[0];

function localStoreDouble(): { close: () => void; store: LocalStore } {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  return nodeSqliteLocalStore(sqlite);
}

async function insertCapture(
  store: LocalStore,
  options: { sender?: string; subject?: string; amount?: string } = {},
  captureId = CAPTURE,
  createdAt = NOW,
): Promise<void> {
  await store.runAsync(
    `INSERT INTO source_items
       (tenant_id, id, source, application_id, sender, subject, occurred_at, captured_at,
        attributes, created_at, profile_id, archive_id)
     VALUES (?, ?, 'notification', 'com.example.syntheticbank', ?, ?, ?, ?, '{}', ?, ?, ?)`,
    [
      TENANT,
      captureId,
      options.sender ?? "Example Bank",
      options.subject ?? "Synthetic purchase",
      createdAt,
      createdAt,
      createdAt,
      TENANT,
      captureId,
    ],
  );
  if (options.amount !== undefined) {
    await store.runAsync(
      `INSERT INTO source_facts
         (tenant_id, id, source_item_id, normalizer_version, ordinal, kind, certainty, value,
          provenance, created_at, profile_id, archive_id)
       VALUES (?, ?, ?, 1, 0, 'amount', 'certain', ?, '[]', ?, ?, ?)`,
      [
        TENANT,
        `fact-amount-${captureId}`,
        captureId,
        JSON.stringify(options.amount),
        NOW,
        TENANT,
        captureId,
      ],
    );
  }
}

function envelopeItem(id: string, body = "hello") {
  return {
    capturedAt: Date.parse(NOW),
    envelopeJson: JSON.stringify({
      attributes: {},
      body,
      capturedAt: NOW,
      id,
      occurredAt: NOW,
      sender: "Example Bank",
      source: {
        applicationId: "com.example.syntheticbank",
        externalId: `synthetic-${id}`,
        kind: "notification",
      },
      subject: "Synthetic purchase",
      schemaVersion: 1,
    }),
    id,
    profileId: TENANT,
    sourceKind: "notification",
    status: "complete",
  };
}

function captureId(index: number): string {
  return `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

async function classificationRows(store: LocalStore) {
  return store.getAllAsync<{
    category_id: string | null;
    confidence: number | null;
    filter_rule_id: string | null;
    method: string;
    model: string | null;
    origin: string;
    rationale: string | null;
    superseded_at: string | null;
  }>(
    `SELECT category_id, confidence, filter_rule_id, method, model, origin, rationale, superseded_at
       FROM classifications
      WHERE tenant_id = ? AND source_item_id = ?
      ORDER BY created_at ASC, id ASC`,
    [TENANT, CAPTURE],
  );
}

type ClassificationDbRow = {
  category_id: string | null;
  filter_rule_id: string | null;
  id: string;
  superseded_at: string | null;
  [column: string]: unknown;
};

async function allClassificationRowsFor(
  store: LocalStore,
  sourceItemId: string,
): Promise<ClassificationDbRow[]> {
  return store.getAllAsync<ClassificationDbRow>(
    `SELECT *
       FROM classifications
      WHERE tenant_id = ? AND source_item_id = ?
      ORDER BY created_at ASC, id ASC`,
    [TENANT, sourceItemId],
  );
}

async function fileCaptureInArchivedCategory(store: LocalStore) {
  await insertCapture(store);
  const trips = await createLocalCategory(store, TENANT, { slug: "trips", name: "Trips" });
  const saved = await saveLocalFilterRule(
    store,
    TENANT,
    { name: "Trips rule", intent: "sender contains bank", categoryId: trips.id },
    () => NOW,
  );
  expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
  await updateLocalCategory(store, TENANT, trips.id, { archived: true }, () => NOW);
  return { saved, trips };
}

beforeEach(() => {
  resetLocalFilingPassForTests();
  vi.clearAllMocks();
  shared.deriveArchivedCaptures.mockResolvedValue({
    derived: 0,
    notDerivable: 0,
    skipped: 0,
  });
  shared.getArchiveEnvelopes.mockResolvedValue([]);
  shared.readConfig.mockResolvedValue(undefined);
  shared.resolveAwaitingModel.mockResolvedValue({
    decisions: new Map(),
    evaluated: 0,
  });
});

afterEach(() => {
  resetLocalFilingPassForTests();
});

describe.skipIf(sqlite === undefined)("local filing pass", () => {
  it("files a capture with a local rule and changes nothing on the next pass", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", categoryId: work.id },
        () => NOW,
      );

      const result = await runLocalFilingPass();
      expect(result).toEqual({ changed: 1, failed: 0, profiles: 1 });
      expect(shared.notifications).toHaveBeenCalledWith("all");

      const rows = await classificationRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: work.id,
        confidence: 1,
        filter_rule_id: saved.rule.id,
        method: "deterministic",
        model: null,
        origin: "device",
        rationale: "Matched sender contains",
        superseded_at: null,
      });

      shared.notifications.mockClear();
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(shared.notifications).not.toHaveBeenCalled();
      expect(await classificationRows(store)).toHaveLength(1);
      expect(shared.getArchiveEnvelopes).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("keeps messages already filed in an archived category and sends new matches to Unfiled", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", categoryId: work.id },
        () => NOW,
      );
      expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });

      await updateLocalCategory(store, TENANT, work.id, { archived: true }, () => NOW);
      const second = captureId(2);
      await insertCapture(store, {}, second, "2027-01-02T00:00:00.000Z");
      expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });

      let rows = await store.getAllAsync<{
        category_id: string | null;
        filter_rule_id: string | null;
        source_item_id: string;
      }>(
        `SELECT category_id, filter_rule_id, source_item_id
           FROM classifications
          WHERE tenant_id = ? AND superseded_at IS NULL
          ORDER BY source_item_id ASC`,
        [TENANT],
      );
      expect(rows).toEqual([
        { category_id: work.id, filter_rule_id: saved.rule.id, source_item_id: CAPTURE },
        { category_id: null, filter_rule_id: saved.rule.id, source_item_id: second },
      ]);

      await updateLocalCategory(store, TENANT, work.id, { archived: false }, () => NOW);
      const third = captureId(3);
      await insertCapture(store, {}, third, "2027-01-03T00:00:00.000Z");
      expect(await runLocalFilingPass()).toMatchObject({ changed: 2, failed: 0 });
      rows = await store.getAllAsync(
        `SELECT category_id, filter_rule_id, source_item_id
           FROM classifications
          WHERE tenant_id = ? AND superseded_at IS NULL
          ORDER BY source_item_id ASC`,
        [TENANT],
      );
      expect(rows).toEqual([
        { category_id: work.id, filter_rule_id: saved.rule.id, source_item_id: CAPTURE },
        { category_id: work.id, filter_rule_id: saved.rule.id, source_item_id: second },
        { category_id: work.id, filter_rule_id: saved.rule.id, source_item_id: third },
      ]);
    } finally {
      close();
    }
  });

  it("keeps archived messages filed, leaves new matches unfiled, and files again after restore", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const later = captureId(2);
      const restored = captureId(3);
      const rowsFor = (sourceItemId: string) =>
        store.getAllAsync<{
          category_id: string | null;
          filter_rule_id: string | null;
          superseded_at: string | null;
        }>(
          `SELECT category_id, filter_rule_id, superseded_at
             FROM classifications
            WHERE tenant_id = ? AND source_item_id = ?
            ORDER BY created_at ASC, id ASC`,
          [TENANT, sourceItemId],
        );

      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", categoryId: work.id },
        () => NOW,
      );
      await runLocalFilingPass();

      await updateLocalCategory(store, TENANT, work.id, { archived: true }, () => NOW);
      await insertCapture(store, {}, later, "2027-01-02T00:00:00.000Z");
      expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });

      const originalRows = await rowsFor(CAPTURE);
      expect(originalRows).toHaveLength(1);
      expect(originalRows[0]).toMatchObject({
        category_id: work.id,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });
      const laterRows = await rowsFor(later);
      expect(laterRows).toHaveLength(1);
      expect(laterRows[0]).toMatchObject({
        category_id: null,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });

      await updateLocalCategory(store, TENANT, work.id, { archived: false }, () => NOW);
      await insertCapture(store, {}, restored, "2027-01-03T00:00:00.000Z");
      expect(await runLocalFilingPass()).toMatchObject({ changed: 2, failed: 0 });
      const restoredRows = await rowsFor(restored);
      expect(restoredRows).toHaveLength(1);
      expect(restoredRows[0]).toMatchObject({
        category_id: work.id,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });
      const refiledRows = await rowsFor(later);
      expect(refiledRows).toHaveLength(2);
      expect(refiledRows[1]).toMatchObject({
        category_id: work.id,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("leaves a filed message untouched in an archived category when its rule is paused", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const { saved, trips } = await fileCaptureInArchivedCategory(store);
      const before = await allClassificationRowsFor(store, CAPTURE);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({
        category_id: trips.id,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });

      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          enabled: false,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );

      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual(before);
    } finally {
      close();
    }
  });

  it("leaves a filed message untouched in an archived category when its rule is enabled again", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const { saved, trips } = await fileCaptureInArchivedCategory(store);
      const before = await allClassificationRowsFor(store, CAPTURE);
      expect(before).toHaveLength(1);

      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          enabled: false,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          enabled: true,
          expectedVersion: 2,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-03T00:00:00.000Z",
      );

      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual(before);
    } finally {
      close();
    }
  });

  it("leaves a filed message untouched in an archived category when its rule is renamed", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const { saved, trips } = await fileCaptureInArchivedCategory(store);
      const before = await allClassificationRowsFor(store, CAPTURE);
      expect(before).toHaveLength(1);

      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips archive rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );

      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual(before);
    } finally {
      close();
    }
  });

  it("does not let another rule move a message filed in an archived category", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const { trips } = await fileCaptureInArchivedCategory(store);
      const before = await allClassificationRowsFor(store, CAPTURE);
      expect(before).toHaveLength(1);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "A other rule", intent: "sender contains bank", categoryId: work.id },
        () => "2027-01-02T00:00:00.000Z",
      );
      const fresh = captureId(2);
      await insertCapture(store, {}, fresh, "2027-01-03T00:00:00.000Z");

      expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual(before);
      const freshRows = await allClassificationRowsFor(store, fresh);
      expect(freshRows).toHaveLength(1);
      expect(freshRows[0]).toMatchObject({
        category_id: work.id,
        superseded_at: null,
      });
      expect(before[0]).toMatchObject({ category_id: trips.id, superseded_at: null });
    } finally {
      close();
    }
  });

  it("files an archived-window match to its category on the first pass after restore", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const trips = await createLocalCategory(store, TENANT, { slug: "trips", name: "Trips" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Trips rule", intent: "sender contains bank", categoryId: trips.id },
        () => NOW,
      );
      await updateLocalCategory(store, TENANT, trips.id, { archived: true }, () => NOW);

      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      let rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: null,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });

      await updateLocalCategory(store, TENANT, trips.id, { archived: false }, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.superseded_at).not.toBeNull();
      expect(rows[1]).toMatchObject({
        category_id: trips.id,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
    } finally {
      close();
    }
  });

  it("files an archived-window match under the renamed rule on the first pass after restore", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const trips = await createLocalCategory(store, TENANT, { slug: "trips", name: "Trips" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Trips rule", intent: "sender contains bank", categoryId: trips.id },
        () => NOW,
      );
      await updateLocalCategory(store, TENANT, trips.id, { archived: true }, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const renamed = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips archive rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      let rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows.at(-1)).toMatchObject({
        category_id: null,
        filter_rule_id: renamed.rule.id,
        superseded_at: null,
      });

      await updateLocalCategory(store, TENANT, trips.id, { archived: false }, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows.at(-1)).toMatchObject({
        category_id: trips.id,
        filter_rule_id: renamed.rule.id,
        superseded_at: null,
      });
      expect(rows.filter((row) => row.superseded_at === null)).toHaveLength(1);
    } finally {
      close();
    }
  });

  it("leaves filing marks of other captures untouched when restoring a category", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const trips = await createLocalCategory(store, TENANT, { slug: "trips", name: "Trips" });
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Trips rule", intent: "sender contains bank", categoryId: trips.id },
        () => NOW,
      );
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Work rule", intent: "sender contains work", categoryId: work.id },
        () => NOW,
      );
      await updateLocalCategory(store, TENANT, trips.id, { archived: true }, () => NOW);
      await insertCapture(store, { sender: "Example Bank" }, captureId(1), NOW);
      await insertCapture(store, { sender: "Work Alerts" }, captureId(2), NOW);
      await insertCapture(store, { sender: "Nobody" }, captureId(3), NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 2, failed: 0, profiles: 1 });

      const marks = () =>
        store.getAllAsync<{ source_item_id: string }>(
          `SELECT source_item_id FROM filing_marks
            WHERE tenant_id = ?
            ORDER BY source_item_id ASC`,
          [TENANT],
        );
      const before = await marks();
      expect(before.map((row) => row.source_item_id)).toEqual([
        captureId(1),
        captureId(2),
        captureId(3),
      ]);

      await updateLocalCategory(store, TENANT, trips.id, { archived: false }, () => NOW);
      expect(await marks()).toEqual(before.slice(1));

      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const after = await marks();
      expect(after.map((row) => row.source_item_id)).toEqual([
        captureId(1),
        captureId(2),
        captureId(3),
      ]);
      const filed = await store.getAllAsync<{
        category_id: string | null;
        source_item_id: string;
        superseded_at: string | null;
      }>(
        `SELECT source_item_id, category_id, superseded_at
           FROM classifications
          WHERE tenant_id = ? AND superseded_at IS NULL
          ORDER BY source_item_id ASC`,
        [TENANT],
      );
      expect(filed).toEqual([
        { category_id: trips.id, source_item_id: captureId(1), superseded_at: null },
        { category_id: work.id, source_item_id: captureId(2), superseded_at: null },
      ]);
    } finally {
      close();
    }
  });

  it("keeps an archived-window match Unfiled after restore while its rule is paused", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const trips = await createLocalCategory(store, TENANT, { slug: "trips", name: "Trips" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Trips rule", intent: "sender contains bank", categoryId: trips.id },
        () => NOW,
      );
      await updateLocalCategory(store, TENANT, trips.id, { archived: true }, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          enabled: false,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );

      await updateLocalCategory(store, TENANT, trips.id, { archived: false }, () => NOW);
      await runLocalFilingPass();
      const current = await store.getAllAsync<{ category_id: string | null }>(
        `SELECT category_id FROM classifications
          WHERE tenant_id = ? AND source_item_id = ? AND superseded_at IS NULL`,
        [TENANT, CAPTURE],
      );
      expect(current).toEqual([]);
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
    } finally {
      close();
    }
  });

  it("does not rewrite a no-category rule's message after an unrelated rule save", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Needs attention", intent: "sender contains bank" },
        () => NOW,
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      let rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: null,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });

      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Invoice", intent: "sender contains invoice", categoryId: work.id },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: null,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("withdraws a no-category rule's message when the rule is paused", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Needs attention", intent: "sender contains bank" },
        () => NOW,
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toHaveLength(1);

      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Needs attention",
          intent: "sender contains bank",
          enabled: false,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const current = await store.getAllAsync<{ category_id: string | null }>(
        `SELECT category_id FROM classifications
          WHERE tenant_id = ? AND source_item_id = ? AND superseded_at IS NULL`,
        [TENANT, CAPTURE],
      );
      expect(current).toEqual([]);
    } finally {
      close();
    }
  });

  it("still withdraws a filed message when its rule is paused", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", categoryId: work.id },
        () => NOW,
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });

      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bank",
          intent: "sender contains bank",
          categoryId: work.id,
          enabled: false,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const current = await store.getAllAsync<{ category_id: string | null }>(
        `SELECT category_id FROM classifications
          WHERE tenant_id = ? AND source_item_id = ? AND superseded_at IS NULL`,
        [TENANT, CAPTURE],
      );
      expect(current).toEqual([]);
    } finally {
      close();
    }
  });

  it("keeps a filed message after its rule is deleted until a live rule matches", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", categoryId: work.id },
        () => NOW,
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });

      await deleteLocalFilterRule(store, TENANT, saved.rule.seriesId, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      const kept = await allClassificationRowsFor(store, CAPTURE);
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({
        category_id: work.id,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toHaveLength(1);

      const live = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bills", intent: "sender contains bank", categoryId: bills.id },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.superseded_at).not.toBeNull();
      expect(rows[1]).toMatchObject({
        category_id: bills.id,
        filter_rule_id: live.rule.id,
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("keeps a message filed by a model rule after that rule is deleted", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const receipts = await createLocalCategory(store, TENANT, {
        slug: "receipts",
        name: "Receipts",
      });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts",
          intent: 'app in com.example.syntheticbank and "Does this message contain a receipt?"',
          categoryId: receipts.id,
        },
        () => NOW,
      );
      expect(saved.rule.plan.semantic).toBeDefined();
      shared.readConfig.mockResolvedValue({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      shared.getArchiveEnvelopes.mockResolvedValue([
        {
          capturedAt: Date.parse(NOW),
          envelopeJson: JSON.stringify({
            attributes: {},
            body: "Your receipt for 14.20 USD is attached",
            capturedAt: NOW,
            id: CAPTURE,
            occurredAt: NOW,
            sender: "Example Bank",
            source: {
              applicationId: "com.example.syntheticbank",
              externalId: "synthetic-1",
              kind: "notification",
            },
            subject: "Synthetic purchase",
            schemaVersion: 1,
          }),
          id: CAPTURE,
          profileId: TENANT,
          sourceKind: "notification",
          status: "complete",
        },
      ]);
      shared.resolveAwaitingModel.mockResolvedValue({
        decisions: new Map([[CAPTURE, new Map([[saved.rule.id, "match"]])]]),
        evaluated: 1,
      });
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });

      await deleteLocalFilterRule(store, TENANT, saved.rule.seriesId, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      const rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: receipts.id,
        filter_rule_id: saved.rule.id,
        method: "semantic",
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("files a message under the new rule revision after restoring its archived category", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const { saved, trips } = await fileCaptureInArchivedCategory(store);
      const original = await allClassificationRowsFor(store, CAPTURE);
      expect(original).toHaveLength(1);
      const renamed = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips archive rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual(original);

      await updateLocalCategory(store, TENANT, trips.id, { archived: false }, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        id: original[0]?.id,
        category_id: trips.id,
        filter_rule_id: saved.rule.id,
      });
      expect(rows[0]?.superseded_at).not.toBeNull();
      expect(rows[1]).toMatchObject({
        category_id: trips.id,
        filter_rule_id: renamed.rule.id,
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("withdraws a message after restoring its archived category while the rule is paused", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const { saved, trips } = await fileCaptureInArchivedCategory(store);
      const original = await allClassificationRowsFor(store, CAPTURE);
      expect(original).toHaveLength(1);
      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips rule",
          intent: "sender contains bank",
          categoryId: trips.id,
          enabled: false,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual(original);

      await updateLocalCategory(store, TENANT, trips.id, { archived: false }, () => NOW);
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const rows = await allClassificationRowsFor(store, CAPTURE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: original[0]?.id,
        category_id: trips.id,
        filter_rule_id: saved.rule.id,
      });
      expect(rows[0]?.superseded_at).not.toBeNull();
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
    } finally {
      close();
    }
  });

  it("saves a text-rule result before waiting on a model", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const bank = await createLocalCategory(store, TENANT, { slug: "bank", name: "Bank" });
      const ai = await createLocalCategory(store, TENANT, { slug: "ai", name: "Ai" });
      const plain = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Alpha", intent: "sender contains shop", categoryId: bank.id },
        () => NOW,
      );
      const semantic = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Zeta", intent: "Does this message contain a receipt?", categoryId: ai.id },
        () => NOW,
      );
      expect(semantic.rule.plan.semantic).toBeDefined();
      const textCapture = captureId(2);
      const modelCapture = captureId(1);
      await insertCapture(
        store,
        { sender: "Example Shop", subject: "Receipt" },
        textCapture,
        new Date(Date.parse(NOW) + 2_000).toISOString(),
      );
      await insertCapture(
        store,
        { sender: "Example Bank", subject: "Synthetic purchase" },
        modelCapture,
        new Date(Date.parse(NOW) + 1_000).toISOString(),
      );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      let release!: (value: {
        decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
        evaluated: number;
      }) => void;
      shared.resolveAwaitingModel.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );

      const pass = runLocalFilingPass();
      await vi.waitFor(() => expect(shared.resolveAwaitingModel).toHaveBeenCalledTimes(1));

      // The model call is still hanging, and the text rule's row is already saved, marked and
      // announced to archive readers.
      expect(shared.notifications).toHaveBeenCalledTimes(1);
      expect(shared.notifications).toHaveBeenCalledWith("all");
      const savedText = (await allClassificationRowsFor(store, textCapture)).filter(
        (row) => row.superseded_at === null,
      );
      expect(savedText).toMatchObject([
        {
          category_id: bank.id,
          filter_rule_id: plain.rule.id,
          method: "deterministic",
          origin: "device",
        },
      ]);
      expect(
        await store.getFirstAsync<{ count: number }>(
          "SELECT COUNT(*) AS count FROM filing_marks WHERE tenant_id = ? AND source_item_id = ?",
          [TENANT, textCapture],
        ),
      ).toEqual({ count: 1 });
      expect(await allClassificationRowsFor(store, modelCapture)).toHaveLength(0);

      release({
        decisions: new Map([[modelCapture, new Map([[semantic.rule.id, "match"]])]]),
        evaluated: 1,
      });
      await expect(pass).resolves.toMatchObject({ failed: 0 });
      const savedModel = (await allClassificationRowsFor(store, modelCapture)).filter(
        (row) => row.superseded_at === null,
      );
      expect(savedModel).toMatchObject([
        {
          category_id: ai.id,
          filter_rule_id: semantic.rule.id,
          method: "semantic",
          model: "synthetic-model",
        },
      ]);
      // One announcement for the text stage and one for the model answer, none repeated at the end.
      expect(shared.notifications).toHaveBeenCalledTimes(2);
    } finally {
      close();
    }
  });

  it("saves each model answer before the next model call finishes", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      const older = captureId(1);
      const newer = captureId(2);
      await insertCapture(store, {}, older, new Date(Date.parse(NOW) + 1_000).toISOString());
      await insertCapture(store, {}, newer, new Date(Date.parse(NOW) + 2_000).toISOString());
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      let releaseSecond!: (value: {
        decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
        evaluated: number;
      }) => void;
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          const entry = pending[0];
          if (entry.capture.sourceItemId === newer) {
            return Promise.resolve({
              decisions: new Map([[newer, new Map([[entry.filterRuleId, "match" as const]])]]),
              evaluated: 1,
            });
          }
          return new Promise((resolve) => {
            releaseSecond = resolve;
          });
        },
      );

      const pass = runLocalFilingPass();
      await vi.waitFor(() => expect(shared.resolveAwaitingModel).toHaveBeenCalledTimes(2));

      // The first answer is on disk while the second capture's call is still in flight.
      const firstRows = (await allClassificationRowsFor(store, newer)).filter(
        (row) => row.superseded_at === null,
      );
      expect(firstRows).toMatchObject([
        {
          category_id: work.id,
          filter_rule_id: saved.rule.id,
          method: "semantic",
          model: "synthetic-model",
        },
      ]);
      expect(
        await store.getAllAsync<{ decision: string; source_item_id: string }>(
          "SELECT source_item_id, decision FROM semantic_decisions WHERE tenant_id = ?",
          [TENANT],
        ),
      ).toEqual([{ decision: "match", source_item_id: newer }]);
      expect(
        (await allClassificationRowsFor(store, older)).filter((row) => row.superseded_at === null),
      ).toHaveLength(0);

      releaseSecond({
        decisions: new Map([[older, new Map([[saved.rule.id, "no-match"]])]]),
        evaluated: 1,
      });
      await expect(pass).resolves.toMatchObject({ failed: 0 });
      expect(
        await store.getAllAsync<{ decision: string; source_item_id: string }>(
          "SELECT source_item_id, decision FROM semantic_decisions WHERE tenant_id = ? ORDER BY source_item_id ASC",
          [TENANT],
        ),
      ).toEqual([
        { decision: "no-match", source_item_id: older },
        { decision: "match", source_item_id: newer },
      ]);
    } finally {
      close();
    }
  });

  it("re-checks for newer arrivals between model calls and asks them next", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      const older = captureId(1);
      const newer = captureId(2);
      const arrival = captureId(3);
      await insertCapture(store, {}, older, new Date(Date.parse(NOW) + 1_000).toISOString());
      await insertCapture(store, {}, newer, new Date(Date.parse(NOW) + 2_000).toISOString());
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      let releaseFirst!: (value: {
        decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
        evaluated: number;
      }) => void;
      const asked: string[] = [];
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          const entry = pending[0];
          asked.push(entry.capture.sourceItemId);
          if (entry.capture.sourceItemId === newer) {
            return new Promise((resolve) => {
              releaseFirst = resolve;
            });
          }
          return Promise.resolve({
            decisions: new Map([
              [entry.capture.sourceItemId, new Map([[entry.filterRuleId, "no-match" as const]])],
            ]),
            evaluated: 1,
          });
        },
      );

      const pass = runLocalFilingPass();
      await vi.waitFor(() => expect(shared.resolveAwaitingModel).toHaveBeenCalledTimes(1));
      expect(asked).toEqual([newer]);

      await insertCapture(
        store,
        { subject: "Synthetic later arrival" },
        arrival,
        new Date(Date.parse(NOW) + 3_000).toISOString(),
      );
      releaseFirst({
        decisions: new Map([[newer, new Map([[saved.rule.id, "no-match"]])]]),
        evaluated: 1,
      });
      await expect(pass).resolves.toMatchObject({ failed: 0 });

      expect(asked).toEqual([newer, arrival, older]);
      expect(
        await store.getAllAsync<{ decision: string; source_item_id: string }>(
          "SELECT source_item_id, decision FROM semantic_decisions WHERE tenant_id = ? ORDER BY source_item_id ASC",
          [TENANT],
        ),
      ).toEqual([
        { decision: "no-match", source_item_id: older },
        { decision: "no-match", source_item_id: newer },
        { decision: "no-match", source_item_id: arrival },
      ]);
    } finally {
      close();
    }
  });

  it("keeps filing when the re-check derivation fails", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const shop = await createLocalCategory(store, TENANT, { slug: "shop", name: "Shop" });
      const receipts = await createLocalCategory(store, TENANT, {
        slug: "receipts",
        name: "Receipts",
      });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Alpha", intent: "sender contains shop", categoryId: shop.id },
        () => NOW,
      );
      const semantic = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Zeta", intent: "Does this message contain a receipt?", categoryId: receipts.id },
        () => NOW,
      );
      const older = captureId(1);
      const newer = captureId(2);
      const arrival = captureId(3);
      await insertCapture(store, {}, older, new Date(Date.parse(NOW) + 1_000).toISOString());
      await insertCapture(store, {}, newer, new Date(Date.parse(NOW) + 2_000).toISOString());
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      shared.deriveArchivedCaptures.mockRejectedValueOnce(new Error("synthetic derive failure"));
      const pendingCalls: { filterRuleId: string; sourceItemId: string }[] = [];
      const releases: Array<
        (value: {
          decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
          evaluated: number;
        }) => void
      > = [];
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          const entry = pending[0];
          pendingCalls.push({
            filterRuleId: entry.filterRuleId,
            sourceItemId: entry.capture.sourceItemId,
          });
          return new Promise((resolve) => {
            releases.push(resolve);
          });
        },
      );

      const pass = runLocalFilingPass();
      await vi.waitFor(() => expect(pendingCalls).toHaveLength(1));
      expect(pendingCalls[0]?.sourceItemId).toBe(newer);
      await insertCapture(
        store,
        { sender: "Example Shop" },
        arrival,
        new Date(Date.parse(NOW) + 3_000).toISOString(),
      );
      releases[0]({
        decisions: new Map([[newer, new Map([[semantic.rule.id, "no-match" as const]])]]),
        evaluated: 1,
      });

      await vi.waitFor(() => expect(pendingCalls).toHaveLength(2));
      expect(pendingCalls[1]?.sourceItemId).toBe(older);
      expect(shared.deriveArchivedCaptures).toHaveBeenCalledWith({
        stopAtFirstUnchangedPage: true,
      });
      expect(
        (await allClassificationRowsFor(store, arrival)).filter(
          (row) => row.superseded_at === null,
        ),
      ).toMatchObject([{ category_id: shop.id, method: "deterministic" }]);

      releases[1]({
        decisions: new Map([[older, new Map([[semantic.rule.id, "no-match" as const]])]]),
        evaluated: 1,
      });
      await expect(pass).resolves.toMatchObject({ failed: 0 });
    } finally {
      close();
    }
  });

  it("loads source facts only for the rows being filed", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "bank", name: "Bank" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", categoryId: work.id },
        () => NOW,
      );
      await insertCapture(store, { amount: "10" }, captureId(1), NOW);
      await insertCapture(store, { amount: "20" }, captureId(2), NOW);
      await runLocalFilingPass();

      const spy = vi.spyOn(store, "getAllAsync");
      const fresh = captureId(3);
      await insertCapture(
        store,
        { amount: "30" },
        fresh,
        new Date(Date.parse(NOW) + 3_000).toISOString(),
      );
      await runLocalFilingPass();
      const factCalls = spy.mock.calls.filter(
        ([sql]) => typeof sql === "string" && sql.includes("FROM source_facts"),
      );
      expect(factCalls).toHaveLength(1);
      expect(factCalls[0]?.[1]).toEqual([TENANT, fresh]);
      expect(String(factCalls[0]?.[0])).toContain("source_item_id IN");
      spy.mockRestore();
    } finally {
      close();
    }
  });

  it("keeps archived captures out of model slots and leaves their envelopes unread", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store, {}, captureId(1), NOW);
      const trips = await createLocalCategory(store, TENANT, { slug: "trips", name: "Trips" });
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const tripsRule = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Trips", intent: "sender contains bank", categoryId: trips.id },
        () => NOW,
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Trips",
          intent: "sender contains bank",
          categoryId: trips.id,
          enabled: false,
          expectedVersion: 1,
          seriesId: tripsRule.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      const semantic = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts",
          intent: "Does this message contain a receipt?",
          categoryId: work.id,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(semantic.rule.plan.semantic).toBeDefined();
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      const archivedPending = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
        [TENANT, CAPTURE],
      );
      expect(archivedPending?.count).toBe(1);
      const archivedRows = await allClassificationRowsFor(store, CAPTURE);
      expect(archivedRows).toHaveLength(1);
      const archivedMarks = await store.getAllAsync(
        "SELECT * FROM filing_marks WHERE tenant_id = ? AND source_item_id = ?",
        [TENANT, CAPTURE],
      );
      expect(archivedMarks).toHaveLength(1);

      await updateLocalCategory(store, TENANT, trips.id, { archived: true }, () => NOW);
      for (let index = 1; index <= 9; index += 1) {
        await insertCapture(
          store,
          {},
          captureId(index + 1),
          new Date(Date.parse(NOW) + index * 1000).toISOString(),
        );
      }
      shared.readConfig.mockResolvedValue({
        allowExisting: true,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.getArchiveEnvelopes.mockClear();
      const asked: string[] = [];
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          for (const entry of pending) asked.push(entry.capture.sourceItemId);
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, "no-match" as const]]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );
      const requestedIds = (): string[] =>
        shared.getArchiveEnvelopes.mock.calls.flatMap((call: unknown[]) =>
          ((call[0] as { id: string }[]) ?? []).map((entry) => entry.id),
        );

      await runLocalFilingPass();
      await runLocalFilingPass();

      expect(asked).toEqual(Array.from({ length: 9 }, (_entry, index) => captureId(10 - index)));
      expect(requestedIds()).not.toContain(CAPTURE);
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual(archivedRows);
      expect(
        await store.getAllAsync(
          "SELECT * FROM filing_marks WHERE tenant_id = ? AND source_item_id = ?",
          [TENANT, CAPTURE],
        ),
      ).toEqual(archivedMarks);
      const stillPending = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
        [TENANT, CAPTURE],
      );
      expect(stillPending?.count).toBe(1);
    } finally {
      close();
    }
  });

  it("files a notification capture whose sender exists only as a derived fact", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await store.runAsync(
        `INSERT INTO source_items
           (tenant_id, id, source, application_id, sender, subject, occurred_at, captured_at,
            attributes, created_at, profile_id, archive_id)
         VALUES (?, ?, 'notification', 'com.redsteadz.notificationfixture', NULL, ?, ?, ?,
                 '{"sender":"Probe Sender"}', ?, ?, ?)`,
        [TENANT, CAPTURE, "Rule test package", NOW, NOW, NOW, TENANT, CAPTURE],
      );
      await store.runAsync(
        `INSERT INTO source_facts
           (tenant_id, id, source_item_id, normalizer_version, ordinal, kind, certainty, value,
            provenance, created_at, profile_id, archive_id)
         VALUES (?, ?, ?, 1, 0, 'sender', 'certain', ?, '[{"field":"attributes.sender"}]', ?, ?, ?)`,
        [
          TENANT,
          `fact-sender-${CAPTURE}`,
          CAPTURE,
          JSON.stringify("Probe Sender"),
          NOW,
          TENANT,
          CAPTURE,
        ],
      );
      const deliveries = await createLocalCategory(store, TENANT, {
        slug: "probe-deliveries",
        name: "Probe Deliveries",
      });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "ProbeRule", intent: "sent by Probe Sender", categoryId: deliveries.id },
        () => NOW,
      );

      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const rows = await classificationRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: deliveries.id,
        filter_rule_id: saved.rule.id,
        origin: "device",
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("re-files when a rule changes and withdraws when its newest revision is disabled", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const bills = await createLocalCategory(store, TENANT, { slug: "bills", name: "Bills" });
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank", categoryId: work.id },
        () => NOW,
      );
      await runLocalFilingPass();

      const second = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bank",
          intent: "sender contains bank",
          categoryId: bills.id,
          expectedVersion: 1,
          seriesId: first.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toMatchObject({ changed: 1 });
      let rows = await classificationRows(store);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        category_id: bills.id,
        filter_rule_id: second.rule.id,
        superseded_at: null,
      });
      expect(rows[0]?.superseded_at).not.toBeNull();

      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Bank",
          intent: "sender contains bank",
          categoryId: bills.id,
          enabled: false,
          expectedVersion: 2,
          seriesId: first.rule.seriesId,
        },
        () => "2027-01-03T00:00:00.000Z",
      );
      expect(await runLocalFilingPass()).toMatchObject({ changed: 1 });
      rows = await classificationRows(store);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.superseded_at !== null)).toBe(true);
    } finally {
      close();
    }
  });

  it("leaves a server-authored classification in place", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      await store.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, confidence, origin, created_at)
         VALUES (?, 'server-row', ?, 'server-category', 'semantic', 0.9, 'server', ?)`,
        [TENANT, CAPTURE, NOW],
      );
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Bank", intent: "sender contains bank" },
        () => NOW,
      );

      expect(await runLocalFilingPass()).toMatchObject({ changed: 0 });
      const rows = await classificationRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: "server-category",
        filter_rule_id: null,
        origin: "server",
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("reads the archived envelope only when a rule references the body", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Invoice", intent: "body contains invoice", categoryId: work.id },
        () => NOW,
      );
      shared.getArchiveEnvelopes.mockResolvedValueOnce([
        {
          capturedAt: Date.parse(NOW),
          envelopeJson: JSON.stringify({
            attributes: {},
            body: "Your invoice is ready",
            capturedAt: NOW,
            id: CAPTURE,
            occurredAt: NOW,
            sender: "Example Bank",
            source: {
              applicationId: "com.example.syntheticbank",
              externalId: "synthetic-1",
              kind: "notification",
            },
            subject: "Synthetic purchase",
            schemaVersion: 1,
          }),
          id: CAPTURE,
          profileId: TENANT,
          sourceKind: "notification",
          status: "complete",
        },
      ]);

      expect(await runLocalFilingPass()).toMatchObject({ changed: 1 });
      expect(shared.getArchiveEnvelopes).toHaveBeenCalledWith([{ id: CAPTURE, profileId: TENANT }]);
      const rows = await classificationRows(store);
      expect(rows[0]).toMatchObject({
        category_id: work.id,
        filter_rule_id: saved.rule.id,
        method: "deterministic",
      });
    } finally {
      close();
    }
  });

  it("records a semantic filing with its method and model after the device model answers", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "work", name: "Work" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts",
          intent: "Does this message contain a receipt?",
          categoryId: work.id,
        },
        () => NOW,
      );
      expect(saved.rule.plan.semantic).toBeDefined();
      shared.getArchiveEnvelopes.mockResolvedValueOnce([
        {
          capturedAt: Date.parse(NOW),
          envelopeJson: JSON.stringify({
            attributes: {},
            body: "Your receipt for 14.20 USD is attached",
            capturedAt: NOW,
            id: CAPTURE,
            occurredAt: NOW,
            sender: "Example Bank",
            source: {
              applicationId: "com.example.syntheticbank",
              externalId: "synthetic-1",
              kind: "notification",
            },
            subject: "Synthetic purchase",
            schemaVersion: 1,
          }),
          id: CAPTURE,
          profileId: TENANT,
          sourceKind: "notification",
          status: "complete",
        },
      ]);
      shared.readConfig.mockResolvedValue({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      shared.resolveAwaitingModel.mockResolvedValue({
        decisions: new Map([[CAPTURE, new Map([[saved.rule.id, "match"]])]]),
        evaluated: 1,
      });

      expect(await runLocalFilingPass()).toMatchObject({ changed: 1 });
      const rows = await classificationRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: work.id,
        confidence: null,
        filter_rule_id: saved.rule.id,
        method: "semantic",
        model: "synthetic-model",
        origin: "device",
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("does not restore a deleted rule's answers, waiting rows or filing from a model call already running", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts",
          intent: 'app in com.example.syntheticbank and "Does this message contain a receipt?"',
          categoryId: work.id,
        },
        () => NOW,
      );
      expect(saved.rule.plan.semantic).toBeDefined();
      await store.runAsync(
        `INSERT INTO ai_disclosures
           (tenant_id, id, source_item_id, filter_rule_id, model, disclosed_fields, purpose,
            created_at, profile_id)
         VALUES (?, 'disclosure-running', ?, ?, 'synthetic-model', '[]', 'filing', ?, ?)`,
        [TENANT, CAPTURE, saved.rule.id, NOW, TENANT],
      );
      shared.getArchiveEnvelopes.mockResolvedValue([
        {
          capturedAt: Date.parse(NOW),
          envelopeJson: JSON.stringify({
            attributes: {},
            body: "Your receipt for 14.20 USD is attached",
            capturedAt: NOW,
            id: CAPTURE,
            occurredAt: NOW,
            sender: "Example Bank",
            source: {
              applicationId: "com.example.syntheticbank",
              externalId: "synthetic-1",
              kind: "notification",
            },
            subject: "Synthetic purchase",
            schemaVersion: 1,
          }),
          id: CAPTURE,
          profileId: TENANT,
          sourceKind: "notification",
          status: "complete",
        },
      ]);
      shared.readConfig.mockResolvedValue({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      let release!: (value: {
        decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
        evaluated: number;
      }) => void;
      shared.resolveAwaitingModel.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );

      const pass = runLocalFilingPass();
      await vi.waitFor(() => expect(shared.resolveAwaitingModel).toHaveBeenCalledTimes(1));
      await deleteLocalFilterRule(store, TENANT, saved.rule.seriesId, () => NOW);
      release({
        decisions: new Map([[CAPTURE, new Map([[saved.rule.id, "match"]])]]),
        evaluated: 1,
      });
      await pass;

      expect(await listLocalFilterRevisions(store, TENANT)).toEqual([]);
      expect(
        await store.getAllAsync(
          "SELECT filter_rule_id FROM semantic_decisions WHERE tenant_id = ?",
          [TENANT],
        ),
      ).toEqual([]);
      expect(
        await store.getAllAsync("SELECT filter_rule_id FROM filing_waiting WHERE tenant_id = ?", [
          TENANT,
        ]),
      ).toEqual([]);
      expect(
        await store.getAllAsync("SELECT filter_rule_id FROM filing_pending WHERE tenant_id = ?", [
          TENANT,
        ]),
      ).toEqual([]);
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual([]);
      expect(
        await store.getAllAsync(
          "SELECT id, filter_rule_id FROM ai_disclosures WHERE tenant_id = ?",
          [TENANT],
        ),
      ).toEqual([{ id: "disclosure-running", filter_rule_id: saved.rule.id }]);

      await runLocalFilingPass();
      expect(await allClassificationRowsFor(store, CAPTURE)).toEqual([]);
    } finally {
      close();
    }
  });

  it("saves a model's below-threshold answer as a visible Not sure result", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      shared.getArchiveEnvelopes.mockResolvedValueOnce([
        {
          capturedAt: Date.parse(NOW),
          envelopeJson: JSON.stringify({
            attributes: {},
            body: "Your receipt for 14.20 USD is attached",
            capturedAt: NOW,
            id: CAPTURE,
            occurredAt: NOW,
            sender: "Example Bank",
            source: {
              applicationId: "com.example.syntheticbank",
              externalId: "synthetic-1",
              kind: "notification",
            },
            subject: "Synthetic purchase",
            schemaVersion: 1,
          }),
          id: CAPTURE,
          profileId: TENANT,
          sourceKind: "notification",
          status: "complete",
        },
      ]);
      shared.readConfig.mockResolvedValue({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      shared.resolveAwaitingModel.mockResolvedValue({
        decisions: new Map([[CAPTURE, new Map([[saved.rule.id, "undecided"]])]]),
        evaluated: 1,
        notSure: new Map([[CAPTURE, new Map([[saved.rule.id, { confidence: 0.65 }]])]]),
      });

      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const rows = await classificationRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: null,
        confidence: 0.65,
        filter_rule_id: saved.rule.id,
        method: "semantic",
        model: "synthetic-model",
        origin: "device",
        rationale: "Not sure",
        superseded_at: null,
      });
      expect(
        await store.getFirstAsync<{ count: number }>(
          "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
          [TENANT, CAPTURE],
        ),
      ).toEqual({ count: 0 });
      expect(
        await store.getFirstAsync<{ count: number }>(
          "SELECT COUNT(*) AS count FROM filing_marks WHERE tenant_id = ? AND source_item_id = ?",
          [TENANT, CAPTURE],
        ),
      ).toEqual({ count: 1 });

      shared.resolveAwaitingModel.mockClear();
      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(shared.resolveAwaitingModel).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("remembers model no-matches per capture and asks again when the plan is edited", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      for (let index = 1; index <= 10; index += 1) {
        await insertCapture(
          store,
          {},
          captureId(index),
          new Date(Date.parse(NOW) + index).toISOString(),
        );
      }
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      expect(saved.rule.plan.semantic).toBeDefined();
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.readConfig.mockResolvedValue({
        allowExisting: true,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      const asked: string[] = [];
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          for (const entry of pending) asked.push(entry.capture.sourceItemId);
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, "no-match" as const]]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );

      await runLocalFilingPass();
      await runLocalFilingPass();
      await runLocalFilingPass();

      expect(asked).toEqual(Array.from({ length: 10 }, (_entry, index) => captureId(10 - index)));
      expect(shared.resolveAwaitingModel).toHaveBeenCalledTimes(10);
      const savedAnswers = await store.getAllAsync<{ decision: string; filter_rule_id: string }>(
        "SELECT decision, filter_rule_id FROM semantic_decisions WHERE tenant_id = ?",
        [TENANT],
      );
      expect(savedAnswers).toHaveLength(10);
      expect(savedAnswers.every((row) => row.decision === "no-match")).toBe(true);
      expect(savedAnswers.every((row) => row.filter_rule_id === saved.rule.id)).toBe(true);

      const revised = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts",
          intent: "Does this message mention an invoice?",
          categoryId: work.id,
          expectedVersion: 1,
          seriesId: saved.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      expect(
        await store.getFirstAsync<{ count: number }>(
          "SELECT COUNT(*) AS count FROM semantic_decisions WHERE tenant_id = ? AND filter_rule_id = ?",
          [TENANT, revised.rule.id],
        ),
      ).toEqual({ count: 0 });
      const beforeRevision = asked.length;
      await runLocalFilingPass();
      expect(asked.slice(beforeRevision)).toEqual(
        Array.from({ length: 8 }, (_entry, index) => captureId(10 - index)),
      );
      const newAnswers = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM semantic_decisions WHERE tenant_id = ? AND filter_rule_id = ?",
        [TENANT, revised.rule.id],
      );
      expect(newAnswers?.count).toBe(8);
    } finally {
      close();
    }
  });

  describe("model rule revisions", () => {
    const MODEL_CONFIG = {
      activeSince: "2026-12-31T00:00:00.000Z",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "synthetic-model",
      protocol: "openai" as const,
    };

    function answerModel(
      asked: string[][],
      decision: () => "match" | "no-match" | "undecided",
    ): void {
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          asked.push(pending.map((entry) => entry.capture.sourceItemId));
          const answer = decision();
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, answer]]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );
    }

    async function currentRows(store: LocalStore) {
      return (await classificationRows(store)).filter((row) => row.superseded_at === null);
    }

    async function savedDecisions(store: LocalStore, ruleId: string) {
      return store.getAllAsync<{ decision: string; filter_rule_id: string }>(
        `SELECT decision, filter_rule_id
           FROM semantic_decisions
          WHERE tenant_id = ? AND filter_rule_id = ?
          ORDER BY source_item_id ASC`,
        [TENANT, ruleId],
      );
    }

    async function setupModelRule(store: LocalStore, asked: string[][]) {
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => "2027-01-01T09:00:00.000Z",
      );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.readConfig.mockResolvedValue(MODEL_CONFIG);
      answerModel(asked, () => "match");
      return { first, work };
    }

    it("keeps a model match across pause and enable without asking again", async () => {
      const { close, store } = localStoreDouble();
      shared.store = store;
      try {
        await insertCapture(store);
        const asked: string[][] = [];
        const { first, work } = await setupModelRule(store, asked);

        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: work.id,
          filter_rule_id: first.rule.id,
        });
        expect(asked).toEqual([[CAPTURE]]);

        await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: false,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:00:00.000Z",
        );
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect(await currentRows(store)).toEqual([]);

        const enabled = await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: true,
            expectedVersion: 2,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:01:00.000Z",
        );
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: work.id,
          filter_rule_id: enabled.rule.id,
        });
        expect(asked).toEqual([[CAPTURE]]);
        expect((await savedDecisions(store, enabled.rule.id)).map((row) => row.decision)).toEqual([
          "match",
        ]);
      } finally {
        close();
      }
    });

    it("files a model match back after pause and enable with no model reachable", async () => {
      const { close, store } = localStoreDouble();
      shared.store = store;
      try {
        await insertCapture(store);
        const asked: string[][] = [];
        const { first, work } = await setupModelRule(store, asked);

        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: false,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:00:00.000Z",
        );
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect(await currentRows(store)).toEqual([]);

        shared.readConfig.mockResolvedValue(undefined);
        await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: true,
            expectedVersion: 2,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:01:00.000Z",
        );
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await currentRows(store))[0]).toMatchObject({ category_id: work.id });
        expect(shared.resolveAwaitingModel).toHaveBeenCalledTimes(1);
        expect(asked).toEqual([[CAPTURE]]);
      } finally {
        close();
      }
    });

    it("keeps the model that answered a match after a pause, enable and model switch", async () => {
      const { close, store } = localStoreDouble();
      shared.store = store;
      try {
        await insertCapture(store);
        const work = await createLocalCategory(store, TENANT, {
          slug: "receipts",
          name: "Receipts",
        });
        const first = await saveLocalFilterRule(
          store,
          TENANT,
          { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
          () => "2027-01-01T09:00:00.000Z",
        );
        shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
          Promise.resolve(rows.map((row) => envelopeItem(row.id))),
        );
        shared.readConfig.mockResolvedValue({ ...MODEL_CONFIG, model: "model-a" });
        shared.resolveAwaitingModel.mockResolvedValue({
          decisions: new Map([[CAPTURE, new Map([[first.rule.id, "match"]])]]),
          evaluated: 1,
        });
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await currentRows(store))[0]).toMatchObject({
          filter_rule_id: first.rule.id,
          model: "model-a",
        });
        shared.resolveAwaitingModel.mockClear();

        shared.readConfig.mockResolvedValue({ ...MODEL_CONFIG, model: "model-b" });
        await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: false,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:00:00.000Z",
        );
        await runLocalFilingPass();
        const enabled = await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: true,
            expectedVersion: 2,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:01:00.000Z",
        );
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: work.id,
          filter_rule_id: enabled.rule.id,
          method: "semantic",
          model: "model-a",
        });
        expect(shared.resolveAwaitingModel).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it("keeps the model that answered Not sure after a pause, enable and model switch", async () => {
      const { close, store } = localStoreDouble();
      shared.store = store;
      try {
        await insertCapture(store);
        const work = await createLocalCategory(store, TENANT, {
          slug: "receipts",
          name: "Receipts",
        });
        const first = await saveLocalFilterRule(
          store,
          TENANT,
          { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
          () => "2027-01-01T09:00:00.000Z",
        );
        shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
          Promise.resolve(rows.map((row) => envelopeItem(row.id))),
        );
        shared.readConfig.mockResolvedValue({ ...MODEL_CONFIG, model: "model-a" });
        shared.resolveAwaitingModel.mockResolvedValue({
          decisions: new Map([[CAPTURE, new Map([[first.rule.id, "undecided"]])]]),
          evaluated: 1,
          notSure: new Map([[CAPTURE, new Map([[first.rule.id, { confidence: 0.65 }]])]]),
        });
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: null,
          filter_rule_id: first.rule.id,
          method: "semantic",
          model: "model-a",
          rationale: "Not sure",
        });
        shared.resolveAwaitingModel.mockClear();

        shared.readConfig.mockResolvedValue({ ...MODEL_CONFIG, model: "model-b" });
        await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: false,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:00:00.000Z",
        );
        await runLocalFilingPass();
        await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: true,
            expectedVersion: 2,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:01:00.000Z",
        );
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: null,
          method: "semantic",
          model: "model-a",
          rationale: "Not sure",
        });
        expect(shared.resolveAwaitingModel).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it("asks a waiting message after a rename even when the new revision is newer than it", async () => {
      const { close, store } = localStoreDouble();
      shared.store = store;
      try {
        await insertCapture(store);
        const asked: string[][] = [];
        const { first, work } = await setupModelRule(store, asked);
        let answer: "match" | "undecided" = "undecided";
        shared.resolveAwaitingModel.mockImplementation(
          (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
            asked.push(pending.map((entry) => entry.capture.sourceItemId));
            return Promise.resolve({
              decisions: new Map(
                pending.map((entry) => [
                  entry.capture.sourceItemId,
                  new Map([[entry.filterRuleId, answer]]),
                ]),
              ),
              evaluated: pending.length,
            });
          },
        );

        expect(await runLocalFilingPass()).toMatchObject({ changed: 0, failed: 0 });
        expect(await currentRows(store)).toEqual([]);
        expect(asked).toEqual([[CAPTURE]]);

        const renamed = await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts renamed",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: true,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:00:00.000Z",
        );
        expect(await savedDecisions(store, renamed.rule.id)).toEqual([]);

        answer = "match";
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect(asked).toEqual([[CAPTURE], [CAPTURE]]);
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: work.id,
          filter_rule_id: renamed.rule.id,
        });
      } finally {
        close();
      }
    });

    it("keeps a renamed rule's pending message eligible on a later pass", async () => {
      const { close, store } = localStoreDouble();
      shared.store = store;
      try {
        await insertCapture(store);
        const asked: string[][] = [];
        const { first, work } = await setupModelRule(store, asked);
        let answer: "match" | "undecided" = "undecided";
        shared.resolveAwaitingModel.mockImplementation(
          (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
            asked.push(pending.map((entry) => entry.capture.sourceItemId));
            return Promise.resolve({
              decisions: new Map(
                pending.map((entry) => [
                  entry.capture.sourceItemId,
                  new Map([[entry.filterRuleId, answer]]),
                ]),
              ),
              evaluated: pending.length,
            });
          },
        );

        expect(await runLocalFilingPass()).toMatchObject({ changed: 0, failed: 0 });
        const renamed = await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts renamed",
            intent: "Does this message contain a receipt?",
            categoryId: work.id,
            enabled: true,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:00:00.000Z",
        );
        expect(await runLocalFilingPass()).toMatchObject({ changed: 0, failed: 0 });
        expect(asked).toEqual([[CAPTURE], [CAPTURE]]);

        answer = "match";
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect(asked).toEqual([[CAPTURE], [CAPTURE], [CAPTURE]]);
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: work.id,
          filter_rule_id: renamed.rule.id,
        });
      } finally {
        close();
      }
    });

    it("copies no model decisions to an edited plan revision", async () => {
      const { close, store } = localStoreDouble();
      shared.store = store;
      try {
        await insertCapture(store);
        const asked: string[][] = [];
        const { first, work } = await setupModelRule(store, asked);
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect((await savedDecisions(store, first.rule.id)).map((row) => row.decision)).toEqual([
          "match",
        ]);

        const edited = await saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Receipts",
            intent: "Does this message mention an invoice?",
            categoryId: work.id,
            enabled: true,
            expectedVersion: 1,
            seriesId: first.rule.seriesId,
          },
          () => "2027-01-01T11:00:00.000Z",
        );
        expect(await savedDecisions(store, edited.rule.id)).toEqual([]);
        expect((await savedDecisions(store, first.rule.id)).map((row) => row.decision)).toEqual([
          "match",
        ]);

        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect(asked).toEqual([[CAPTURE], [CAPTURE]]);
        expect((await currentRows(store))[0]).toMatchObject({
          category_id: work.id,
          filter_rule_id: edited.rule.id,
        });
      } finally {
        close();
      }
    });
  });

  it("keeps failed model requests from blocking later captures in the queue", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      for (let index = 1; index <= 9; index += 1) {
        await insertCapture(
          store,
          {},
          captureId(index),
          new Date(Date.parse(NOW) + index).toISOString(),
        );
      }
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      shared.readConfig.mockResolvedValue({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      const asked: string[] = [];
      let call = 0;
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          call += 1;
          const entry = pending[0];
          asked.push(entry.capture.sourceItemId);
          const decision = call <= 8 ? ("undecided" as const) : ("no-match" as const);
          return Promise.resolve({
            decisions: new Map([
              [entry.capture.sourceItemId, new Map([[entry.filterRuleId, decision]])],
            ]),
            evaluated: 1,
          });
        },
      );

      await runLocalFilingPass();
      const firstPassAsked = asked.slice();
      await runLocalFilingPass();
      const secondPassAsked = asked.slice(firstPassAsked.length);

      expect(firstPassAsked).toEqual(
        Array.from({ length: 8 }, (_entry, index) => captureId(9 - index)),
      );
      expect(secondPassAsked).toContain(captureId(1));
      expect(secondPassAsked).toHaveLength(8);
      const failed = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM semantic_decisions WHERE tenant_id = ? AND decision = 'undecided'",
        [TENANT],
      );
      expect(failed?.count).toBeGreaterThan(0);
    } finally {
      close();
    }
  });

  it("reads archived envelopes only for new captures and once more when a body rule changes", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      for (let index = 1; index <= 3; index += 1) {
        await insertCapture(
          store,
          {},
          captureId(index),
          new Date(Date.parse(NOW) + index).toISOString(),
        );
      }
      const work = await createLocalCategory(store, TENANT, { slug: "parcels", name: "Parcels" });
      const first = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Parcels", intent: "body contains parcel", categoryId: work.id },
        () => NOW,
      );
      const requestedIds = (): string[] =>
        shared.getArchiveEnvelopes.mock.calls.flatMap((call: unknown[]) =>
          ((call[0] as { id: string }[]) ?? []).map((entry) => entry.id),
        );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );

      await runLocalFilingPass();
      expect(requestedIds().sort()).toEqual([captureId(1), captureId(2), captureId(3)].sort());

      shared.getArchiveEnvelopes.mockClear();
      await runLocalFilingPass();
      expect(requestedIds()).toEqual([]);

      await insertCapture(store, {}, captureId(4), new Date(Date.parse(NOW) + 4).toISOString());
      await runLocalFilingPass();
      expect(requestedIds()).toEqual([captureId(4)]);

      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Parcels",
          intent: "body contains invoice",
          categoryId: work.id,
          expectedVersion: 1,
          seriesId: first.rule.seriesId,
        },
        () => "2027-01-02T00:00:00.000Z",
      );
      shared.getArchiveEnvelopes.mockClear();
      await runLocalFilingPass();
      expect(requestedIds().sort()).toEqual(
        [captureId(1), captureId(2), captureId(3), captureId(4)].sort(),
      );
    } finally {
      close();
    }
  });

  it("leaves captures waiting on a model closed once no endpoint is configured", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      for (let index = 1; index <= 3; index += 1) {
        await insertCapture(
          store,
          {},
          captureId(index),
          new Date(Date.parse(NOW) + index).toISOString(),
        );
      }
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      const requestedIds = (): string[] =>
        shared.getArchiveEnvelopes.mock.calls.flatMap((call: unknown[]) =>
          ((call[0] as { id: string }[]) ?? []).map((entry) => entry.id),
        );

      await runLocalFilingPass();
      expect(requestedIds().sort()).toEqual([captureId(1), captureId(2), captureId(3)].sort());
      const pending = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ?",
        [TENANT],
      );
      expect(pending?.count).toBe(3);

      shared.getArchiveEnvelopes.mockClear();
      await runLocalFilingPass();
      await runLocalFilingPass();
      expect(requestedIds()).toEqual([]);
      expect(shared.resolveAwaitingModel).not.toHaveBeenCalled();
      const marks = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM filing_marks WHERE tenant_id = ?",
        [TENANT],
      );
      expect(marks?.count).toBe(0);
    } finally {
      close();
    }
  });

  it("opens only the captures about to be asked about on later model passes", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      for (let index = 1; index <= 10; index += 1) {
        await insertCapture(
          store,
          {},
          captureId(index),
          new Date(Date.parse(NOW) + index).toISOString(),
        );
      }
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      shared.readConfig.mockResolvedValue({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      let requested = 0;
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) => {
        requested += rows.length;
        return Promise.resolve(rows.map((row) => envelopeItem(row.id)));
      });
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          const batch = pending.slice(0, 8);
          return Promise.resolve({
            decisions: new Map(
              batch.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, "no-match" as const]]),
              ]),
            ),
            evaluated: batch.length,
          });
        },
      );
      const perPass: number[] = [];

      await runLocalFilingPass();
      perPass.push(requested);
      requested = 0;
      await runLocalFilingPass();
      perPass.push(requested);
      requested = 0;
      await runLocalFilingPass();
      perPass.push(requested);

      expect(perPass).toEqual([10, 2, 0]);
    } finally {
      close();
    }
  });

  it("keeps an unreadable capture unmarked until its envelope can be read", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "parcels", name: "Parcels" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Parcels", intent: "body contains parcel", categoryId: work.id },
        () => NOW,
      );
      shared.getArchiveEnvelopes.mockImplementationOnce(
        (rows: { id: string; profileId: string }[]) =>
          Promise.resolve(
            rows.map((row) => ({
              capturedAt: Date.parse(NOW),
              id: row.id,
              profileId: row.profileId,
              sourceKind: "notification",
              status: "unreadable",
            })),
          ),
      );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id, "your parcel is ready"))),
      );

      expect(await runLocalFilingPass()).toEqual({ changed: 0, failed: 0, profiles: 1 });
      expect(await classificationRows(store)).toHaveLength(0);
      const firstMarks = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM filing_marks WHERE tenant_id = ?",
        [TENANT],
      );
      expect(firstMarks?.count).toBe(0);

      expect(await runLocalFilingPass()).toEqual({ changed: 1, failed: 0, profiles: 1 });
      const rows = await classificationRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category_id: work.id,
        filter_rule_id: saved.rule.id,
        superseded_at: null,
      });
      const retryMarks = await store.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM filing_marks WHERE tenant_id = ?",
        [TENANT],
      );
      expect(retryMarks?.count).toBe(1);

      shared.getArchiveEnvelopes.mockClear();
      await runLocalFilingPass();
      expect(shared.getArchiveEnvelopes).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("checks a new message before older messages already waiting on the model", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      for (let index = 1; index <= 3; index += 1) {
        await insertCapture(
          store,
          {},
          captureId(index),
          new Date(Date.parse(NOW) + index * 1000).toISOString(),
        );
      }
      await runLocalFilingPass();
      const fresh = captureId(4);
      await insertCapture(store, {}, fresh, new Date(Date.parse(NOW) + 60_000).toISOString());
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      const asked: string[] = [];
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          for (const entry of pending) asked.push(entry.capture.sourceItemId);
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, "no-match" as const]]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );

      await runLocalFilingPass();
      expect(asked).toEqual([fresh, captureId(3), captureId(2), captureId(1)]);
    } finally {
      close();
    }
  });

  it("does not send old messages to the model until the reader agrees", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Receipts", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => "2026-12-31T08:00:00.000Z",
      );
      shared.getArchiveEnvelopes.mockImplementation((rows: { id: string; profileId: string }[]) =>
        Promise.resolve(rows.map((row) => envelopeItem(row.id))),
      );
      const old = captureId(1);
      const fresh = captureId(2);
      await insertCapture(store, {}, old, "2026-12-31T09:00:00.000Z");
      await insertCapture(store, {}, fresh, "2027-01-01T10:00:05.000Z");
      let allowExisting = false;
      shared.readConfig.mockImplementation(() =>
        Promise.resolve({
          activeSince: "2027-01-01T10:00:00.000Z",
          allowExisting,
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "synthetic-model",
          protocol: "openai",
        }),
      );
      const asked: string[][] = [];
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          asked.push(pending.map((entry) => entry.capture.sourceItemId));
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, "no-match" as const]]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );

      await runLocalFilingPass();
      expect(asked).toEqual([[fresh]]);
      expect(
        await store.getFirstAsync<{ count: number }>(
          "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
          [TENANT, old],
        ),
      ).toEqual({ count: 1 });

      allowExisting = true;
      await runLocalFilingPass();
      expect(asked.at(-1)).toEqual([old]);
    } finally {
      close();
    }
  });

  it("reads the body for a from-only model rule", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const saved = await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts",
          intent: "Receipts from my bank over 50 USD",
          categoryId: work.id,
        },
        () => NOW,
      );
      expect(saved.rule.plan.semantic?.allowedFields).toEqual(["sender"]);
      shared.getArchiveEnvelopes.mockResolvedValue([
        envelopeItem(CAPTURE, "Your receipt for 120 USD is attached"),
      ]);
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      const bodies: (string | undefined)[] = [];
      shared.resolveAwaitingModel.mockImplementation(
        (
          pending: {
            capture: { content?: { body?: string }; sourceItemId: string };
            filterRuleId: string;
          }[],
        ) => {
          bodies.push(...pending.map((entry) => entry.capture.content?.body));
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, "match" as const]]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );

      expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
      expect(bodies).toEqual(["Your receipt for 120 USD is attached"]);
      expect((await classificationRows(store))[0]).toMatchObject({
        category_id: work.id,
        filter_rule_id: saved.rule.id,
        method: "semantic",
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("does not ask about an unreadable capture until its envelope can be read", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Receipts",
          intent: "Receipts from my bank over 50 USD",
          categoryId: work.id,
        },
        () => NOW,
      );
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      shared.getArchiveEnvelopes.mockRejectedValueOnce(new Error("locked"));
      const bodies: (string | undefined)[] = [];
      shared.resolveAwaitingModel.mockImplementation(
        (
          pending: {
            capture: { content?: { body?: string }; sourceItemId: string };
            filterRuleId: string;
          }[],
        ) => {
          for (const entry of pending) bodies.push(entry.capture.content?.body);
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([
                  [
                    entry.filterRuleId,
                    entry.capture.content?.body ? ("match" as const) : ("no-match" as const),
                  ],
                ]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );

      await runLocalFilingPass();
      expect(shared.resolveAwaitingModel).not.toHaveBeenCalled();
      expect(await classificationRows(store)).toHaveLength(0);
      expect(
        await store.getFirstAsync<{ count: number }>(
          "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
          [TENANT, CAPTURE],
        ),
      ).toEqual({ count: 0 });

      shared.getArchiveEnvelopes.mockResolvedValue([envelopeItem(CAPTURE, "Receipt body")]);
      await runLocalFilingPass();
      expect(bodies).toEqual(["Receipt body"]);
      expect((await classificationRows(store))[0]).toMatchObject({
        category_id: work.id,
        method: "semantic",
        superseded_at: null,
      });
    } finally {
      close();
    }
  });

  it("does not let unreadable captures block retrying a readable one", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      for (let index = 1; index <= 9; index += 1) {
        await insertCapture(store, {}, captureId(index), `2027-01-01T10:00:0${index}.000Z`);
      }
      // 2..9 (the newest eight) have no readable envelope; 1 is readable.
      shared.getArchiveEnvelopes.mockImplementation(
        (entries: { id: string; profileId: string }[]) =>
          Promise.resolve(
            entries
              .filter((entry) => entry.id === captureId(1))
              .map((entry) => envelopeItem(entry.id)),
          ),
      );
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      const work = await createLocalCategory(store, TENANT, { slug: "sto", name: "Sto" });
      await saveLocalFilterRule(
        store,
        TENANT,
        {
          name: "Alpha",
          intent: "Receipts from my bank over 50 USD",
          categoryId: work.id,
        },
        () => NOW,
      );
      const asked: string[][] = [];
      let up = false;
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
          asked.push(pending.map((entry) => entry.capture.sourceItemId.slice(-2)));
          return Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, up ? ("match" as const) : ("undecided" as const)]]),
              ]),
            ),
            evaluated: pending.length,
          });
        },
      );

      await runLocalFilingPass();
      up = true;
      for (let index = 0; index < 3; index += 1) await runLocalFilingPass();
      expect(asked).toEqual([["01"], ["01"]]);
      expect(
        await store.getAllAsync<{ source_item_id: string }>(
          "SELECT source_item_id FROM filing_waiting WHERE tenant_id = ?",
          [TENANT],
        ),
      ).toEqual([]);
    } finally {
      close();
    }
  });

  it("keeps one Not sure row after an unrelated rule save and replaces it on a real match", async () => {
    const { close, store } = localStoreDouble();
    shared.store = store;
    try {
      await insertCapture(store);
      const work = await createLocalCategory(store, TENANT, { slug: "receipts", name: "Receipts" });
      const alpha = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Alpha", intent: "Does this message contain a receipt?", categoryId: work.id },
        () => NOW,
      );
      shared.getArchiveEnvelopes.mockResolvedValue([
        envelopeItem(CAPTURE, "Your receipt for 14.20 USD is attached"),
      ]);
      shared.readConfig.mockResolvedValue({
        activeSince: NOW,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "synthetic-model",
        protocol: "openai",
      });
      shared.resolveAwaitingModel.mockResolvedValue({
        decisions: new Map([[CAPTURE, new Map([[alpha.rule.id, "undecided"]])]]),
        evaluated: 1,
        notSure: new Map([[CAPTURE, new Map([[alpha.rule.id, { confidence: 0.65 }]])]]),
      });
      expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
      const before = await classificationRows(store);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({
        category_id: null,
        confidence: 0.65,
        filter_rule_id: alpha.rule.id,
        method: "semantic",
        rationale: "Not sure",
        superseded_at: null,
      });

      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Other", intent: "sender contains nobody", categoryId: work.id },
        () => "2027-01-02T00:00:00.000Z",
      );
      await runLocalFilingPass();
      const afterUnrelated = await classificationRows(store);
      expect(afterUnrelated).toHaveLength(1);
      expect(afterUnrelated).toEqual(before);

      await saveLocalFilterRule(
        store,
        TENANT,
        { name: "A Bank", intent: "sender contains bank", categoryId: work.id },
        () => "2027-01-02T00:00:01.000Z",
      );
      await runLocalFilingPass();
      const afterMatch = await classificationRows(store);
      expect(afterMatch).toHaveLength(2);
      const current = afterMatch.filter((row) => row.superseded_at === null);
      expect(current).toHaveLength(1);
      expect(current[0]).toMatchObject({
        category_id: work.id,
        method: "deterministic",
        superseded_at: null,
      });
      expect(afterMatch.filter((row) => row.superseded_at === null)).toHaveLength(1);
    } finally {
      close();
    }
  });

  describe("rule order with a model", () => {
    const LATER = "2027-01-02T10:00:00.000Z";
    const MODEL_CONFIG = {
      activeSince: NOW,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "synthetic-model",
      protocol: "openai" as const,
    };

    async function currentCategory(store: LocalStore): Promise<string | null | undefined> {
      return (
        await store.getFirstAsync<{ category_id: string | null }>(
          `SELECT category_id
             FROM classifications
            WHERE tenant_id = ? AND source_item_id = ? AND superseded_at IS NULL`,
          [TENANT, CAPTURE],
        )
      )?.category_id;
    }

    function modelAnswer(
      decision: "match" | "no-match" | "undecided",
      extra: { notSure?: boolean; evaluated?: number } = {},
    ) {
      shared.resolveAwaitingModel.mockImplementation(
        (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) =>
          Promise.resolve({
            decisions: new Map(
              pending.map((entry) => [
                entry.capture.sourceItemId,
                new Map([[entry.filterRuleId, decision]]),
              ]),
            ),
            evaluated: extra.evaluated ?? pending.length,
            ...(extra.notSure === true
              ? {
                  notSure: new Map(
                    pending.map((entry) => [
                      entry.capture.sourceItemId,
                      new Map([[entry.filterRuleId, { confidence: 0.6 }]]),
                    ]),
                  ),
                }
              : {}),
          }),
      );
    }

    async function setupRules(options: { plainFirst?: boolean; ruleAt?: string } = {}) {
      const { close, store } = localStoreDouble();
      shared.store = store;
      await insertCapture(store);
      shared.getArchiveEnvelopes.mockResolvedValue([envelopeItem(CAPTURE)]);
      shared.readConfig.mockResolvedValue(MODEL_CONFIG);
      const bank = await createLocalCategory(store, TENANT, { slug: "bank", name: "Bank" });
      const ai = await createLocalCategory(store, TENANT, { slug: "ai", name: "Ai" });
      const ruleAt = options.ruleAt ?? NOW;
      const plain = () =>
        saveLocalFilterRule(
          store,
          TENANT,
          { name: "Zeta", intent: "sender contains bank", categoryId: bank.id },
          () => ruleAt,
        );
      const model = () =>
        saveLocalFilterRule(
          store,
          TENANT,
          {
            name: "Alpha",
            intent: "Does this message contain a receipt?",
            categoryId: ai.id,
          },
          () => ruleAt,
        );
      if (options.plainFirst === true) {
        await plain();
        expect(await runLocalFilingPass()).toMatchObject({ changed: 1, failed: 0 });
        expect(await currentCategory(store)).toBe(bank.id);
        await model();
      } else {
        await model();
        await plain();
      }
      return { ai, bank, close, store };
    }

    it("keeps a plain filing when an earlier model rule is not sure", async () => {
      const { bank, close, store } = await setupRules({ plainFirst: true });
      try {
        modelAnswer("undecided", { notSure: true });
        await runLocalFilingPass();
        expect(await currentCategory(store)).toBe(bank.id);
        const rows = await classificationRows(store);
        expect(rows.filter((row) => row.superseded_at === null)).toHaveLength(1);
        expect(rows.some((row) => row.rationale === "Not sure")).toBe(false);
      } finally {
        close();
      }
    });

    it("skips a not-sure model rule to a plain rule after it and shows Not sure only alone", async () => {
      const withPlain = await setupRules();
      try {
        modelAnswer("undecided", { notSure: true });
        await runLocalFilingPass();
        await runLocalFilingPass();
        expect(await currentCategory(withPlain.store)).toBe(withPlain.bank.id);
        expect(
          (await classificationRows(withPlain.store)).some((row) => row.rationale === "Not sure"),
        ).toBe(false);
        expect(
          await withPlain.store.getFirstAsync<{ count: number }>(
            "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
            [TENANT, CAPTURE],
          ),
        ).toEqual({ count: 0 });
      } finally {
        withPlain.close();
      }

      const alone = localStoreDouble();
      shared.store = alone.store;
      try {
        await insertCapture(alone.store);
        shared.getArchiveEnvelopes.mockResolvedValue([envelopeItem(CAPTURE)]);
        shared.readConfig.mockResolvedValue(MODEL_CONFIG);
        const ai = await createLocalCategory(alone.store, TENANT, { slug: "ai", name: "Ai" });
        await saveLocalFilterRule(
          alone.store,
          TENANT,
          { name: "Alpha", intent: "Does this message contain a receipt?", categoryId: ai.id },
          () => NOW,
        );
        modelAnswer("undecided", { notSure: true });
        await runLocalFilingPass();
        const current = (await classificationRows(alone.store)).filter(
          (row) => row.superseded_at === null,
        );
        expect(current).toMatchObject([
          {
            category_id: null,
            confidence: 0.6,
            rationale: "Not sure",
            method: "semantic",
          },
        ]);
      } finally {
        alone.close();
      }
    });

    it("files a plain rule for an old message held back from the model", async () => {
      const { bank, close, store } = await setupRules({ ruleAt: LATER });
      try {
        await runLocalFilingPass();
        await runLocalFilingPass();
        expect(shared.resolveAwaitingModel).not.toHaveBeenCalled();
        expect(await currentCategory(store)).toBe(bank.id);
      } finally {
        close();
      }
    });

    it("lets a later plain rule file when the model fails, then lets a later match take over", async () => {
      const { ai, bank, close, store } = await setupRules();
      try {
        modelAnswer("undecided");
        await runLocalFilingPass();
        expect(await currentCategory(store)).toBe(bank.id);
        expect(
          await store.getFirstAsync<{ count: number }>(
            "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
            [TENANT, CAPTURE],
          ),
        ).toEqual({ count: 1 });

        await runLocalFilingPass();
        expect(await currentCategory(store)).toBe(bank.id);

        modelAnswer("match");
        await runLocalFilingPass();
        expect(await currentCategory(store)).toBe(ai.id);
        expect(
          await store.getFirstAsync<{ count: number }>(
            "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
            [TENANT, CAPTURE],
          ),
        ).toEqual({ count: 0 });
      } finally {
        close();
      }
    });

    async function twoModelRules(ruleAAt = NOW) {
      const { close, store } = localStoreDouble();
      shared.store = store;
      await insertCapture(store);
      shared.getArchiveEnvelopes.mockResolvedValue([envelopeItem(CAPTURE)]);
      shared.readConfig.mockResolvedValue(MODEL_CONFIG);
      const categoryA = await createLocalCategory(store, TENANT, { slug: "cat-a", name: "Cat A" });
      const categoryB = await createLocalCategory(store, TENANT, { slug: "cat-b", name: "Cat B" });
      const ruleA = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Alpha", intent: "Does this message contain a receipt?", categoryId: categoryA.id },
        () => ruleAAt,
      );
      const ruleB = await saveLocalFilterRule(
        store,
        TENANT,
        { name: "Beta", intent: "Does this message mention a friend?", categoryId: categoryB.id },
        () => NOW,
      );
      return { categoryA, categoryB, close, ruleA: ruleA.rule.id, ruleB: ruleB.rule.id, store };
    }

    it("asks the next model rule when the first is unsure and files by the second", async () => {
      const { categoryB, close, ruleA, store } = await twoModelRules();
      try {
        const asked: string[] = [];
        shared.resolveAwaitingModel.mockImplementation(
          (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
            const decisions = new Map<string, Map<string, "match" | "no-match" | "undecided">>();
            const notSure = new Map<string, Map<string, { confidence: number }>>();
            for (const entry of pending) {
              const isA = entry.filterRuleId === ruleA;
              asked.push(isA ? "A" : "B");
              const byRule =
                decisions.get(entry.capture.sourceItemId) ??
                new Map<string, "match" | "no-match" | "undecided">();
              if (isA) {
                byRule.set(entry.filterRuleId, "undecided");
                const unsure =
                  notSure.get(entry.capture.sourceItemId) ??
                  new Map<string, { confidence: number }>();
                unsure.set(entry.filterRuleId, { confidence: 0.6 });
                notSure.set(entry.capture.sourceItemId, unsure);
              } else {
                byRule.set(entry.filterRuleId, "match");
              }
              decisions.set(entry.capture.sourceItemId, byRule);
            }
            return Promise.resolve({ decisions, evaluated: pending.length, notSure });
          },
        );
        await runLocalFilingPass();
        expect(asked).toEqual(["A", "B"]);
        expect(await currentCategory(store)).toBe(categoryB.id);
        expect(
          await store.getFirstAsync<{ count: number }>(
            "SELECT COUNT(*) AS count FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
            [TENANT, CAPTURE],
          ),
        ).toEqual({ count: 0 });
        expect(
          await store.getFirstAsync<{ count: number }>(
            "SELECT COUNT(*) AS count FROM semantic_decisions WHERE filter_rule_id = ? AND not_sure = 1",
            [ruleA],
          ),
        ).toEqual({ count: 1 });

        shared.resolveAwaitingModel.mockClear();
        await runLocalFilingPass();
        expect(shared.resolveAwaitingModel).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it("does not ask an unsure rule again while the next rule waits", async () => {
      const { categoryB, close, ruleA, ruleB, store } = await twoModelRules();
      try {
        const calls: string[][] = [];
        let bAttempts = 0;
        shared.resolveAwaitingModel.mockImplementation(
          (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
            calls.push(pending.map((entry) => (entry.filterRuleId === ruleA ? "A" : "B")));
            const entry = pending[0];
            if (entry.filterRuleId === ruleA) {
              // A answers below threshold; its answer is saved before B is asked.
              return Promise.resolve({
                decisions: new Map([[CAPTURE, new Map([[ruleA, "undecided" as const]])]]),
                notSure: new Map([[CAPTURE, new Map([[ruleA, { confidence: 0.6 }]])]]),
                evaluated: 1,
              });
            }
            bAttempts += 1;
            if (bAttempts === 1) {
              // B's request fails and stays pending.
              return Promise.resolve({ decisions: new Map(), evaluated: 1 });
            }
            return Promise.resolve({
              decisions: new Map([[CAPTURE, new Map([[ruleB, "match" as const]])]]),
              evaluated: 1,
            });
          },
        );

        await runLocalFilingPass();
        expect(calls).toEqual([["A"], ["B"]]);
        const waiting = await store.getAllAsync<{ filter_rule_id: string }>(
          "SELECT filter_rule_id FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
          [TENANT, CAPTURE],
        );
        expect(waiting).toEqual([{ filter_rule_id: ruleB }]);

        await runLocalFilingPass();
        expect(calls[2]).toEqual(["B"]);
        expect(await currentCategory(store)).toBe(categoryB.id);
      } finally {
        close();
      }
    });

    it("does not let a failing model rule block a later model rule", async () => {
      const { categoryA, categoryB, close, ruleA, ruleB, store } = await twoModelRules();
      try {
        const calls: string[][] = [];
        let aAttempts = 0;
        shared.resolveAwaitingModel.mockImplementation(
          (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
            calls.push(pending.map((entry) => (entry.filterRuleId === ruleA ? "A" : "B")));
            const entry = pending[0];
            if (entry.filterRuleId === ruleA) {
              aAttempts += 1;
              if (aAttempts === 1) {
                // A fails; its failed attempt is saved before B is asked.
                return Promise.resolve({
                  decisions: new Map([[CAPTURE, new Map([[ruleA, "undecided" as const]])]]),
                  evaluated: 1,
                });
              }
              return Promise.resolve({
                decisions: new Map([[CAPTURE, new Map([[ruleA, "match" as const]])]]),
                evaluated: 1,
              });
            }
            return Promise.resolve({
              decisions: new Map([[CAPTURE, new Map([[ruleB, "match" as const]])]]),
              evaluated: 1,
            });
          },
        );

        await runLocalFilingPass();
        expect(calls).toEqual([["A"], ["B"]]);
        expect(await currentCategory(store)).toBe(categoryB.id);
        expect(
          await store.getAllAsync<{ filter_rule_id: string }>(
            "SELECT filter_rule_id FROM filing_waiting WHERE tenant_id = ? AND source_item_id = ?",
            [TENANT, CAPTURE],
          ),
        ).toEqual([{ filter_rule_id: ruleA }]);

        await runLocalFilingPass();
        expect(calls[2]).toEqual(["A"]);
        expect(await currentCategory(store)).toBe(categoryA.id);
      } finally {
        close();
      }
    });

    it("asks the older model rule when a newer one is held back", async () => {
      const { categoryB, close, ruleB, store } = await twoModelRules(LATER);
      try {
        const asked: string[] = [];
        shared.resolveAwaitingModel.mockImplementation(
          (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => {
            for (const entry of pending) {
              asked.push(entry.filterRuleId === ruleB ? "B" : "A");
            }
            return Promise.resolve({
              decisions: new Map(
                pending.map((entry) => [
                  entry.capture.sourceItemId,
                  new Map([[entry.filterRuleId, "match" as const]]),
                ]),
              ),
              evaluated: pending.length,
            });
          },
        );
        await runLocalFilingPass();
        expect(asked).toEqual(["B"]);
        expect(await currentCategory(store)).toBe(categoryB.id);
      } finally {
        close();
      }
    });
  });
});
