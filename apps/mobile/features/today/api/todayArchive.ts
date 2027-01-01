import {
  listArchiveInbox,
  listArchiveInboxMessageMetadata,
  listArchiveTotals,
  type ArchiveAppTotal,
  type ArchiveInboxItem,
  type ArchiveInboxMessageMetadata,
  type ArchiveInboxQuery,
} from "@/features/inbox/api/archiveInbox";
import type { ArchiveCursor } from "@/modules/relay-device-ingress";

import { todayBounds } from "../models/todayPresentation";

/** Largest page the archive read accepts; fewer round trips for a day or a Needs you count. */
export const TODAY_ARCHIVE_PAGE_SIZE = 200;
/** Safety stop for a corrupt cursor that never reaches the end. */
const MAX_TODAY_PAGES = 1_000;

function sameCursor(left: ArchiveCursor | null, right: ArchiveCursor): boolean {
  if (left === null) return false;
  return (
    left.beforeCapturedAt === right.beforeCapturedAt &&
    left.beforeProfileId === right.beforeProfileId &&
    left.beforeId === right.beforeId
  );
}

type ArchivePageReader = (query: ArchiveInboxQuery) => Promise<{
  items: ArchiveInboxItem[];
  nextCursor: ArchiveCursor | null;
  hasMore: boolean;
}>;

/**
 * Reads every page of one archive query.
 *
 * Unlike the inbox pager this does not stop at the first non-empty page: Today counts every
 * message still waiting on a person, so an empty page with `hasMore` set must also keep walking. A
 * stalled cursor ends the walk rather than spinning forever. A failed page throws so the screen
 * can retry the whole count instead of showing a partial number as if it were exact.
 */
export async function readAllArchivePages(
  queryFor: (cursor: ArchiveCursor | null) => ArchiveInboxQuery,
  fetchPage: ArchivePageReader = listArchiveInbox,
  options: { isCancelled?: () => boolean } = {},
): Promise<ArchiveInboxItem[]> {
  let cursor: ArchiveCursor | null = null;
  const collected: ArchiveInboxItem[] = [];
  const seen = new Set<string>();
  for (let pageCount = 0; pageCount < MAX_TODAY_PAGES; pageCount += 1) {
    if (options.isCancelled?.() === true) return collected;
    const page = await fetchPage(queryFor(cursor));
    if (options.isCancelled?.() === true) return collected;
    for (const item of page.items) {
      const key = `${item.profileId}\u001f${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push(item);
    }
    if (!page.hasMore || page.nextCursor === null) return collected;
    if (sameCursor(cursor, page.nextCursor)) return collected;
    cursor = page.nextCursor;
  }
  return collected;
}

export type TodayArchiveData = {
  /** Today's messages, one row per message, from archive metadata without decrypting. */
  today: ArchiveInboxMessageMetadata[];
  /** Grouped Needs you rows, used for the newest card and the per-copy waiting count. */
  needsYou: ArchiveInboxItem[];
  /** Today's visible messages counted per app or source, one message at a time. */
  sources: ArchiveAppTotal[];
};

/** Everything Today needs: today's messages, every waiting message and today's source counts. */
export async function readTodayArchive(
  now: Date = new Date(),
  options: { isCancelled?: () => boolean } = {},
): Promise<TodayArchiveData> {
  const bounds = todayBounds(now);
  const [today, needsYou, totals] = await Promise.all([
    listArchiveInboxMessageMetadata({
      ...bounds,
      ...(options.isCancelled === undefined ? {} : { isCancelled: options.isCancelled }),
    }),
    readAllArchivePages(
      (cursor) => ({
        cursor,
        limit: TODAY_ARCHIVE_PAGE_SIZE,
        list: "needs-you",
      }),
      listArchiveInbox,
      options,
    ),
    listArchiveTotals(bounds),
  ]);
  return { today, needsYou, sources: totals.apps };
}
