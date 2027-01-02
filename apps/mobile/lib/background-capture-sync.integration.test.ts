import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

type AwaitingEntry = {
  capture: { sourceItemId: string };
  filterRuleId: string;
};

type Resolution = {
  decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
  evaluated: number;
};

const shared = vi.hoisted(() => {
  const state: {
    getArchiveEnvelopes: Mock<(entries: { id: string; profileId: string }[]) => Promise<unknown[]>>;
    getArchiveMetadataPage: Mock<
      (
        cursor: { beforeCapturedAt: number; beforeId: string; beforeProfileId: string } | null,
        limit: number,
      ) => Promise<unknown>
    >;
    logMobileError: Mock<(...args: unknown[]) => void>;
    readConfig: Mock<(tenantId?: string) => Promise<unknown>>;
    resolveAwaitingModel: Mock<
      (pending: { capture: { sourceItemId: string }; filterRuleId: string }[]) => Promise<{
        decisions: Map<string, Map<string, "match" | "no-match" | "undecided">>;
        evaluated: number;
      }>
    >;
    store: unknown;
  } = {
    getArchiveEnvelopes: vi.fn(),
    getArchiveMetadataPage: vi.fn(),
    logMobileError: vi.fn(),
    readConfig: vi.fn(),
    resolveAwaitingModel: vi.fn(),
    store: undefined,
  };
  return state;
});

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));
vi.mock("expo-background-task", () => ({
  BackgroundTaskResult: { Failed: 2, Success: 1 },
  BackgroundTaskStatus: { Available: 2, Restricted: 1 },
  getStatusAsync: vi.fn(),
  registerTaskAsync: vi.fn(),
  unregisterTaskAsync: vi.fn(),
}));
vi.mock("expo-task-manager", () => ({
  defineTask: vi.fn(),
  isTaskRegisteredAsync: vi.fn(),
}));
vi.mock("expo-crypto", () => {
  let counter = 0;
  return {
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digest: (algorithm: string, data: BufferSource) => crypto.subtle.digest(algorithm, data),
    randomUUID: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
    },
  };
});
vi.mock("@/features/silence/api/silenceResolution", () => ({
  resolvePendingSilencesForTenant: vi.fn(),
}));
vi.mock("./auth-configuration", () => ({ createConfiguredClient: vi.fn() }));
vi.mock("./demo/mode", () => ({ demoModeEnabled: () => false }));
vi.mock("./observability", () => ({ logMobileError: shared.logMobileError }));
vi.mock("./device-capture-sync", () => ({ syncDeviceCaptures: vi.fn() }));
vi.mock("../modules/relay-device-ingress", () => ({
  default: {
    getArchiveEnvelopes: shared.getArchiveEnvelopes,
    getArchiveMetadataPage: shared.getArchiveMetadataPage,
  },
}));
vi.mock("./device-semantic-config", () => ({
  readDeviceSemanticConfig: shared.readConfig,
}));
vi.mock("./device-semantic-filing", () => ({
  resolveAwaitingModel: shared.resolveAwaitingModel,
}));
vi.mock("./local-store/database", () => ({
  localStoreSupported: () => true,
  openLocalStore: () => Promise.resolve(shared.store),
}));

const { runBackgroundCaptureSync } = await import("./background-capture-sync");
const { saveLocalFilterRule } = await import("./local-store/filterRules");
const { createLocalCategory } = await import("./local-store/categories");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("./local-store/node-sqlite");

const sqlite = await loadNodeSqlite();
const TENANT = "profile-local";
const NOW = "2027-01-01T10:00:00.000Z";

function captureId(index: number): string {
  return `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function envelopeJson(id: string, sender: string, subject: string): string {
  return JSON.stringify({
    attributes: {},
    body: "Synthetic body",
    capturedAt: NOW,
    id,
    occurredAt: NOW,
    sender,
    source: {
      applicationId: "com.example.syntheticchat",
      externalId: `synthetic-${id}`,
      kind: "notification",
    },
    subject,
    schemaVersion: 1,
  });
}

type ArchivedCapture = {
  capturedAt: number;
  envelopeJson: string;
  id: string;
  profileId: string;
  sourceKind: string;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe.skipIf(sqlite === undefined)(
  "background capture sync with real derivation and filing",
  () => {
    it("derives an archive-only arrival during the first model wait and files its text rule", async () => {
      const { close, store } = nodeSqliteLocalStore(sqlite!);
      shared.store = store;
      const originalLocalOnly = process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
      try {
        const shop = await createLocalCategory(store, TENANT, { slug: "shop", name: "Shop" });
        const receipts = await createLocalCategory(store, TENANT, {
          slug: "receipts",
          name: "Receipts",
        });
        const plain = await saveLocalFilterRule(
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
        expect(semantic.rule.plan.semantic).toBeDefined();

        const older = captureId(1);
        const newer = captureId(2);
        const arrival = captureId(3);
        const archive: ArchivedCapture[] = [
          {
            capturedAt: Date.parse(NOW) + 1_000,
            envelopeJson: envelopeJson(older, "Example Bank", "Older purchase"),
            id: older,
            profileId: TENANT,
            sourceKind: "notification",
          },
          {
            capturedAt: Date.parse(NOW) + 2_000,
            envelopeJson: envelopeJson(newer, "Example Bank", "Newer purchase"),
            id: newer,
            profileId: TENANT,
            sourceKind: "notification",
          },
        ];
        shared.getArchiveMetadataPage.mockImplementation(
          (
            cursor: { beforeCapturedAt: number; beforeId: string; beforeProfileId: string } | null,
            limit: number,
          ) => {
            const sorted = [...archive].sort(
              (left, right) =>
                right.capturedAt - left.capturedAt || right.id.localeCompare(left.id),
            );
            const start =
              cursor === null
                ? 0
                : sorted.findIndex(
                    (item) =>
                      item.capturedAt === cursor.beforeCapturedAt &&
                      item.profileId === cursor.beforeProfileId &&
                      item.id === cursor.beforeId,
                  ) + 1;
            const items = sorted.slice(start, start + limit);
            const last = items.at(-1);
            const hasMore = start + items.length < sorted.length;
            return Promise.resolve({
              hasMore,
              items: items.map(({ capturedAt, id, profileId, sourceKind }) => ({
                capturedAt,
                id,
                profileId,
                sourceKind,
                status: "complete",
              })),
              nextCursor:
                hasMore && last !== undefined
                  ? {
                      beforeCapturedAt: last.capturedAt,
                      beforeId: last.id,
                      beforeProfileId: last.profileId,
                    }
                  : null,
            });
          },
        );
        shared.getArchiveEnvelopes.mockImplementation(
          (entries: { id: string; profileId: string }[]) =>
            Promise.resolve(
              entries.map((entry) => {
                const found = archive.find(
                  (item) => item.id === entry.id && item.profileId === entry.profileId,
                );
                return found === undefined
                  ? {
                      capturedAt: 0,
                      id: entry.id,
                      profileId: entry.profileId,
                      sourceKind: "notification",
                      status: "unreadable",
                    }
                  : {
                      capturedAt: found.capturedAt,
                      envelopeJson: found.envelopeJson,
                      id: found.id,
                      profileId: found.profileId,
                      sourceKind: found.sourceKind,
                      status: "complete",
                    };
              }),
            ),
        );
        shared.readConfig.mockResolvedValue({
          activeSince: NOW,
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "synthetic-model",
          protocol: "openai",
        });
        const pendingCalls: AwaitingEntry[] = [];
        const releases: Array<(value: Resolution) => void> = [];
        shared.resolveAwaitingModel.mockImplementation((pending: AwaitingEntry[]) => {
          const entry = pending[0];
          pendingCalls.push({
            capture: { sourceItemId: entry.capture.sourceItemId },
            filterRuleId: entry.filterRuleId,
          });
          return new Promise<Resolution>((resolve) => {
            releases.push(resolve);
          });
        });
        process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";

        const run = runBackgroundCaptureSync();
        await vi.waitFor(() => expect(pendingCalls).toHaveLength(1));
        const firstAsked = pendingCalls[0].capture.sourceItemId;
        const secondExpected = firstAsked === newer ? older : newer;

        // The arrival exists only in the archive while the first model call is in flight.
        archive.push({
          capturedAt: Date.parse(NOW) + 3_000,
          envelopeJson: envelopeJson(arrival, "Example Shop", "Your order"),
          id: arrival,
          profileId: TENANT,
          sourceKind: "notification",
        });
        releases[0]({
          decisions: new Map([[firstAsked, new Map([[semantic.rule.id, "no-match" as const]])]]),
          evaluated: 1,
        });

        await vi.waitFor(() => expect(pendingCalls).toHaveLength(2));
        expect(pendingCalls[1]?.capture.sourceItemId).toBe(secondExpected);
        expect(
          await store.getAllAsync<{
            category_id: string | null;
            filter_rule_id: string | null;
            method: string;
            superseded_at: string | null;
          }>(
            `SELECT category_id, filter_rule_id, method, superseded_at
             FROM classifications
            WHERE tenant_id = ? AND source_item_id = ?`,
            [TENANT, arrival],
          ),
        ).toMatchObject([
          {
            category_id: shop.id,
            filter_rule_id: plain.rule.id,
            method: "deterministic",
            superseded_at: null,
          },
        ]);

        releases[1]({
          decisions: new Map([
            [secondExpected, new Map([[semantic.rule.id, "no-match" as const]])],
          ]),
          evaluated: 1,
        });
        await expect(run).resolves.toBe("sorted");
        expect(
          await store.getAllAsync<{ decision: string; source_item_id: string }>(
            `SELECT source_item_id, decision
             FROM semantic_decisions
            WHERE tenant_id = ?
            ORDER BY source_item_id ASC`,
            [TENANT],
          ),
        ).toEqual([
          { decision: "no-match", source_item_id: older },
          { decision: "no-match", source_item_id: newer },
        ]);
      } finally {
        if (originalLocalOnly === undefined) delete process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
        else process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = originalLocalOnly;
        close();
      }
    });
  },
);
