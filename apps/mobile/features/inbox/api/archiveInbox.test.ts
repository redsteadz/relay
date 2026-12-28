import type {
  ArchiveCursor,
  ArchiveReadItem,
  DerivedArchivePlaceholder,
} from "@/modules/relay-device-ingress";
import { describe, expect, it, vi, beforeEach } from "vitest";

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

const { ARCHIVE_INBOX_SCAN_LIMIT, listArchiveInbox } = await import("./archiveInbox");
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
  native.getArchivePage.mockImplementation(
    (
      cursor: ArchiveCursor | null,
      limit: number,
      dateBounds?: { fromCapturedAt?: number; toCapturedAt?: number },
      quietOnly?: boolean,
    ) => {
      const sorted = [...native.rows]
        .filter((row) => quietOnly !== true || row.quiet)
        .filter(
          (row) =>
            dateBounds?.fromCapturedAt === undefined || row.capturedAt >= dateBounds.fromCapturedAt,
        )
        .filter(
          (row) =>
            dateBounds?.toCapturedAt === undefined || row.capturedAt < dateBounds.toCapturedAt,
        )
        .sort(compareDesc);
      const eligible = cursor === null ? sorted : sorted.filter((row) => beforeCursor(row, cursor));
      return Promise.resolve({ items: eligible.slice(0, limit), hasMore: eligible.length > limit });
    },
  );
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
        `INSERT INTO categories (tenant_id, id, slug, name, is_system, quiet_by_default)
         VALUES (?, 'cat-due', 'due', 'Bills', 0, 0)`,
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
    native.rows = [item(oldId, base, { applicationId: "com.example.match" })];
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
        `INSERT INTO categories (tenant_id, id, slug, name, is_system, quiet_by_default)
         VALUES (?, 'cat-match', 'match', 'Matched', 0, 0)`,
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
          applicationId: "com.example.match",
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
      expect(native.getArchivePage).toHaveBeenCalledTimes(1);
      expect(native.getArchivePage.mock.calls[0]?.[1]).toBe(ARCHIVE_INBOX_SCAN_LIMIT);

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
      expect(native.getArchivePage).toHaveBeenCalledTimes(2);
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

  it("reads nothing in a demo build without opening the local store", async () => {
    demo.enabled.mockReturnValue(true);
    store.supported.mockReturnValue(true);
    store.open.mockClear();
    try {
      const page = await listArchiveInbox({ limit: 10 });
      expect(page.items).toEqual([]);
      expect(store.open).not.toHaveBeenCalled();
      expect(native.getArchivePage).not.toHaveBeenCalled();
    } finally {
      demo.enabled.mockReturnValue(false);
    }
  });
});
