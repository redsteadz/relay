import type {
  ArchiveCursor,
  ArchiveEnvelopeItem,
  ArchiveInboxMetadataItem,
  ArchiveReadItem,
  DerivedArchivePlaceholder,
} from "@/modules/relay-device-ingress";
import { describe, expect, it, vi, beforeEach } from "vitest";

import { logMobileError } from "@/lib/observability";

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

const native = vi.hoisted(() => ({
  getArchivePage: vi.fn(),
  getArchiveInboxMetadataPage: vi.fn(),
  getArchiveInboxGroupMetadata: vi.fn(),
  backfillRepeatKeys: vi.fn(),
  getArchiveItems: vi.fn(),
  getArchiveItem: vi.fn(),
  getArchiveEnvelopes: vi.fn(),
  getArchiveVisibleCount: vi.fn(),
  getArchiveHiddenSummaryKeys: vi.fn(),
  getStorageStatus: vi.fn(),
  recordDerivedOnlyArchiveEntries: vi.fn(),
  rows: [] as ArchiveReadItem[],
}));

vi.mock("@/modules/relay-device-ingress", () => ({ default: native }));

const store = vi.hoisted(() => ({
  open: vi.fn(),
  supported: vi.fn(() => true),
}));
const demo = vi.hoisted(() => ({ enabled: vi.fn(() => false) }));
vi.mock("@/lib/demo/mode", () => ({ demoModeEnabled: demo.enabled }));
vi.mock("@/lib/local-store", () => ({
  localStoreSupported: store.supported,
  openLocalStore: store.open,
}));

const {
  ARCHIVE_INBOX_SCAN_LIMIT,
  getArchiveInboxItem,
  listArchiveInbox,
  listArchiveInboxCopies,
  listArchiveInboxMessageMetadata,
  listArchiveTotals,
  removeArchiveInboxItem,
  restoreArchiveInboxItem,
} = await import("./archiveInbox");
const { loadNodeSqlite, nodeSqliteLocalStore } = await import("@/lib/local-store/node-sqlite");
const { persistDerivedCapture } = await import("@/lib/local-store/captures");
const { normalizeSourceFacts, extractSourceEvents } = await import("@relay/domain");

import type { IngressEnvelope } from "@relay/contracts";

const sqlite = await loadNodeSqlite();

const TENANT = "profile-a";
const OTHER_TENANT = "profile-b";

function item(
  id: string,
  capturedAt: number,
  overrides: Partial<ArchiveReadItem> = {},
): ArchiveReadItem {
  const base: ArchiveReadItem = {
    id,
    profileId: TENANT,
    sourceKind: "notification",
    capturedAt,
    status: "complete",
    applicationId: "com.example.syntheticbank",
    sender: "Example Bank",
    subject: `Subject ${id}`,
    body: `Body ${id}`,
    occurredAt: new Date(capturedAt).toISOString(),
    quiet: false,
  };
  const next = { ...base, ...overrides } as Record<string, unknown>;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete next[key];
  }
  return next as unknown as ArchiveReadItem;
}

function cursorKey(row: ArchiveReadItem): [number, string, string] {
  return [row.capturedAt, row.profileId, row.id];
}

function compareDesc(left: ArchiveReadItem, right: ArchiveReadItem): number {
  const [la, lp, li] = cursorKey(left);
  const [ra, rp, ri] = cursorKey(right);
  if (la !== ra) return ra - la;
  if (lp !== rp) return rp.localeCompare(lp);
  return ri.localeCompare(li);
}

function beforeCursor(row: ArchiveReadItem, cursor: ArchiveCursor): boolean {
  const [rc, rp, ri] = cursorKey(row);
  const [bc, bp, bi] = [cursor.beforeCapturedAt, cursor.beforeProfileId, cursor.beforeId];
  if (rc !== bc) return rc < bc;
  if (rp !== bp) return rp < bp;
  return ri < bi;
}

function archiveEnvelope(id: string, subject = `Subject ${id}`): IngressEnvelope {
  return {
    schemaVersion: 1,
    id,
    occurredAt: "2026-09-27T10:00:00Z",
    capturedAt: "2026-09-27T10:00:01Z",
    source: {
      kind: "notification",
      externalId: `synthetic-${id}`,
      applicationId: "com.example.syntheticbank",
    },
    sender: "Example Bank",
    subject,
    body: `Body ${id}`,
    attributes: {},
  };
}

function derivationFor(envelope: IngressEnvelope) {
  const factSet = normalizeSourceFacts(envelope);
  return {
    eventSet: extractSourceEvents(factSet),
    eventSetFingerprint: "e".repeat(64),
    factSet,
    factSetFingerprint: "f".repeat(64),
  };
}

function localStore() {
  if (sqlite === undefined) throw new Error("node:sqlite unavailable");
  const { close, store: database } = nodeSqliteLocalStore(sqlite);
  store.open.mockResolvedValue(database);
  store.supported.mockReturnValue(true);
  return { close, database };
}

beforeEach(() => {
  vi.clearAllMocks();
  native.rows = [];
  native.getStorageStatus.mockResolvedValue({
    freeBytes: 800_000_000,
    lowSpace: false,
    relayBytes: 0,
    writeReserveBytes: 64 * 1024 * 1024,
  });
  native.recordDerivedOnlyArchiveEntries.mockImplementation(
    (entries: DerivedArchivePlaceholder[]) => {
      for (const entry of entries) {
        if (!native.rows.some((row) => row.id === entry.id && row.profileId === entry.profileId)) {
          native.rows.push({
            id: entry.id,
            profileId: entry.profileId,
            sourceKind: entry.sourceKind,
            capturedAt: entry.capturedAt,
            status: "derived-only",
            quiet: false,
          });
        }
      }
      return Promise.resolve();
    },
  );
  const sortedRows = (
    cursor: ArchiveCursor | null,
    options: {
      fromCapturedAt?: number | undefined;
      toCapturedAt?: number | undefined;
      quietOnly?: boolean | undefined;
      sourceKind?: string | undefined;
    } = {},
  ) =>
    [...native.rows]
      .filter((row) => options.quietOnly !== true || row.quiet)
      .filter(
        (row) => options.fromCapturedAt === undefined || row.capturedAt >= options.fromCapturedAt,
      )
      .filter((row) => options.toCapturedAt === undefined || row.capturedAt < options.toCapturedAt)
      .filter((row) => options.sourceKind === undefined || row.sourceKind === options.sourceKind)
      .sort(compareDesc)
      .filter((row) => cursor === null || beforeCursor(row, cursor));
  const cursorFor = (row: ArchiveReadItem): ArchiveCursor => ({
    beforeCapturedAt: row.capturedAt,
    beforeProfileId: row.profileId,
    beforeId: row.id,
  });
  const metadataFor = (row: ArchiveReadItem): ArchiveInboxMetadataItem => ({
    id: row.id,
    profileId: row.profileId,
    sourceKind: row.sourceKind,
    capturedAt: row.capturedAt,
    status: row.status,
    quiet: row.quiet,
    ...(row.repeatKey === undefined ? {} : { repeatKey: row.repeatKey }),
  });
  native.getArchiveInboxGroupMetadata.mockImplementation(
    (keys: string[], fromCapturedAt: number, toCapturedAt: number) =>
      Promise.resolve({
        items: [...native.rows]
          .filter(
            (row) =>
              row.repeatKey !== undefined &&
              keys.includes(row.repeatKey) &&
              row.capturedAt >= fromCapturedAt &&
              row.capturedAt < toCapturedAt,
          )
          .sort(compareDesc)
          .map(metadataFor),
      }),
  );
  native.backfillRepeatKeys.mockResolvedValue({
    processed: 0,
    updated: 0,
    hasMore: false,
    nextCursor: null,
  });
  native.getArchivePage.mockImplementation(
    (
      cursor: ArchiveCursor | null,
      limit: number,
      dateBounds?: { fromCapturedAt?: number; toCapturedAt?: number },
      quietOnly?: boolean,
    ) => {
      const eligible = sortedRows(cursor, { ...dateBounds, quietOnly });
      return Promise.resolve({ items: eligible.slice(0, limit), hasMore: eligible.length > limit });
    },
  );
  native.getArchiveInboxMetadataPage.mockImplementation(
    (
      cursor: ArchiveCursor | null,
      limit: number,
      options?: {
        fromCapturedAt?: number;
        toCapturedAt?: number;
        quietOnly?: boolean;
        sourceKind?: string;
      },
    ) => {
      const eligible = sortedRows(cursor, options ?? {});
      const items = eligible.slice(0, limit).map(metadataFor);
      const last = eligible[limit - 1];
      return Promise.resolve({
        items,
        hasMore: eligible.length > limit,
        nextCursor: eligible.length > limit && last !== undefined ? cursorFor(last) : null,
      });
    },
  );
  native.getArchiveItems.mockImplementation((entries: Array<{ id: string; profileId: string }>) =>
    Promise.resolve(
      entries.flatMap((entry) => {
        const row = native.rows.find(
          (candidate) => candidate.id === entry.id && candidate.profileId === entry.profileId,
        );
        return row === undefined ? [] : [row];
      }),
    ),
  );
  native.getArchiveItem.mockImplementation((profileId: string, id: string) =>
    Promise.resolve(
      native.rows.find((row) => row.profileId === profileId && row.id === id) ?? null,
    ),
  );
  native.getArchiveEnvelopes.mockImplementation(
    (entries: Array<{ id: string; profileId: string }>): Promise<ArchiveEnvelopeItem[]> =>
      Promise.resolve(
        entries.flatMap((entry) => {
          const row = native.rows.find(
            (candidate) => candidate.profileId === entry.profileId && candidate.id === entry.id,
          );
          if (row === undefined) return [];
          return [
            {
              id: row.id,
              profileId: row.profileId,
              sourceKind: row.sourceKind,
              capturedAt: row.capturedAt,
              status: row.status,
              envelopeJson: JSON.stringify({
                source: {
                  kind: row.sourceKind,
                  applicationId: row.applicationId ?? null,
                },
              }),
            },
          ];
        }),
      ),
  );
  native.getArchiveVisibleCount.mockImplementation(
    (options?: { fromCapturedAt?: number; toCapturedAt?: number; sourceKind?: string }) =>
      Promise.resolve(
        native.rows.filter(
          (row) =>
            (options?.fromCapturedAt === undefined || row.capturedAt >= options.fromCapturedAt) &&
            (options?.toCapturedAt === undefined || row.capturedAt < options.toCapturedAt) &&
            (options?.sourceKind === undefined || row.sourceKind === options.sourceKind),
        ).length,
      ),
  );
  native.getArchiveHiddenSummaryKeys.mockImplementation(() => Promise.resolve([]));
  demo.enabled.mockReturnValue(false);
});

describe.skipIf(sqlite === undefined)("archive inbox read", () => {
  it("pages across every account and includes rows with no derived metadata", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    native.rows = [
      item("a-new", base + 2_000, { profileId: TENANT }),
      item("b-new", base + 2_000, { profileId: OTHER_TENANT, applicationId: "com.example.other" }),
      item("a-old", base + 1_000, { profileId: TENANT }),
    ];
    const { close } = localStore();
    try {
      const first = await listArchiveInbox({ limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).not.toBeNull();
      const second = await listArchiveInbox({ limit: 2, cursor: first.nextCursor });
      expect(second.items).toHaveLength(1);
      expect(second.hasMore).toBe(false);
      const ids = [...first.items, ...second.items].map((row) => `${row.profileId}:${row.id}`);
      expect(ids.sort()).toEqual(["profile-a:a-new", "profile-a:a-old", "profile-b:b-new"]);
      const archiveOnly = first.items.find((row) => row.id === "a-new");
      expect(archiveOnly?.quiet).toBe(false);
      expect(archiveOnly?.needsYou).toBe(false);
      expect(archiveOnly?.derived).toBeNull();
    } finally {
      close();
    }
  });

  it("filters to any of several applications and treats an empty list as no matches", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    native.rows = [
      item("a-new", base + 3_000, { applicationId: "com.example.a" }),
      item("b-new", base + 2_000, { applicationId: "com.example.b" }),
      item("c-new", base + 1_000, { applicationId: "com.example.c" }),
    ];
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({
        filter: { applicationIds: ["com.example.a", "com.example.b"] },
        limit: 10,
      });
      expect(page.items.map((row) => row.id)).toEqual(["a-new", "b-new"]);
      const none = await listArchiveInbox({ filter: { applicationIds: [] }, limit: 10 });
      expect(none.items).toEqual([]);
    } finally {
      close();
    }
  });

  it("lists each message once without grouping and skips removed rows and other days", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    native.rows = [
      ...Array.from({ length: 13 }, (_, index) =>
        item(`repeat-${String(index)}`, base + 13_000 - index * 100, { repeatKey: "same" }),
      ),
      item("oversized", base + 500, { status: "too-large" }),
      item("outside", base - 86_400_000),
    ];
    const { close } = localStore();
    try {
      await removeArchiveInboxItem(TENANT, "repeat-0");
      const rows = await listArchiveInboxMessageMetadata({
        fromCapturedAt: base,
        toCapturedAt: base + 86_400_000,
      });
      expect(rows).toHaveLength(13);
      expect(rows.filter((row) => row.repeatKey === "same")).toHaveLength(12);
      expect(rows.find((row) => row.id === "oversized")?.status).toBe("too-large");
      expect(rows.some((row) => row.id === "repeat-0")).toBe(false);
      expect(rows.some((row) => row.id === "outside")).toBe(false);
      expect(native.getArchivePage).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it("carries the saved conversation title and searches it", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    native.rows = [
      item("group-chat", base, {
        conversationTitle: "Weekend Trip",
        sender: "Linus",
        subject: "Snacks",
        body: "Bringing snacks",
      }),
    ];
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ limit: 10, filter: { query: "weekend trip" } });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.conversationTitle).toBe("Weekend Trip");
      expect(page.items[0]?.sender).toBe("Linus");
    } finally {
      close();
    }
  });

  it("joins derived category and reason so Needs you has one list with reasons", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    const dueEnvelope = archiveEnvelope("20000000-0000-4000-8000-000000000101");
    const unsureEnvelope = archiveEnvelope("20000000-0000-4000-8000-000000000102");
    native.rows = [
      item(dueEnvelope.id, base + 2_000),
      item(unsureEnvelope.id, base + 1_000, {
        applicationId: "com.example.other",
        profileId: OTHER_TENANT,
      }),
    ];
    const { close, database } = localStore();
    try {
      await persistDerivedCapture(
        database,
        TENANT,
        dueEnvelope,
        derivationFor(dueEnvelope),
        new Date(base + 2_000).toISOString(),
      );
      await persistDerivedCapture(
        database,
        OTHER_TENANT,
        unsureEnvelope,
        derivationFor(unsureEnvelope),
        new Date(base + 1_000).toISOString(),
      );
      await database.runAsync(
        "UPDATE relay_events SET due_at = ? WHERE tenant_id = ? AND source_item_id = ?",
        ["2026-09-28T17:00:00.000Z", TENANT, dueEnvelope.id],
      );
      await database.runAsync(
        "UPDATE relay_events SET date_ambiguity = 'contradictory' WHERE tenant_id = ? AND source_item_id = ?",
        [OTHER_TENANT, unsureEnvelope.id],
      );
      await database.runAsync(
        `INSERT INTO categories (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'cat-due', 'due', 'Bills', 'bills', 0, 0, 0)`,
        [TENANT],
      );
      await database.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at)
         VALUES (?, 'class-1', ?, 'cat-due', 'deterministic', 'device', ?)`,
        [TENANT, dueEnvelope.id, new Date(base).toISOString()],
      );

      const needsYou = await listArchiveInbox({ list: "needs-you", limit: 10 });
      expect(needsYou.items).toHaveLength(2);
      const due = needsYou.items.find((row) => row.id === dueEnvelope.id);
      expect(due?.reason).toBe("has-date");
      expect(due?.needsYou).toBe(true);
      expect(due?.category).toEqual({ id: "cat-due", name: "Bills", slug: "due" });
      expect(due?.scheduledAt).toBe("2026-09-28T17:00:00.000Z");
      const unsure = needsYou.items.find((row) => row.id === unsureEnvelope.id);
      expect(unsure?.reason).toBe("unsure");
      expect(unsure?.reviewReasons.join(" ")).toContain("conflicting");

      const unsureFiltered = await listArchiveInbox({
        filter: { reason: "unsure" },
        limit: 10,
      });
      expect(unsureFiltered.items.map((row) => row.id)).toEqual([unsureEnvelope.id]);
      const quiet = await listArchiveInbox({ list: "quiet", limit: 10 });
      expect(quiet.items).toHaveLength(0);
    } finally {
      close();
    }
  });

  it("applies app, category, reason and date filters across the whole archive, not one page", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    const oldId = "20000000-0000-4000-8000-000000000201";
    const oldEnvelope = archiveEnvelope(oldId);
    native.rows = [item(oldId, base)];
    for (let index = 1; index < 260; index += 1) {
      native.rows.push(
        item(`newer-${String(index).padStart(3, "0")}`, base + index * 60_000, {
          applicationId: "com.example.other",
          body: "Unrelated",
          subject: "Unrelated",
        }),
      );
    }
    const { close, database } = localStore();
    try {
      await persistDerivedCapture(
        database,
        TENANT,
        oldEnvelope,
        derivationFor(oldEnvelope),
        new Date(base).toISOString(),
      );
      await database.runAsync(
        "UPDATE relay_events SET due_at = ? WHERE tenant_id = ? AND source_item_id = ?",
        ["2026-09-02T09:00:00.000Z", TENANT, oldId],
      );
      await database.runAsync(
        `INSERT INTO categories (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'cat-match', 'match', 'Matched', 'matched', 0, 0, 0)`,
        [TENANT],
      );
      await database.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at)
         VALUES (?, 'class-match', ?, 'cat-match', 'deterministic', 'device', ?)`,
        [TENANT, oldId, new Date(base).toISOString()],
      );

      const page = await listArchiveInbox({
        filter: {
          applicationId: "com.example.syntheticbank",
          categoryId: "cat-match",
          fromCapturedAt: base,
          reason: "has-date",
          toCapturedAt: base + 1,
        },
        limit: 5,
      });
      expect(page.items.map((row) => row.id)).toEqual([oldId]);

      const unfiled = await listArchiveInbox({
        filter: { categoryId: "unfiled", applicationId: "com.example.other" },
        limit: 5,
      });
      expect(unfiled.items).toHaveLength(5);
      expect(unfiled.items.every((row) => row.category === null)).toBe(true);
    } finally {
      close();
    }
  });

  it("lists only recorded quiet decisions in Quiet and lets one message be in both lists", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    const dueId = "20000000-0000-4000-8000-000000000401";
    const dueEnvelope = archiveEnvelope(dueId);
    native.rows = [
      item(dueId, base + 2_000, { quiet: true }),
      item("unquiet", base + 1_000, { quiet: false }),
      item("plain-quiet", base, { quiet: true, applicationId: "com.example.other" }),
    ];
    const { close, database } = localStore();
    try {
      await persistDerivedCapture(
        database,
        TENANT,
        dueEnvelope,
        derivationFor(dueEnvelope),
        new Date(base + 2_000).toISOString(),
      );
      await database.runAsync(
        "UPDATE relay_events SET due_at = ? WHERE tenant_id = ? AND source_item_id = ?",
        ["2026-09-28T17:00:00.000Z", TENANT, dueId],
      );

      const all = await listArchiveInbox({ limit: 10 });
      expect(all.items.find((row) => row.id === dueId)?.quiet).toBe(true);
      expect(all.items.find((row) => row.id === "unquiet")?.quiet).toBe(false);

      const needsYou = await listArchiveInbox({ list: "needs-you", limit: 10 });
      expect(needsYou.items.map((row) => row.id)).toEqual([dueId]);

      const quiet = await listArchiveInbox({ list: "quiet", limit: 10 });
      expect(quiet.items.map((row) => row.id).sort()).toEqual([dueId, "plain-quiet"].sort());
    } finally {
      close();
    }
  });

  it("caps checked messages per call and returns a cursor to keep scanning for a rare match", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    native.rows = [item("old-match", base, { applicationId: "com.example.match" })];
    for (let index = 1; index <= ARCHIVE_INBOX_SCAN_LIMIT + 20; index += 1) {
      native.rows.push(
        item(`newer-${String(index).padStart(3, "0")}`, base + index * 60_000, {
          applicationId: "com.example.other",
          body: "Unrelated",
          subject: "Unrelated",
        }),
      );
    }
    const { close } = localStore();
    try {
      const first = await listArchiveInbox({
        filter: { applicationId: "com.example.match" },
        limit: 5,
      });
      expect(first.items).toEqual([]);
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).not.toBeNull();
      expect(native.getArchiveInboxMetadataPage).toHaveBeenCalledTimes(1);
      expect(native.getArchiveInboxMetadataPage.mock.calls[0]?.[1]).toBe(ARCHIVE_INBOX_SCAN_LIMIT);

      let cursor = first.nextCursor;
      let found: string[] = [];
      let calls = 0;
      while (cursor !== null && found.length === 0 && calls < 10) {
        const next = await listArchiveInbox({
          cursor,
          filter: { applicationId: "com.example.match" },
          limit: 5,
        });
        found = next.items.map((row) => row.id);
        cursor = next.hasMore ? next.nextCursor : null;
        calls += 1;
      }
      expect(found).toEqual(["old-match"]);
      expect(calls).toBe(1);
      expect(native.getArchiveInboxMetadataPage).toHaveBeenCalledTimes(2);
    } finally {
      close();
    }
  });

  it("reads only as many messages as an unfiltered page needs", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    native.rows = Array.from({ length: 120 }, (_, index) =>
      item(`row-${String(index).padStart(3, "0")}`, base + index * 1_000),
    );
    const { close } = localStore();
    try {
      const first = await listArchiveInbox({ limit: 50 });
      expect(first.items).toHaveLength(50);
      expect(first.hasMore).toBe(true);
      expect(native.getArchivePage).toHaveBeenCalledTimes(1);
      expect(native.getArchivePage.mock.calls[0]?.[1]).toBe(50);
      expect(native.getArchivePage.mock.calls[0]?.[3]).toBe(false);

      const second = await listArchiveInbox({ cursor: first.nextCursor, limit: 50 });
      expect(second.items).toHaveLength(50);
      expect(native.getArchivePage).toHaveBeenLastCalledWith(expect.anything(), 50, {}, false);
    } finally {
      close();
    }
  });

  it("asks the archive for quiet rows only before decrypting them", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    native.rows = [item("old-quiet", base, { quiet: true })];
    for (let index = 1; index <= 80; index += 1) {
      native.rows.push(
        item(`newer-noisy-${String(index).padStart(3, "0")}`, base + index * 1_000, {
          quiet: false,
        }),
      );
    }
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ list: "quiet", limit: 10 });
      expect(page.items.map((row) => row.id)).toEqual(["old-quiet"]);
      expect(page.hasMore).toBe(false);
      expect(native.getArchivePage).toHaveBeenCalledTimes(1);
      expect(native.getArchivePage.mock.calls[0]?.[1]).toBe(10);
      expect(native.getArchivePage.mock.calls[0]?.[3]).toBe(true);
    } finally {
      close();
    }
  });

  it("passes date limits into the archive scan itself", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    native.rows = [
      item("older", base - 1_000),
      item("inside", base + 1_000),
      item("newer", base + 5_000),
    ];
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({
        filter: { fromCapturedAt: base, toCapturedAt: base + 2_000 },
        limit: 10,
      });
      expect(page.items.map((row) => row.id)).toEqual(["inside"]);
      expect(native.getArchivePage.mock.calls[0]?.[2]).toEqual({
        fromCapturedAt: base,
        toCapturedAt: base + 2_000,
      });
    } finally {
      close();
    }
  });

  it("records and lists a derived-only placeholder for a local row with no archive capture", async () => {
    const id = "20000000-0000-4000-8000-000000000301";
    const envelope = archiveEnvelope(id);
    const { close, database } = localStore();
    try {
      await persistDerivedCapture(
        database,
        TENANT,
        envelope,
        derivationFor(envelope),
        "2026-09-27T10:00:01.000Z",
      );
      const page = await listArchiveInbox({ limit: 10 });
      expect(native.recordDerivedOnlyArchiveEntries).toHaveBeenCalled();
      expect(native.recordDerivedOnlyArchiveEntries.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            profileId: TENANT,
            id,
            sourceKind: "notification",
            capturedAt: Date.parse("2026-09-27T10:00:01Z"),
          }),
        ]),
      );
      expect(page.items.map((row) => row.id)).toEqual([id]);
      expect(page.items[0]?.status).toBe("derived-only");
      expect(page.items[0]?.derived).not.toBeNull();
    } finally {
      close();
    }
  });

  it("keeps too-large separate from unreadable and reports low storage", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    const statusOnly = (
      id: string,
      capturedAt: number,
      status: ArchiveReadItem["status"],
    ): ArchiveReadItem => {
      const row = item(id, capturedAt);
      delete row.body;
      delete row.subject;
      return { ...row, status };
    };
    native.rows = [
      statusOnly("too-big", base + 3_000, "too-large"),
      statusOnly("damaged", base + 2_000, "unreadable"),
      statusOnly("missing", base + 1_000, "derived-only"),
    ];
    native.getStorageStatus.mockResolvedValue({
      freeBytes: 300_000_000,
      lowSpace: true,
      relayBytes: 0,
      writeReserveBytes: 64 * 1024 * 1024,
    });
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ limit: 10 });
      expect(page.items.map((row) => row.status)).toEqual([
        "too-large",
        "unreadable",
        "derived-only",
      ]);
      expect(page.storage.lowSpace).toBe(true);
      expect(page.storage.freeBytes).toBe(300_000_000);
    } finally {
      close();
    }
  });

  it("answers from the synthetic demo archive without opening the local store", async () => {
    demo.enabled.mockReturnValue(true);
    store.supported.mockReturnValue(true);
    store.open.mockClear();
    try {
      const page = await listArchiveInbox({ list: "needs-you", limit: 10 });
      expect(page.items).toHaveLength(3);
      expect(page.items.every((row) => row.needsYou)).toBe(true);
      expect(store.open).not.toHaveBeenCalled();
      expect(native.getArchivePage).not.toHaveBeenCalled();
    } finally {
      demo.enabled.mockReturnValue(false);
    }
  });

  it("answers demo totals and single-item reads, and removes or restores in the demo archive", async () => {
    demo.enabled.mockReturnValue(true);
    store.supported.mockReturnValue(true);
    store.open.mockClear();
    try {
      const totals = await listArchiveTotals();
      expect(totals.categories.find((category) => category.slug === "delivery")?.count).toBe(4);
      expect(totals.categories.find((category) => category.slug === "travel")?.count).toBe(1);
      expect(
        totals.apps.some((app) => app.applicationId === "com.amazon.mShop.android.shopping"),
      ).toBe(true);
      expect(totals.apps.some((app) => app.sourceKind === "sms")).toBe(true);

      const monzo = await listArchiveTotals({ applicationId: "com.monzo.android" });
      expect(monzo.categories.find((category) => category.slug === "delivery")?.count).toBe(0);
      expect(monzo.categories.find((category) => category.slug === "transaction")?.count).toBe(2);
      expect(monzo.unfiledCount).toBe(0);
      const sms = await listArchiveTotals({ sourceKind: "sms" });
      expect(sms.categories.find((category) => category.slug === "personal")?.count).toBe(2);

      const row = await getArchiveInboxItem("demo-profile", "demo-amazon-parcel");
      expect(row?.title).toBe("Your parcel is out for delivery");
      expect(await getArchiveInboxItem("demo-profile", "missing")).toBeNull();

      await removeArchiveInboxItem("demo-profile", "demo-amazon-parcel");
      const hidden = await listArchiveInbox({ visibility: "hidden", limit: 50 });
      expect(hidden.items.map((entry) => entry.id)).toContain("demo-amazon-parcel");
      const visible = await listArchiveInbox({ limit: 50 });
      expect(visible.items.map((entry) => entry.id)).not.toContain("demo-amazon-parcel");
      expect((await listArchiveTotals()).categories.find((c) => c.slug === "delivery")?.count).toBe(
        3,
      );

      await restoreArchiveInboxItem("demo-profile", "demo-amazon-parcel");
      const restored = await listArchiveInbox({ limit: 50 });
      expect(restored.items.map((entry) => entry.id)).toContain("demo-amazon-parcel");
      expect(store.open).not.toHaveBeenCalled();
    } finally {
      await restoreArchiveInboxItem("demo-profile", "demo-amazon-parcel");
      demo.enabled.mockReturnValue(false);
    }
  });

  it("reads one archived message by profile and id and removes or restores it without an account", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    const id = "20000000-0000-4000-8000-000000000501";
    native.rows = [
      item(id, base, { profileId: TENANT }),
      item(id, base, { profileId: OTHER_TENANT, applicationId: "com.example.other" }),
    ];
    const { close } = localStore();
    try {
      const read = await getArchiveInboxItem(OTHER_TENANT, id);
      expect(read?.profileId).toBe(OTHER_TENANT);
      expect(read?.id).toBe(id);
      expect(read?.applicationId).toBe("com.example.other");
      expect(await getArchiveInboxItem(TENANT, "missing")).toBeNull();
      expect(native.getArchiveItem).toHaveBeenCalledWith(OTHER_TENANT, id);

      await removeArchiveInboxItem(OTHER_TENANT, id);
      const visible = await listArchiveInbox({ limit: 10 });
      expect(visible.items.map((row) => row.profileId)).toEqual([TENANT]);
      const hidden = await listArchiveInbox({ limit: 10, visibility: "hidden" });
      expect(hidden.items.map((row) => row.profileId)).toEqual([OTHER_TENANT]);
      expect(hidden.items[0]?.hidden).toBe(true);

      await restoreArchiveInboxItem(OTHER_TENANT, id);
      const restored = await listArchiveInbox({ limit: 10 });
      expect(restored.items).toHaveLength(2);
      expect((await getArchiveInboxItem(OTHER_TENANT, id))?.hidden).toBe(false);
    } finally {
      close();
    }
  });

  it("removes an archive row that has no derived record yet and puts it back", async () => {
    native.rows = [item("unprocessed-row", Date.parse("2026-09-27T10:00:00Z"))];
    const { close } = localStore();
    try {
      await removeArchiveInboxItem(TENANT, "unprocessed-row");
      expect((await listArchiveInbox({ limit: 10 })).items).toEqual([]);
      const hidden = await listArchiveInbox({ limit: 10, visibility: "hidden" });
      expect(hidden.items.map((row) => row.id)).toEqual(["unprocessed-row"]);
      expect(hidden.items[0]?.hidden).toBe(true);
      await restoreArchiveInboxItem(TENANT, "unprocessed-row");
      expect((await listArchiveInbox({ limit: 10 })).items.map((row) => row.id)).toEqual([
        "unprocessed-row",
      ]);
    } finally {
      close();
    }
  });

  it("restores a legacy event-level hidden row along with the local hide record", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    const id = "20000000-0000-4000-8000-000000000505";
    const envelope = archiveEnvelope(id);
    native.rows = [item(id, base)];
    const { close, database } = localStore();
    try {
      await persistDerivedCapture(
        database,
        TENANT,
        envelope,
        derivationFor(envelope),
        new Date(base).toISOString(),
      );
      const event = await database.getFirstAsync<{ id: string }>(
        "SELECT id FROM relay_events WHERE tenant_id = ? AND source_item_id = ?",
        [TENANT, id],
      );
      expect(event?.id).toBeDefined();
      await database.runAsync(
        `INSERT INTO hidden_inbox_events (tenant_id, event_id, hidden_at, profile_id)
         VALUES (?, ?, ?, ?)`,
        [TENANT, event?.id ?? "", new Date(base).toISOString(), TENANT],
      );
      const hidden = await listArchiveInbox({ limit: 10, visibility: "hidden" });
      expect(hidden.items.map((row) => row.id)).toEqual([id]);
      expect((await listArchiveInbox({ limit: 10 })).items).toEqual([]);

      await restoreArchiveInboxItem(TENANT, id);
      expect((await listArchiveInbox({ limit: 10 })).items.map((row) => row.id)).toEqual([id]);
      expect((await listArchiveInbox({ limit: 10, visibility: "hidden" })).items).toEqual([]);
    } finally {
      close();
    }
  });

  it("sends derived-only placeholders once and skips them on the next launch", async () => {
    const id = "20000000-0000-4000-8000-000000000601";
    const envelope = archiveEnvelope(id);
    const { close, database } = localStore();
    try {
      await persistDerivedCapture(
        database,
        TENANT,
        envelope,
        derivationFor(envelope),
        "2026-09-27T10:00:01.000Z",
      );
      await listArchiveInbox({ limit: 10 });
      expect(native.recordDerivedOnlyArchiveEntries).toHaveBeenCalledTimes(1);
      const marker = await database.getFirstAsync<{ count: number }>(
        "SELECT COUNT(*) AS count FROM archive_placeholder_sync",
        [],
      );
      expect(marker?.count).toBe(1);

      // A new launch hands out a fresh store handle but keeps the same database file.
      store.open.mockResolvedValue({ ...database });
      await listArchiveInbox({ limit: 10 });
      expect(native.recordDerivedOnlyArchiveEntries).toHaveBeenCalledTimes(1);
    } finally {
      close();
    }
  });

  it("narrows app and category filters from the local store before decrypting, keeping unprocessed rows", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    const matchId = "20000000-0000-4000-8000-000000000701";
    const otherId = "20000000-0000-4000-8000-000000000702";
    const unprocessedId = "20000000-0000-4000-8000-000000000703";
    const unfiledProcessedId = "20000000-0000-4000-8000-000000000704";
    const matchEnvelope = {
      ...archiveEnvelope(matchId),
      source: { ...archiveEnvelope(matchId).source, applicationId: "com.example.match" },
    };
    const otherEnvelope = {
      ...archiveEnvelope(otherId),
      source: { ...archiveEnvelope(otherId).source, applicationId: "com.example.other" },
    };
    const unfiledEnvelope = {
      ...archiveEnvelope(unfiledProcessedId),
      source: { ...archiveEnvelope(unfiledProcessedId).source, applicationId: "com.example.other" },
    };
    native.rows = [
      item(otherId, base + 4_000, { applicationId: "com.example.other" }),
      item(unprocessedId, base + 3_000, { applicationId: "com.example.match" }),
      item(matchId, base + 2_000, { applicationId: "com.example.match" }),
      item(unfiledProcessedId, base + 1_000, { applicationId: "com.example.other" }),
    ];
    const { close, database } = localStore();
    try {
      for (const envelope of [matchEnvelope, otherEnvelope, unfiledEnvelope]) {
        await persistDerivedCapture(
          database,
          TENANT,
          envelope,
          derivationFor(envelope),
          new Date(base).toISOString(),
        );
      }
      await database.runAsync(
        `INSERT INTO categories (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'cat-match', 'match', 'Matched', 'matched', 0, 0, 0)`,
        [TENANT],
      );
      await database.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at)
         VALUES (?, 'class-match', ?, 'cat-match', 'deterministic', 'device', ?)`,
        [TENANT, matchId, new Date(base).toISOString()],
      );

      const byApp = await listArchiveInbox({
        filter: { applicationId: "com.example.match" },
        limit: 10,
      });
      expect(byApp.items.map((row) => row.id)).toEqual([unprocessedId, matchId]);
      const appDecrypted = native.getArchiveItems.mock.calls.flatMap(
        (call: Array<Array<{ id: string }>>) => call[0] ?? [],
      );
      expect(appDecrypted.map((entry: { id: string }) => entry.id).sort()).toEqual(
        [matchId, unprocessedId].sort(),
      );
      expect(appDecrypted.some((entry: { id: string }) => entry.id === otherId)).toBe(false);
      expect(appDecrypted.some((entry: { id: string }) => entry.id === unfiledProcessedId)).toBe(
        false,
      );

      native.getArchiveItems.mockClear();
      const byCategory = await listArchiveInbox({
        filter: { categoryId: "cat-match" },
        limit: 10,
      });
      expect(byCategory.items.map((row) => row.id)).toEqual([matchId]);
      expect(
        native.getArchiveItems.mock.calls
          .flatMap((call: Array<Array<{ id: string }>>) => call[0] ?? [])
          .map((entry: { id: string }) => entry.id),
      ).toEqual([matchId]);

      native.getArchiveItems.mockClear();
      const unfiled = await listArchiveInbox({
        filter: { categoryId: "unfiled" },
        limit: 10,
      });
      expect(unfiled.items.map((row) => row.id)).toEqual([
        otherId,
        unprocessedId,
        unfiledProcessedId,
      ]);
      expect(unfiled.items.every((row) => row.category === null)).toBe(true);
    } finally {
      close();
    }
  });

  it("does not subtract a removed message twice when it is also a hidden group summary", async () => {
    const t0 = Date.parse("2026-09-27T10:00:00Z");
    const id1 = "20000000-0000-4000-8000-000000000901";
    const id2 = "20000000-0000-4000-8000-000000000902";
    const id3 = "20000000-0000-4000-8000-000000000903";
    native.rows = [item(id1, t0 + 1), item(id2, t0 + 2), item(id3, t0 + 3)];
    const { close, database } = localStore();
    try {
      for (const id of [id1, id2, id3]) {
        const envelope = archiveEnvelope(id);
        await persistDerivedCapture(
          database,
          TENANT,
          envelope,
          derivationFor(envelope),
          new Date(t0).toISOString(),
        );
      }
      await removeArchiveInboxItem(TENANT, id1);
      native.getArchiveVisibleCount.mockResolvedValue(2);
      native.getArchiveHiddenSummaryKeys.mockResolvedValue([{ id: id1, profileId: TENANT }]);
      const totals = await listArchiveTotals();
      expect(totals.unfiledCount).toBe(2);
    } finally {
      close();
    }
  });

  it("survives 33,000 hidden group summaries without binding them as SQL variables", async () => {
    const t0 = Date.parse("2026-09-27T10:00:00Z");
    const id = "20000000-0000-4000-8000-000000000904";
    native.rows = [item(id, t0 + 1)];
    const { close, database } = localStore();
    try {
      const envelope = archiveEnvelope(id);
      await persistDerivedCapture(
        database,
        TENANT,
        envelope,
        derivationFor(envelope),
        new Date(t0).toISOString(),
      );
      native.getArchiveHiddenSummaryKeys.mockResolvedValue(
        Array.from({ length: 33_000 }, (_, index) => ({
          id: `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          profileId: TENANT,
        })),
      );
      const totals = await listArchiveTotals();
      expect(totals.unfiledCount).toBe(1);
    } finally {
      close();
    }
  });

  it("offers a derived-only row written while placeholders are being sent on the next launch", async () => {
    const t0 = Date.parse("2026-09-27T10:00:00Z");
    const id1 = "20000000-0000-4000-8000-000000000905";
    const id2 = "20000000-0000-4000-8000-000000000906";
    const first = localStore();
    try {
      const envelope1 = archiveEnvelope(id1);
      await persistDerivedCapture(
        first.database,
        TENANT,
        envelope1,
        derivationFor(envelope1),
        new Date(t0).toISOString(),
      );
      const original = native.recordDerivedOnlyArchiveEntries.getMockImplementation() as (
        entries: DerivedArchivePlaceholder[],
      ) => Promise<void>;
      native.recordDerivedOnlyArchiveEntries.mockImplementationOnce(
        async (entries: DerivedArchivePlaceholder[]) => {
          await original(entries);
          const envelope2 = archiveEnvelope(id2);
          await persistDerivedCapture(
            first.database,
            TENANT,
            envelope2,
            derivationFor(envelope2),
            new Date(t0).toISOString(),
          );
        },
      );
      await listArchiveInbox({});
      store.open.mockResolvedValue(
        new Proxy(first.database, {
          get: (target, property) => {
            const value: unknown = Reflect.get(target, property);
            return typeof value === "function"
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          },
        }),
      );
      const page = await listArchiveInbox({});
      expect(page.items.map((row) => row.id).sort()).toEqual([id1, id2].sort());
    } finally {
      first.close();
    }
  });

  it("does not mark rows skipped for a bad date as sent", async () => {
    const t0 = Date.parse("2026-09-27T10:00:00Z");
    const validId = "20000000-0000-4000-8000-000000000907";
    const badId = "20000000-0000-4000-8000-000000000908";
    const { close, database } = localStore();
    try {
      for (const id of [validId, badId]) {
        const envelope = archiveEnvelope(id);
        await persistDerivedCapture(
          database,
          TENANT,
          envelope,
          derivationFor(envelope),
          new Date(t0).toISOString(),
        );
      }
      await database.runAsync("UPDATE source_items SET captured_at = ? WHERE id = ?", [
        "not-a-date",
        badId,
      ]);
      await listArchiveInbox({ limit: 10 });
      expect(native.recordDerivedOnlyArchiveEntries).toHaveBeenCalledTimes(1);
      const sent = native.recordDerivedOnlyArchiveEntries.mock.calls[0]?.[0] as Array<{
        id: string;
      }>;
      expect(sent.map((entry) => entry.id)).toEqual([validId]);
      const rows = await database.getAllAsync<{ archive_id: string }>(
        "SELECT archive_id FROM archive_placeholder_sync",
        [],
      );
      expect(rows.map((row) => row.archive_id)).toEqual([validId]);
    } finally {
      close();
    }
  });

  it("narrows category counts and apps with app, source and date filters", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    const day = 24 * 60 * 60 * 1000;
    const oldId = "20000000-0000-4000-8000-000000000911";
    const newId = "20000000-0000-4000-8000-000000000912";
    const chatId = "20000000-0000-4000-8000-000000000913";
    const unprocessedId = "20000000-0000-4000-8000-000000000914";
    const envelopeAt = (id: string, capturedAt: number, app: string): IngressEnvelope => {
      const baseEnvelope = archiveEnvelope(id);
      return {
        ...baseEnvelope,
        capturedAt: new Date(capturedAt).toISOString(),
        occurredAt: new Date(capturedAt).toISOString(),
        source: { ...baseEnvelope.source, applicationId: app },
      };
    };
    const oldEnvelope = envelopeAt(oldId, base, "com.example.bank");
    const newEnvelope = envelopeAt(newId, base + day, "com.example.bank");
    const chatEnvelope = envelopeAt(chatId, base + day, "com.example.chat");
    native.rows = [
      item(unprocessedId, base + 2 * day - 1_000, { applicationId: "com.example.bank" }),
      item(chatId, base + day, { applicationId: "com.example.chat" }),
      item(newId, base + day, { applicationId: "com.example.bank" }),
      item(oldId, base, { applicationId: "com.example.bank" }),
    ];
    const { close, database } = localStore();
    try {
      for (const envelope of [oldEnvelope, newEnvelope, chatEnvelope]) {
        await persistDerivedCapture(
          database,
          TENANT,
          envelope,
          derivationFor(envelope),
          new Date(base).toISOString(),
        );
      }
      await database.runAsync(
        `INSERT INTO categories (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'cat-bills', 'bills', 'Bills', 'bills', 0, 0, 0), (?, 'cat-chat', 'chat', 'Chat', 'chat', 0, 0, 1)`,
        [TENANT, TENANT],
      );
      for (const [index, sourceId, categoryId] of [
        [0, oldId, "cat-bills"],
        [1, newId, "cat-bills"],
        [2, chatId, "cat-chat"],
      ] as const) {
        await database.runAsync(
          `INSERT INTO classifications
             (tenant_id, id, source_item_id, category_id, method, origin, created_at)
           VALUES (?, ?, ?, ?, 'deterministic', 'device', ?)`,
          [
            TENANT,
            `class-filter-${String(index)}`,
            sourceId,
            categoryId,
            new Date(base).toISOString(),
          ],
        );
      }

      const byDate = await listArchiveTotals({
        fromCapturedAt: base,
        toCapturedAt: base + 2 * day,
      });
      expect(
        Object.fromEntries(byDate.categories.map((category) => [category.id, category.count])),
      ).toEqual({ "cat-bills": 2, "cat-chat": 1 });
      expect(byDate.unfiledCount).toBe(1);
      expect(
        Object.fromEntries(
          byDate.apps.map((app) => [`${app.sourceKind}:${app.applicationId ?? ""}`, app.count]),
        ),
      ).toEqual({
        "notification:com.example.bank": 3,
        "notification:com.example.chat": 1,
      });

      const byApp = await listArchiveTotals({
        applicationId: "com.example.bank",
        sourceKind: "notification",
        fromCapturedAt: base,
        toCapturedAt: base + 2 * day,
      });
      expect(
        Object.fromEntries(byApp.categories.map((category) => [category.id, category.count])),
      ).toEqual({ "cat-bills": 2, "cat-chat": 0 });
      expect(byApp.unfiledCount).toBe(1);
      expect(byApp.apps).toEqual([
        {
          applicationId: "com.example.bank",
          sourceKind: "notification",
          count: 3,
        },
      ]);

      const bySource = await listArchiveTotals({ sourceKind: "sms" });
      expect(bySource.unfiledCount).toBe(0);
      expect(bySource.apps).toEqual([]);
      expect(bySource.categories.every((category) => category.count === 0)).toBe(true);
    } finally {
      close();
    }
  });

  it("excludes hidden group summary rows from filtered category and app counts", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    const hiddenSummaryId = "20000000-0000-4000-8000-000000000921";
    const visibleId = "20000000-0000-4000-8000-000000000922";
    const summaryEnvelope = archiveEnvelope(hiddenSummaryId);
    const visibleEnvelope = archiveEnvelope(visibleId);
    native.rows = [item(visibleId, base + 2_000), item(hiddenSummaryId, base + 1_000)];
    const { close, database } = localStore();
    try {
      for (const envelope of [summaryEnvelope, visibleEnvelope]) {
        await persistDerivedCapture(
          database,
          TENANT,
          envelope,
          derivationFor(envelope),
          new Date(base).toISOString(),
        );
      }
      await database.runAsync(
        `INSERT INTO categories (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'cat-bills', 'bills', 'Bills', 'bills', 0, 0, 0)`,
        [TENANT],
      );
      for (const [index, sourceId] of [hiddenSummaryId, visibleId].entries()) {
        await database.runAsync(
          `INSERT INTO classifications
             (tenant_id, id, source_item_id, category_id, method, origin, created_at)
           VALUES (?, ?, ?, 'cat-bills', 'deterministic', 'device', ?)`,
          [TENANT, `class-summary-${String(index)}`, sourceId, new Date(base).toISOString()],
        );
      }
      native.getArchiveVisibleCount.mockResolvedValue(1);
      native.getArchiveHiddenSummaryKeys.mockResolvedValue([
        { id: hiddenSummaryId, profileId: TENANT },
      ]);
      const totals = await listArchiveTotals();
      expect(totals.categories.find((category) => category.id === "cat-bills")?.count).toBe(1);
      expect(totals.unfiledCount).toBe(0);
      expect(totals.apps).toEqual([
        {
          applicationId: "com.example.syntheticbank",
          sourceKind: "notification",
          count: 1,
        },
      ]);
    } finally {
      close();
    }
  });

  it("looks up removed messages by saved ids without scanning the archive", async () => {
    const base = Date.parse("2026-09-27T10:00:00Z");
    const hiddenId = "20000000-0000-4000-8000-000000000931";
    native.rows = Array.from({ length: 250 }, (_, index) =>
      item(
        index === 249
          ? hiddenId
          : `20000000-0000-4000-8000-${String(1_000 + index).padStart(12, "0")}`,
        base + index * 1_000,
      ),
    );
    const { close } = localStore();
    try {
      await removeArchiveInboxItem(TENANT, hiddenId);
      native.getArchivePage.mockClear();
      native.getArchiveInboxMetadataPage.mockClear();
      native.getArchiveItems.mockClear();
      const page = await listArchiveInbox({ visibility: "hidden", limit: 10 });
      expect(page.items.map((row) => row.id)).toEqual([hiddenId]);
      expect(page.items[0]?.hidden).toBe(true);
      expect(page.hasMore).toBe(false);
      expect(native.getArchivePage).not.toHaveBeenCalled();
      expect(native.getArchiveInboxMetadataPage).not.toHaveBeenCalled();
      expect(native.getArchiveItems).toHaveBeenCalledTimes(1);
      expect(native.getArchiveItems.mock.calls[0]?.[0]).toEqual([
        { profileId: TENANT, id: hiddenId },
      ]);
    } finally {
      close();
    }
  });

  it("groups twelve identical copies into one row with an exact count and keeps every copy", async () => {
    const base = new Date(2026, 11, 31, 10, 0, 0).getTime();
    native.rows = Array.from({ length: 12 }, (_, index) =>
      item(`repeat-${String(index)}`, base + index * 60_000, {
        repeatKey: "key-ada-dinner",
        sender: "Ada Lovelace",
        subject: "Dinner?",
        body: "Are we still on for 7? I booked the window table.",
      }),
    );
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ list: "all", limit: 50 });
      expect(page.items).toHaveLength(1);
      const row = page.items[0];
      expect(row?.id).toBe("repeat-11");
      expect(row?.sender).toBe("Ada Lovelace");
      expect(row?.repeatCount).toBe(12);
      expect(row?.repeatQuietCount).toBe(0);
      expect(row?.repeatNeedsYouCount).toBe(0);
      expect(native.rows).toHaveLength(12);

      const copies = await listArchiveInboxCopies(row?.profileId ?? "", row?.id ?? "");
      expect(copies).toHaveLength(12);
      expect(copies.map((copy) => copy.id)).toEqual(
        Array.from({ length: 12 }, (_, index) => `repeat-${String(11 - index)}`),
      );
      expect(copies.every((copy) => copy.repeatCount === 1)).toBe(true);

      native.rows.push(
        item("repeat-12", base + 12 * 60_000, {
          repeatKey: "key-ada-dinner",
          sender: "Ada Lovelace",
          subject: "Dinner?",
          body: "Are we still on for 7? I booked the window table.",
        }),
      );
      const refreshed = await listArchiveInbox({ list: "all", limit: 50 });
      expect(refreshed.items).toHaveLength(1);
      expect(refreshed.items[0]?.repeatCount).toBe(13);
      expect(
        (await listArchiveInboxCopies(row?.profileId ?? "", refreshed.items[0]?.id ?? "")).length,
      ).toBe(13);
    } finally {
      close();
    }
  });

  it("keeps one group count across page boundaries and never repeats the group", async () => {
    const base = new Date(2026, 11, 31, 12, 0, 0).getTime();
    const unique = Array.from({ length: 2 }, (_, index) =>
      item(`unique-${String(index)}`, base + (2 - index) * 60_000, {
        applicationId: "com.example.parcel",
        sender: "ParcelPal",
        subject: "Parcel",
        body: `Parcel ${String(index)}`,
      }),
    );
    const copies = Array.from({ length: 4 }, (_, index) =>
      item(`copy-${String(index)}`, base - 10 * 60_000 + index * 60_000, {
        repeatKey: "key-page-group",
        sender: "Ada Lovelace",
        subject: "Dinner?",
        body: "Dinner",
      }),
    );
    // Oldest last in the array order: copies are older than the unique rows.
    copies.reverse();
    native.rows = [...unique, ...copies];
    const { close } = localStore();
    try {
      const first = await listArchiveInbox({ limit: 2 });
      expect(first.items.map((row) => row.id)).toEqual(["unique-0", "unique-1"]);
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).not.toBeNull();

      const second = await listArchiveInbox({ cursor: first.nextCursor, limit: 2 });
      expect(second.items).toHaveLength(1);
      expect(second.items[0]?.repeatCount).toBe(4);
      expect(second.items[0]?.id).toBe("copy-3");
      expect(second.hasMore).toBe(false);
      expect(new Set([...first.items, ...second.items].map((row) => row.id)).size).toBe(3);
      expect((await listArchiveInboxCopies(TENANT, "copy-3")).length).toBe(4);
    } finally {
      close();
    }
  });

  it("shows the full group count on page one when older copies cross a raw page boundary", async () => {
    const base = new Date(2026, 11, 31, 12, 40, 0).getTime();
    const unique = Array.from({ length: 41 }, (_, index) =>
      item(`parcel-${String(index).padStart(2, "0")}`, base - index * 60_000, {
        applicationId: "com.example.parcel",
        sender: "ParcelPal",
        subject: "Parcel",
        body: `Parcel ${String(index)}`,
      }),
    );
    const copies = Array.from({ length: 12 }, (_, index) =>
      item(`chat-${String(index).padStart(2, "0")}`, base - 90 * 60_000 - index * 60_000, {
        repeatKey: "key-boundary",
        sender: "Ada Lovelace",
        subject: "Dinner?",
        body: "Table for two at 7",
      }),
    );
    copies.reverse();
    native.rows = [...unique, ...copies];
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ limit: 50 });
      expect(page.items).toHaveLength(42);
      const group = page.items.find((row) => row.repeatCount === 12);
      expect(group?.repeatCount).toBe(12);
      expect(group?.subject).toBe("Dinner?");
      expect(page.hasMore).toBe(false);
      expect(page.items.filter((row) => row.subject === "Dinner?")).toHaveLength(1);
      expect((await listArchiveInboxCopies(TENANT, group?.id ?? "")).length).toBe(12);
    } finally {
      close();
    }
  });

  it("splits identical copies at local midnight rather than UTC midnight", async () => {
    const beforeOne = new Date(2026, 11, 29, 23, 58, 0, 0).getTime();
    const beforeTwo = new Date(2026, 11, 29, 23, 59, 0, 0).getTime();
    const beforeLast = new Date(2026, 11, 29, 23, 59, 59, 999).getTime();
    const afterMidnight = new Date(2026, 11, 30, 0, 0, 0, 0).getTime();
    const group = (id: string, capturedAt: number) =>
      item(id, capturedAt, {
        repeatKey: "key-midnight",
        sender: "Ada Lovelace",
        subject: "Dinner?",
        body: "Are we still on for 7?",
      });
    native.rows = [
      group("after", afterMidnight),
      group("before-last", beforeLast),
      group("before-two", beforeTwo),
      group("before-one", beforeOne),
    ];
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ limit: 10 });
      expect(page.items).toHaveLength(2);
      const after = page.items.find((row) => row.id === "after");
      const before = page.items.find((row) => row.id === "before-last");
      expect(after?.repeatCount).toBe(1);
      expect(before?.repeatCount).toBe(3);
      expect((await listArchiveInboxCopies(TENANT, "before-last")).map((row) => row.id)).toEqual([
        "before-last",
        "before-two",
        "before-one",
      ]);
      expect((await listArchiveInboxCopies(TENANT, "after")).map((row) => row.id)).toEqual([
        "after",
      ]);
    } finally {
      close();
    }
  });

  it("applies grouping in All, Needs you, search, app and date filters with per-list counts", async () => {
    const base = new Date(2026, 11, 31, 10, 0, 0).getTime();
    const dayStart = new Date(2026, 11, 31, 0, 0, 0).getTime();
    const dayEnd = new Date(2027, 0, 1, 0, 0, 0).getTime();
    const chatEnvelope = (id: string): IngressEnvelope => ({
      ...archiveEnvelope(id, "Dinner?"),
      source: {
        kind: "notification",
        externalId: `synthetic-${id}`,
        applicationId: "com.example.chatapp",
      },
      sender: "Ada Lovelace",
      body: "Table for two at 7",
    });
    const ids = Array.from(
      { length: 12 },
      (_, index) => `20000000-0000-4000-8000-0000000010${String(index).padStart(2, "0")}`,
    );
    const graceId = "20000000-0000-4000-8000-000000001099";
    native.rows = [
      ...ids.map((id, index) =>
        item(id, base + index * 1_000, {
          repeatKey: "key-needs",
          sender: "Ada Lovelace",
          subject: "Dinner?",
          body: "Table for two at 7",
          applicationId: "com.example.chatapp",
        }),
      ),
      item("parcel-row", base + 30_000, {
        applicationId: "com.example.parcel",
        sender: "ParcelPal",
        subject: "Parcel",
        body: "Parcel on the way",
      }),
      item(graceId, base + 20_000, {
        repeatKey: "key-grace-other",
        sender: "Grace Hopper",
        subject: "Lunch",
        body: "See you at noon",
        applicationId: "com.example.chatapp",
      }),
    ];
    const { close, database } = localStore();
    try {
      for (const id of ids) {
        const envelope = chatEnvelope(id);
        await persistDerivedCapture(
          database,
          TENANT,
          envelope,
          derivationFor(envelope),
          new Date(base).toISOString(),
        );
      }
      await database.runAsync("UPDATE relay_events SET due_at = ? WHERE tenant_id = ?", [
        "2027-01-01T17:00:00.000Z",
        TENANT,
      ]);

      const all = await listArchiveInbox({ list: "all", limit: 50 });
      expect(all.items).toHaveLength(3);
      const allGroup = all.items.find((row) => row.repeatCount === 12);
      expect(allGroup?.id).toBe(ids[11]);
      expect(allGroup?.needsYou).toBe(true);
      expect(allGroup?.repeatNeedsYouCount).toBe(12);

      const needsYou = await listArchiveInbox({ list: "needs-you", limit: 50 });
      expect(needsYou.items).toHaveLength(1);
      expect(needsYou.items[0]?.repeatCount).toBe(12);
      expect(needsYou.items[0]?.repeatNeedsYouCount).toBe(12);

      const searchAda = await listArchiveInbox({ filter: { query: "Ada" }, limit: 50 });
      expect(searchAda.items).toHaveLength(1);
      expect(searchAda.items[0]?.repeatCount).toBe(12);
      const searchDinner = await listArchiveInbox({ filter: { query: "Dinner" }, limit: 50 });
      expect(searchDinner.items).toHaveLength(1);
      expect(searchDinner.items[0]?.repeatCount).toBe(12);
      const searchParcel = await listArchiveInbox({ filter: { query: "Parcel" }, limit: 50 });
      expect(searchParcel.items.map((row) => row.id)).toEqual(["parcel-row"]);

      const appFilter = await listArchiveInbox({
        filter: { applicationId: "com.example.chatapp" },
        limit: 50,
      });
      expect(appFilter.items).toHaveLength(2);
      expect(appFilter.items.find((row) => row.repeatCount === 12)?.repeatCount).toBe(12);
      expect(appFilter.items.some((row) => row.id === graceId)).toBe(true);

      const today = await listArchiveInbox({
        filter: { fromCapturedAt: dayStart, toCapturedAt: dayEnd },
        limit: 50,
      });
      expect(today.items.find((row) => row.repeatCount === 12)?.repeatCount).toBe(12);

      const copies = await listArchiveInboxCopies(TENANT, ids[11], {
        list: "needs-you",
        limit: 50,
      });
      expect(copies).toHaveLength(12);
      expect(copies.map((copy) => copy.id)).toEqual([...ids].reverse());
    } finally {
      close();
    }
  });

  it("shows Quiet only when every copy is quiet and counts quiet copies separately", async () => {
    const base = new Date(2026, 11, 31, 10, 0, 0).getTime();
    native.rows = Array.from({ length: 12 }, (_, index) =>
      item(`quiet-mix-${String(index)}`, base + index * 1_000, {
        repeatKey: "key-mixed-quiet",
        sender: "Ada Lovelace",
        subject: "Dinner?",
        body: "Table for two at 7",
        quiet: index === 5,
      }),
    );
    const { close } = localStore();
    try {
      const all = await listArchiveInbox({ list: "all", limit: 50 });
      expect(all.items).toHaveLength(1);
      expect(all.items[0]?.repeatCount).toBe(12);
      expect(all.items[0]?.repeatQuietCount).toBe(1);
      expect(all.items[0]?.quiet).toBe(false);

      const quiet = await listArchiveInbox({ list: "quiet", limit: 50 });
      expect(quiet.items).toHaveLength(1);
      expect(quiet.items[0]?.repeatCount).toBe(1);
      expect(quiet.items[0]?.id).toBe("quiet-mix-5");
      expect(quiet.items[0]?.quiet).toBe(true);

      const copies = await listArchiveInboxCopies(TENANT, "quiet-mix-5", {
        list: "quiet",
        limit: 50,
      });
      expect(copies.map((copy) => copy.id)).toEqual(["quiet-mix-5"]);
    } finally {
      close();
    }
  });

  it("groups identical group-chat text from two authors and names both in the row and copies", async () => {
    const base = new Date(2026, 11, 31, 14, 0, 0).getTime();
    native.rows = [
      item("from-grace", base + 60_000, {
        repeatKey: "key-group-authors",
        conversationTitle: "Weekend Trip",
        sender: "Grace Hopper",
        subject: "Weekend Trip",
        body: "On my way",
      }),
      item("from-linus", base, {
        repeatKey: "key-group-authors",
        conversationTitle: "Weekend Trip",
        sender: "Linus",
        subject: "Weekend Trip",
        body: "On my way",
      }),
    ];
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ limit: 10 });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.repeatCount).toBe(2);
      expect(page.items[0]?.conversationTitle).toBe("Weekend Trip");
      expect(page.items[0]?.repeatAuthors).toEqual(["Grace Hopper", "Linus"]);
      const copies = await listArchiveInboxCopies(TENANT, "from-grace");
      expect(copies.map((copy) => copy.sender)).toEqual(["Grace Hopper", "Linus"]);
    } finally {
      close();
    }
  });

  it("finds a group when only an older copy matches the search and keeps its count and copies", async () => {
    const base = new Date(2026, 11, 31, 14, 0, 0).getTime();
    native.rows = [
      item("from-grace", base + 60_000, {
        repeatKey: "key-group-authors",
        conversationTitle: "Weekend Trip",
        sender: "Grace Hopper",
        subject: "Weekend Trip",
        body: "On my way",
      }),
      item("from-linus", base, {
        repeatKey: "key-group-authors",
        conversationTitle: "Weekend Trip",
        sender: "Linus",
        subject: "Weekend Trip",
        body: "On my way",
      }),
    ];
    const { close } = localStore();
    try {
      const byLinus = await listArchiveInbox({ filter: { query: "Linus" }, limit: 10 });
      expect(byLinus.items).toHaveLength(1);
      expect(byLinus.items[0]?.repeatCount).toBe(2);
      expect(byLinus.items[0]?.repeatAuthors).toEqual(["Grace Hopper", "Linus"]);
      const copies = await listArchiveInboxCopies(TENANT, byLinus.items[0]?.id ?? "", {
        filter: { query: "Linus" },
      });
      expect(copies.map((copy) => copy.id)).toEqual(["from-grace", "from-linus"]);

      const byGrace = await listArchiveInbox({ filter: { query: "Grace" }, limit: 10 });
      expect(byGrace.items).toHaveLength(1);
      expect(byGrace.items[0]?.repeatCount).toBe(2);

      const missing = await listArchiveInbox({ filter: { query: "Nobody" }, limit: 10 });
      expect(missing.items).toEqual([]);
      expect(
        await listArchiveInboxCopies(TENANT, "from-grace", { filter: { query: "Nobody" } }),
      ).toEqual([]);
    } finally {
      close();
    }
  });

  it("surfaces a repeat search read failure instead of returning no matches", async () => {
    const base = new Date(2026, 11, 31, 14, 0, 0).getTime();
    const grace = item("from-grace", base + 60_000, {
      repeatKey: "key-group-authors",
      conversationTitle: "Weekend Trip",
      sender: "Grace Hopper",
      subject: "Weekend Trip",
      body: "On my way",
    });
    const linus = item("from-linus", base, {
      repeatKey: "key-group-authors",
      conversationTitle: "Weekend Trip",
      sender: "Linus",
      subject: "Weekend Trip",
      body: "On my way",
    });
    native.rows = [grace, linus];
    const { close } = localStore();
    try {
      native.getArchiveItems
        .mockResolvedValueOnce([grace])
        .mockRejectedValueOnce(new Error("read failed"));
      await expect(
        listArchiveInbox({ filter: { query: "Linus" }, limit: 10 }),
      ).rejects.toMatchObject({ code: "ARCHIVE_REPEAT_SEARCH_FAILED" });
    } finally {
      close();
    }
  });

  it("keeps unkeyed and incomplete rows single and never merges them away", async () => {
    const base = new Date(2026, 11, 31, 10, 0, 0).getTime();
    native.rows = [
      item("incomplete-1", base + 2_000, {
        repeatKey: "key-not-complete",
        status: "incomplete",
        sender: "Ada",
        body: "Same",
      }),
      item("incomplete-2", base + 1_000, {
        repeatKey: "key-not-complete",
        status: "incomplete",
        sender: "Ada",
        body: "Same",
      }),
      item("unkeyed-1", base, { sender: "Ada", body: "Same" }),
    ];
    const { close } = localStore();
    try {
      const page = await listArchiveInbox({ limit: 10 });
      expect(page.items.map((row) => row.id)).toEqual([
        "incomplete-1",
        "incomplete-2",
        "unkeyed-1",
      ]);
      expect(page.items.every((row) => row.repeatCount === 1)).toBe(true);
    } finally {
      close();
    }
  });

  it("counts exact category totals and lists every app across the whole archive", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    const bankOne = "20000000-0000-4000-8000-000000000801";
    const bankTwo = "20000000-0000-4000-8000-000000000802";
    const chatId = "20000000-0000-4000-8000-000000000803";
    const newsId = "20000000-0000-4000-8000-000000000804";
    const hiddenId = "20000000-0000-4000-8000-000000000805";
    const bankOneEnvelope = archiveEnvelope(bankOne);
    const bankTwoEnvelope = archiveEnvelope(bankTwo);
    const chatEnvelope = {
      ...archiveEnvelope(chatId),
      source: { ...archiveEnvelope(chatId).source, applicationId: "com.example.chat" },
    };
    const hiddenEnvelope = archiveEnvelope(hiddenId);
    native.rows = [
      item(hiddenId, base + 5_000),
      item(newsId, base + 4_000, {
        profileId: OTHER_TENANT,
        applicationId: "com.example.news",
      }),
      item(chatId, base + 3_000, { applicationId: "com.example.chat" }),
      item(bankTwo, base + 2_000),
      item(bankOne, base + 1_000),
    ];
    const { close, database } = localStore();
    try {
      for (const envelope of [bankOneEnvelope, bankTwoEnvelope, chatEnvelope, hiddenEnvelope]) {
        await persistDerivedCapture(
          database,
          TENANT,
          envelope,
          derivationFor(envelope),
          new Date(base).toISOString(),
        );
      }
      await database.runAsync(
        `INSERT INTO categories (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'cat-bills', 'bills', 'Bills', 'bills', 0, 0, 0), (?, 'cat-empty', 'empty', 'Empty', 'empty', 0, 0, 1)`,
        [TENANT, TENANT],
      );
      await database.runAsync(
        "UPDATE categories SET archived_at = ? WHERE tenant_id = ? AND id = 'cat-empty'",
        [new Date(base).toISOString(), TENANT],
      );
      for (const [index, sourceId] of [bankOne, bankTwo, hiddenId].entries()) {
        await database.runAsync(
          `INSERT INTO classifications
             (tenant_id, id, source_item_id, category_id, method, origin, created_at)
           VALUES (?, ?, ?, 'cat-bills', 'deterministic', 'device', ?)`,
          [TENANT, `class-bills-${String(index)}`, sourceId, new Date(base).toISOString()],
        );
      }
      await removeArchiveInboxItem(TENANT, hiddenId);

      const totals = await listArchiveTotals();
      const bills = totals.categories.find((category) => category.id === "cat-bills");
      const empty = totals.categories.find((category) => category.id === "cat-empty");
      expect(bills?.count).toBe(2);
      expect(empty?.count).toBe(0);
      expect(bills?.archived).toBeUndefined();
      expect(empty?.archived).toBe(true);
      expect(totals.categories.map((category) => category.id)).toEqual(["cat-bills", "cat-empty"]);
      expect(totals.unfiledCount).toBe(2);
      expect(
        Object.fromEntries(
          totals.apps.map((app) => [`${app.sourceKind}:${app.applicationId ?? ""}`, app.count]),
        ),
      ).toEqual({
        "notification:com.example.syntheticbank": 2,
        "notification:com.example.chat": 1,
        "notification:com.example.news": 1,
      });
      expect(native.getArchiveEnvelopes).toHaveBeenCalledWith([
        { id: newsId, profileId: OTHER_TENANT },
      ]);
    } finally {
      close();
    }
  });

  it("returns categories in saved order and marks archived ones while keeping their counts", async () => {
    const base = Date.parse("2026-09-01T00:00:00Z");
    const capture = "20000000-0000-4000-8000-000000000811";
    const envelope = archiveEnvelope(capture);
    native.rows = [item(capture, base + 1_000)];
    const { close, database } = localStore();
    try {
      await persistDerivedCapture(
        database,
        TENANT,
        envelope,
        derivationFor(envelope),
        new Date(base).toISOString(),
      );
      await database.runAsync(
        `INSERT INTO categories
           (tenant_id, id, slug, name, normalized_name, is_system, quiet_by_default, sort_order)
         VALUES (?, 'cat-system', 'delivery', 'Deliveries', 'deliveries', 1, 0, 0),
                (?, 'cat-work', 'work', 'Work', 'work', 0, 0, 0),
                (?, 'cat-archived', 'old', 'Old', 'old', 0, 0, 1)`,
        [TENANT, TENANT, TENANT],
      );
      await database.runAsync(
        "UPDATE categories SET archived_at = ? WHERE tenant_id = ? AND id = 'cat-archived'",
        ["2027-01-01T00:00:00.000Z", TENANT],
      );
      await database.runAsync(
        `INSERT INTO classifications
           (tenant_id, id, source_item_id, category_id, method, origin, created_at)
         VALUES (?, 'class-archived', ?, 'cat-archived', 'deterministic', 'device', ?)`,
        [TENANT, capture, new Date(base).toISOString()],
      );

      const totals = await listArchiveTotals();
      expect(totals.categories.map((category) => category.id)).toEqual([
        "cat-work",
        "cat-archived",
        "cat-system",
      ]);
      expect(totals.categories.find((category) => category.id === "cat-archived")).toMatchObject({
        archived: true,
        count: 1,
      });
      expect(totals.categories.find((category) => category.id === "cat-work")).not.toHaveProperty(
        "archived",
      );
    } finally {
      close();
    }
  });
  it("logs the underlying failure when an archive read rejects", async () => {
    const { close } = localStore();
    const cause = Object.assign(new Error("database is locked (code 5 SQLITE_BUSY)"), {
      code: "ERR_SQLITE",
    });
    native.getArchiveInboxMetadataPage.mockRejectedValueOnce(cause);
    try {
      await expect(listArchiveInbox({ list: "needs-you", limit: 200 })).rejects.toMatchObject({
        code: "ARCHIVE_INBOX_READ_FAILED",
      });
      expect(logMobileError).toHaveBeenCalledWith(
        "database.archive_inbox_read_failed",
        expect.objectContaining({ code: "ARCHIVE_INBOX_READ_FAILED" }),
        expect.objectContaining({
          metadata: {
            cause: [
              {
                name: "Error",
                code: "ERR_SQLITE",
                message: "SQLITE_BUSY (code 5)",
              },
            ],
          },
        }),
      );
    } finally {
      close();
    }
  });

  it("keeps raw message text, paths and identifiers out of the cause log", async () => {
    const { close } = localStore();
    const secret =
      "cannot read /data/user/0/com.redsteadz.relay/files/SQLite/relay-local.db " +
      "for item 123e4567-e89b-12d3-a456-426614174000: private message text";
    const cause = Object.assign(new Error(secret), { code: "ERR_SQLITE" });
    native.getArchiveInboxMetadataPage.mockRejectedValueOnce(cause);
    try {
      await expect(listArchiveInbox({ list: "needs-you", limit: 200 })).rejects.toMatchObject({
        code: "ARCHIVE_INBOX_READ_FAILED",
      });
      const logged = JSON.stringify(
        (logMobileError as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1),
      );
      expect(logged).not.toContain("/data/user/0");
      expect(logged).not.toContain("relay-local.db");
      expect(logged).not.toContain("123e4567-e89b-12d3-a456-426614174000");
      expect(logged).not.toContain("private message text");
      expect(logMobileError).toHaveBeenCalledWith(
        "database.archive_inbox_read_failed",
        expect.objectContaining({ code: "ARCHIVE_INBOX_READ_FAILED" }),
        expect.objectContaining({
          metadata: {
            cause: [{ name: "Error", code: "ERR_SQLITE" }],
          },
        }),
      );
    } finally {
      close();
    }
  });

  it("logs only the numeric SQLite result code when the message has no token", async () => {
    const { close } = localStore();
    const cause = Object.assign(new Error("failed for secret-id-42 (code 2067)"), {
      code: "ERR_SQLITE",
    });
    native.getArchiveInboxMetadataPage.mockRejectedValueOnce(cause);
    try {
      await expect(listArchiveInbox({ list: "needs-you", limit: 200 })).rejects.toMatchObject({
        code: "ARCHIVE_INBOX_READ_FAILED",
      });
      expect(logMobileError).toHaveBeenCalledWith(
        "database.archive_inbox_read_failed",
        expect.objectContaining({ code: "ARCHIVE_INBOX_READ_FAILED" }),
        expect.objectContaining({
          metadata: {
            cause: [{ name: "Error", code: "ERR_SQLITE", message: "code 2067" }],
          },
        }),
      );
      expect(
        JSON.stringify(
          (logMobileError as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1),
        ),
      ).not.toContain("secret-id-42");
    } finally {
      close();
    }
  });
});
