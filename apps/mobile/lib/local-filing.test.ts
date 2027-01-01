import { beforeEach, describe, expect, it, vi } from "vitest";

const shared = vi.hoisted(() => {
  const state: {
    getArchiveEnvelopes: ReturnType<typeof vi.fn>;
    notifications: ReturnType<typeof vi.fn>;
    readConfig: ReturnType<typeof vi.fn>;
    resolveAwaitingModel: ReturnType<typeof vi.fn>;
    store: unknown;
  } = {
    getArchiveEnvelopes: vi.fn(),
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

const { saveLocalFilterRule } = await import("./local-store/filterRules");
const { createLocalCategory } = await import("./local-store/categories");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./local-store/node-sqlite");
const { runLocalFilingPass } = await import("./local-filing");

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
): Promise<void> {
  await store.runAsync(
    `INSERT INTO source_items
       (tenant_id, id, source, application_id, sender, subject, occurred_at, captured_at,
        attributes, created_at, profile_id, archive_id)
     VALUES (?, ?, 'notification', 'com.example.syntheticbank', ?, ?, ?, ?, '{}', ?, ?, ?)`,
    [
      TENANT,
      CAPTURE,
      options.sender ?? "Example Bank",
      options.subject ?? "Synthetic purchase",
      NOW,
      NOW,
      NOW,
      TENANT,
      CAPTURE,
    ],
  );
  if (options.amount !== undefined) {
    await store.runAsync(
      `INSERT INTO source_facts
         (tenant_id, id, source_item_id, normalizer_version, ordinal, kind, certainty, value,
          provenance, created_at, profile_id, archive_id)
       VALUES (?, 'fact-amount', ?, 1, 0, 'amount', 'certain', ?, '[]', ?, ?, ?)`,
      [TENANT, CAPTURE, JSON.stringify(options.amount), NOW, TENANT, CAPTURE],
    );
  }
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

beforeEach(() => {
  vi.clearAllMocks();
  shared.getArchiveEnvelopes.mockResolvedValue([]);
  shared.readConfig.mockResolvedValue(undefined);
  shared.resolveAwaitingModel.mockResolvedValue({
    decisions: new Map(),
    evaluated: 0,
  });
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
});
