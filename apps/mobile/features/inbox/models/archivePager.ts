import type { ArchiveCursor, DeviceStorageStatus } from "@/modules/relay-device-ingress";

import type { ArchiveInboxItem, ArchiveInboxPage, ArchiveInboxQuery } from "../api/archiveInbox";
import { mergeArchiveRows } from "./archiveInboxPresentation";

const MAX_PAGES_PER_CALL = 500;

function sameCursor(left: ArchiveCursor | null, right: ArchiveCursor | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.beforeCapturedAt === right.beforeCapturedAt &&
    left.beforeProfileId === right.beforeProfileId &&
    left.beforeId === right.beforeId
  );
}

export type ArchivePageFetch = (query: ArchiveInboxQuery) => Promise<ArchiveInboxPage>;

export type ArchivePageWalk = {
  items: ArchiveInboxItem[];
  nextCursor: ArchiveCursor | null;
  hasMore: boolean;
  storage: DeviceStorageStatus | undefined;
  /** True when a newer search or filter superseded this walk before it finished. */
  cancelled: boolean;
};

export type ArchivePageWalkOptions = {
  /** Checked before starting each page, so a superseded search stops after its current page. */
  isCancelled?: () => boolean;
};

/**
 * Walks archive pages until at least one row is collected, the archive ends, the cursor stalls, or
 * a newer query cancels the walk.
 *
 * A bounded filter read can return an empty page with `hasMore: true`; stopping there would show
 * "No messages match" before the rest of the archive was checked. The caller's cursor is never
 * advanced when a fetch fails, so retrying asks for the same page again.
 */
export async function walkArchivePages(
  fetchPage: ArchivePageFetch,
  startCursor: ArchiveCursor | null,
  queryFor: (cursor: ArchiveCursor | null) => ArchiveInboxQuery,
  options: ArchivePageWalkOptions = {},
): Promise<ArchivePageWalk> {
  let cursor = startCursor;
  let collected: ArchiveInboxItem[] = [];
  let more = false;
  let next: ArchiveCursor | null = null;
  let storage: DeviceStorageStatus | undefined;
  let cancelled = false;
  for (let pageCount = 0; pageCount < MAX_PAGES_PER_CALL; pageCount += 1) {
    if (options.isCancelled?.() === true) {
      cancelled = true;
      break;
    }
    const page = await fetchPage(queryFor(cursor));
    storage = page.storage;
    if (options.isCancelled?.() === true) {
      cancelled = true;
      break;
    }
    collected = mergeArchiveRows(collected, page.items);
    more = page.hasMore;
    next = page.nextCursor;
    if (collected.length > 0 || !more || next === null) break;
    if (sameCursor(cursor, next)) {
      more = false;
      next = null;
      break;
    }
    cursor = next;
  }
  return { items: collected, nextCursor: next, hasMore: more, storage, cancelled };
}
