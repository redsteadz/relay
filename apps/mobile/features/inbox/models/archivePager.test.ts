import { describe, expect, it, vi } from "vitest";

import type { ArchiveInboxItem, ArchiveInboxPage } from "../api/archiveInbox";
import { walkArchivePages } from "./archivePager";

const STORAGE = {
  freeBytes: 1_000_000_000,
  lowSpace: false,
  relayBytes: 0,
  writeReserveBytes: 64 * 1024 * 1024,
};

function row(id: string): ArchiveInboxItem {
  return {
    id,
    profileId: "p",
    sourceKind: "notification",
    capturedAt: 1,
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
  };
}

function page(over: Partial<ArchiveInboxPage>): ArchiveInboxPage {
  return { items: [], hasMore: false, nextCursor: null, storage: STORAGE, ...over };
}

const cursor1 = { beforeCapturedAt: 10, beforeProfileId: "p", beforeId: "a" };
const cursor2 = { beforeCapturedAt: 9, beforeProfileId: "p", beforeId: "b" };

describe("archive pager", () => {
  it("keeps walking when a filtered read returns an empty page with hasMore true", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page({ items: [], hasMore: true, nextCursor: cursor1 }))
      .mockResolvedValueOnce(page({ items: [row("r1")], hasMore: false, nextCursor: null }));
    const result = await walkArchivePages(fetchPage, null, (cursor) => ({ cursor }));
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage.mock.calls[1]?.[0]).toEqual({ cursor: cursor1 });
    expect(result.items.map((entry) => entry.id)).toEqual(["r1"]);
    expect(result.hasMore).toBe(false);
  });

  it("returns an end-of-history empty result when nothing matches", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page({ items: [], hasMore: true, nextCursor: cursor1 }))
      .mockResolvedValueOnce(page({ items: [], hasMore: false, nextCursor: null }));
    const result = await walkArchivePages(fetchPage, null, (cursor) => ({ cursor }));
    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
  });

  it("stops on a cursor that does not advance instead of looping forever", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page({ items: [], hasMore: true, nextCursor: cursor1 }));
    const result = await walkArchivePages(fetchPage, cursor1, (cursor) => ({ cursor }));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
  });

  it("does not return a cursor when a fetch fails, so retry asks again", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page({ items: [], hasMore: true, nextCursor: cursor1 }))
      .mockRejectedValueOnce(new Error("read failed"));
    await expect(walkArchivePages(fetchPage, null, (cursor) => ({ cursor }))).rejects.toThrow(
      "read failed",
    );
    expect(fetchPage.mock.calls[0]?.[0]).toEqual({ cursor: null });
    expect(fetchPage.mock.calls[1]?.[0]).toEqual({ cursor: cursor1 });
  });

  it("stops after the in-flight page when a newer search cancels the walk", async () => {
    let cancelled = false;
    const fetchPage = vi.fn().mockImplementation(() => {
      cancelled = true;
      return Promise.resolve(page({ items: [], hasMore: true, nextCursor: cursor1 }));
    });
    const result = await walkArchivePages(fetchPage, null, (cursor) => ({ cursor }), {
      isCancelled: () => cancelled,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(result.cancelled).toBe(true);
  });

  it("does not fetch a page when the walk is already cancelled", async () => {
    const fetchPage = vi.fn();
    const result = await walkArchivePages(fetchPage, null, (cursor) => ({ cursor }), {
      isCancelled: () => true,
    });
    expect(fetchPage).not.toHaveBeenCalled();
    expect(result.cancelled).toBe(true);
    expect(result.items).toEqual([]);
  });

  it("stops once rows are found even when more pages remain", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page({ items: [row("r1")], hasMore: true, nextCursor: cursor2 }));
    const result = await walkArchivePages(fetchPage, null, (cursor) => ({ cursor }));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(result.items.map((entry) => entry.id)).toEqual(["r1"]);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toEqual(cursor2);
  });
});
