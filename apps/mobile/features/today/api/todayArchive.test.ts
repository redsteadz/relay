import { beforeEach, describe, expect, it, vi } from "vitest";

import { listArchiveInbox, type ArchiveInboxItem } from "@/features/inbox/api/archiveInbox";
import type { ArchiveCursor } from "@/modules/relay-device-ingress";

import { readAllArchivePages, readTodayArchive, TODAY_ARCHIVE_PAGE_SIZE } from "./todayArchive";

vi.mock("@/features/inbox/api/archiveInbox", () => ({
  listArchiveInbox: vi.fn(),
}));

const mockedListArchiveInbox = vi.mocked(listArchiveInbox);

const STORAGE = {
  freeBytes: 1_000_000_000,
  lowSpace: false,
  relayBytes: 0,
  writeReserveBytes: 64 * 1024 * 1024,
};

function row(id: string, overrides: Partial<ArchiveInboxItem> = {}): ArchiveInboxItem {
  return {
    id,
    profileId: "p",
    sourceKind: "notification",
    capturedAt: new Date(2026, 11, 29, 10, 0).getTime(),
    status: "complete",
    appLabel: "App",
    title: "Title",
    preview: "Preview",
    needsYou: false,
    reason: null,
    quiet: false,
    hidden: false,
    category: null,
    scheduledAt: null,
    reviewReasons: [],
    eventId: null,
    threadKey: null,
    searchText: "title preview",
    derived: null,
    ...overrides,
  };
}

function page(
  items: ArchiveInboxItem[],
  overrides: {
    hasMore?: boolean;
    nextCursor?: ArchiveCursor | null;
  } = {},
) {
  return {
    items,
    hasMore: overrides.hasMore ?? false,
    nextCursor: overrides.nextCursor ?? null,
    storage: STORAGE,
  };
}

const cursor1 = { beforeCapturedAt: 10, beforeProfileId: "p", beforeId: "a" };
const cursor2 = { beforeCapturedAt: 9, beforeProfileId: "p", beforeId: "b" };

beforeEach(() => {
  mockedListArchiveInbox.mockReset();
});

describe("readAllArchivePages", () => {
  it("keeps reading after a page with rows while more remain", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([row("r1")], { hasMore: true, nextCursor: cursor1 }))
      .mockResolvedValueOnce(page([row("r2")], { hasMore: true, nextCursor: cursor2 }))
      .mockResolvedValueOnce(page([row("r3")]));
    const items = await readAllArchivePages((cursor) => ({ cursor }), fetchPage);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(items.map((entry) => entry.id)).toEqual(["r1", "r2", "r3"]);
  });

  it("walks through an empty page when hasMore is still true", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([], { hasMore: true, nextCursor: cursor1 }))
      .mockResolvedValueOnce(page([row("r2")]));
    const items = await readAllArchivePages((cursor) => ({ cursor }), fetchPage);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage.mock.calls[1]?.[0]).toEqual({ cursor: cursor1 });
    expect(items.map((entry) => entry.id)).toEqual(["r2"]);
  });

  it("does not count the same archive row twice", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([row("r1")], { hasMore: true, nextCursor: cursor1 }))
      .mockResolvedValueOnce(page([row("r1"), row("r2")]));
    const items = await readAllArchivePages((cursor) => ({ cursor }), fetchPage);
    expect(items.map((entry) => entry.id)).toEqual(["r1", "r2"]);
  });

  it("stops on a cursor that does not advance", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([row("r1")], { hasMore: true, nextCursor: cursor1 }))
      .mockResolvedValueOnce(page([row("r2")], { hasMore: true, nextCursor: cursor1 }));
    const items = await readAllArchivePages((cursor) => ({ cursor }), fetchPage);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(items.map((entry) => entry.id)).toEqual(["r1", "r2"]);
  });

  it("propagates a failed page so Today retries instead of showing a partial count", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([row("r1")], { hasMore: true, nextCursor: cursor1 }))
      .mockRejectedValueOnce(new Error("read failed"));
    await expect(readAllArchivePages((cursor) => ({ cursor }), fetchPage)).rejects.toThrow(
      "read failed",
    );
  });

  it("stops before the next page once cancelled", async () => {
    let cancelled = false;
    const fetchPage = vi.fn().mockImplementation(() => {
      cancelled = true;
      return Promise.resolve(page([row("r1")], { hasMore: true, nextCursor: cursor1 }));
    });
    const items = await readAllArchivePages((cursor) => ({ cursor }), fetchPage, {
      isCancelled: () => cancelled,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(items).toEqual([]);
  });
});

describe("readTodayArchive", () => {
  it("reads every page of today and every page of Needs you in parallel", async () => {
    mockedListArchiveInbox.mockImplementation((query = {}) => {
      if (query.list === "needs-you") {
        if (query.cursor === null) {
          return Promise.resolve(page([row("waiting-1")], { hasMore: true, nextCursor: cursor2 }));
        }
        return Promise.resolve(page([row("waiting-2")]));
      }
      if (query.cursor === null) {
        return Promise.resolve(page([row("today-1")], { hasMore: true, nextCursor: cursor1 }));
      }
      return Promise.resolve(page([row("today-2")]));
    });

    const now = new Date(2026, 11, 29, 9, 0, 0);
    const data = await readTodayArchive(now);

    expect(data.today.map((entry) => entry.id)).toEqual(["today-1", "today-2"]);
    expect(data.needsYou.map((entry) => entry.id)).toEqual(["waiting-1", "waiting-2"]);
    expect(mockedListArchiveInbox).toHaveBeenCalledWith(
      expect.objectContaining({
        cursor: null,
        limit: TODAY_ARCHIVE_PAGE_SIZE,
        list: "all",
        filter: {
          fromCapturedAt: new Date(2026, 11, 29).getTime(),
          toCapturedAt: new Date(2026, 11, 30).getTime(),
        },
      }),
    );
    expect(mockedListArchiveInbox).toHaveBeenCalledWith(
      expect.objectContaining({
        cursor: null,
        limit: TODAY_ARCHIVE_PAGE_SIZE,
        list: "needs-you",
      }),
    );
  });
});
