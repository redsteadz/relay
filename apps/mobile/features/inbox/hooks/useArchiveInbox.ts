import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import type { ArchiveChange, ArchiveChangeInput } from "@/lib/archive-change-signal";
import { subscribeArchiveChanges } from "@/lib/archive-change-signal";
import type { ArchiveCursor, DeviceStorageStatus } from "@/modules/relay-device-ingress";

import { listArchiveInbox, type ArchiveInboxItem } from "../api/archiveInbox";
import {
  archiveQueryFor,
  mergeArchiveRows,
  mergeNewerArchiveRows,
  type BentoFilterState,
  type BentoInboxList,
} from "../models/archiveInboxPresentation";
import { walkArchivePages } from "../models/archivePager";

/** How long a load may take before the screen says it is still searching. */
export const ARCHIVE_STILL_SEARCHING_MS = 1_200;
/** Upper bound on extra pages fetched to keep the current scroll depth during a full refresh. */
const MAX_REFRESH_PAGES = 100;
/** Upper bound on pages read for newer-than-boundary rows in one refresh. */
const MAX_INCREMENTAL_PAGES = 10;

export type ArchiveInboxQueryInput = {
  list: BentoInboxList;
  filter: BentoFilterState;
  query: string;
};

export type ArchiveInboxState = {
  items: readonly ArchiveInboxItem[];
  loading: boolean;
  error: boolean;
  loadingMore: boolean;
  loadMoreError: boolean;
  hasMore: boolean;
  stillSearching: boolean;
  storage: DeviceStorageStatus | undefined;
  reload: () => void;
  loadMore: () => void;
};

type PendingRefresh = {
  depth: number;
  change: ArchiveChange;
};

function sameCursor(left: ArchiveCursor | null, right: ArchiveCursor | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.beforeCapturedAt === right.beforeCapturedAt &&
    left.beforeProfileId === right.beforeProfileId &&
    left.beforeId === right.beforeId
  );
}

function normalizeChange(change?: ArchiveChangeInput): ArchiveChange {
  if (change === undefined) return { scope: "newer", recheckLoaded: true };
  if (typeof change === "string") return { scope: change };
  return change;
}

function mergeChanges(existing: ArchiveChange, incoming: ArchiveChange): ArchiveChange {
  if (existing.scope === "all" || incoming.scope === "all") {
    return { scope: "all" };
  }
  const fromValues = [existing.fromCapturedAt, incoming.fromCapturedAt].filter(
    (value): value is number => value !== undefined,
  );
  return {
    scope: "newer",
    ...(fromValues.length === 0 ? {} : { fromCapturedAt: Math.min(...fromValues) }),
    ...(existing.recheckLoaded === true || incoming.recheckLoaded === true
      ? { recheckLoaded: true }
      : {}),
  };
}

/**
 * Pages the permanent archive for one Bento list and filter.
 *
 * A filtered read can return an empty page with `hasMore: true` (the scan cap was reached before
 * anything matched), so both the first load and older-page loads keep walking until they have rows
 * or the archive ends. "No messages match" is only allowed once `hasMore` is false.
 *
 * A new search or filter cancels the previous walk between pages instead of letting it run to the
 * end of the archive. Foreground, sync and remove signals never cancel a search or an older-page
 * load that is already running: they coalesce into one refresh that runs when the current walk
 * finishes. A notification refresh reads only rows newer than the last refresh boundary and merges
 * them into the top of the list; a sorting refresh also re-reads from the oldest sorted (or oldest
 * loaded) capture and replaces existing rows. A full refresh replaces the loaded window at the same
 * depth.
 */
export function useArchiveInbox({
  list,
  filter,
  query,
}: ArchiveInboxQueryInput): ArchiveInboxState {
  const [items, setItemsState] = useState<readonly ArchiveInboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [stillSearching, setStillSearching] = useState(false);
  const [storage, setStorage] = useState<DeviceStorageStatus | undefined>();
  const [restartToken, setRestartToken] = useState(0);

  const itemsRef = useRef<readonly ArchiveInboxItem[]>([]);
  const setItems = useCallback((next: readonly ArchiveInboxItem[]) => {
    itemsRef.current = next;
    setItemsState(next);
  }, []);

  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const loadedKeyRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const cursorRef = useRef<ArchiveCursor | null>(null);
  const hasMoreRef = useRef(false);
  const busyCounterRef = useRef(0);
  const busyTokenRef = useRef<number | null>(null);
  const pendingRefreshRef = useRef<PendingRefresh | null>(null);
  const pendingLoadMoreRef = useRef(false);
  /** Captures newer than this epoch millisecond have not yet been read into the loaded list. */
  const boundaryRef = useRef(0);

  const filterKey = [
    list,
    filter.applicationId ?? "",
    filter.sourceKind ?? "",
    filter.categoryId ?? "",
    filter.reason ?? "",
    filter.date ?? "any",
    query.trim(),
  ].join("\u001f");
  const paramsRef = useRef({ filter, filterKey, list, query });
  paramsRef.current = { filter, filterKey, list, query };
  const startRefreshRef = useRef<(targetDepth: number, change: ArchiveChange) => void>(
    () => undefined,
  );
  const startLoadMoreRef = useRef<() => boolean>(() => false);

  const releaseBusy = useCallback((token: number) => {
    if (busyTokenRef.current !== token) return;
    busyTokenRef.current = null;
    if (!mountedRef.current) return;
    const pendingLoad = pendingLoadMoreRef.current;
    pendingLoadMoreRef.current = false;
    if (pendingLoad && startLoadMoreRef.current()) return;
    const pending = pendingRefreshRef.current;
    if (pending === null) return;
    pendingRefreshRef.current = null;
    startRefreshRef.current(pending.depth, pending.change);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      pendingRefreshRef.current = null;
      pendingLoadMoreRef.current = false;
      busyTokenRef.current = null;
    };
  }, []);

  const startInPlaceRefresh = useCallback(
    (targetDepth: number, change: ArchiveChange) => {
      if (!mountedRef.current) return;
      if (busyTokenRef.current !== null) {
        const existing = pendingRefreshRef.current;
        if (existing === null) {
          pendingRefreshRef.current = { depth: itemsRef.current.length, change };
        } else {
          existing.change = mergeChanges(existing.change, change);
        }
        return;
      }
      const params = paramsRef.current;
      if (loadedKeyRef.current !== params.filterKey) {
        setRestartToken((token) => token + 1);
        return;
      }
      const generation = generationRef.current;
      const token = busyCounterRef.current + 1;
      busyCounterRef.current = token;
      busyTokenRef.current = token;
      const startedAt = Date.now();
      const cancelled = () => generation !== generationRef.current || !mountedRef.current;

      const runFull = async () => {
        const walkFrom = (startCursor: ArchiveCursor | null) =>
          walkArchivePages(
            listArchiveInbox,
            startCursor,
            (cursor) =>
              archiveQueryFor(params.list, params.filter, params.query, cursor, new Date()),
            { isCancelled: cancelled },
          );
        let walk = await walkFrom(null);
        if (cancelled()) return;
        let collected = walk.items;
        let extraPages = 0;
        while (
          walk.hasMore &&
          walk.nextCursor !== null &&
          collected.length < targetDepth &&
          extraPages < MAX_REFRESH_PAGES
        ) {
          extraPages += 1;
          const nextWalk = await walkFrom(walk.nextCursor);
          if (cancelled()) return;
          collected = mergeArchiveRows(collected, nextWalk.items);
          walk = nextWalk;
        }
        if (cancelled()) return;
        setItems(collected);
        setHasMore(walk.hasMore);
        cursorRef.current = walk.nextCursor;
        hasMoreRef.current = walk.hasMore;
        if (walk.storage !== undefined) setStorage(walk.storage);
        boundaryRef.current = startedAt;
        loadedKeyRef.current = params.filterKey;
        setError(false);
        setLoading(false);
      };

      const runNewer = async () => {
        const recheckLoaded = change.recheckLoaded === true;
        const oldestLoaded =
          itemsRef.current.length === 0
            ? undefined
            : itemsRef.current.reduce(
                (oldest, row) => Math.min(oldest, row.capturedAt),
                Number.POSITIVE_INFINITY,
              );
        if (recheckLoaded && oldestLoaded === undefined) {
          // Nothing is loaded to re-read, so rows that now match the list may sit anywhere older.
          await runFull();
          return;
        }
        const baseQuery = archiveQueryFor(
          params.list,
          params.filter,
          params.query,
          null,
          new Date(),
        );
        const baseFilter = baseQuery.filter ?? {};
        const signalFrom = change.fromCapturedAt ?? (recheckLoaded ? oldestLoaded : undefined);
        const boundary = boundaryRef.current;
        const fromCapturedAt = Math.max(
          baseFilter.fromCapturedAt ?? 0,
          signalFrom === undefined ? boundary : Math.min(boundary, signalFrom),
        );
        const incrementalFilter = { ...baseFilter, fromCapturedAt };
        let collected: ArchiveInboxItem[] = [];
        let pageCursor: ArchiveCursor | null = null;
        let pageStorage: DeviceStorageStatus | undefined;
        let hitCap = false;
        for (let pageCount = 0; pageCount < MAX_INCREMENTAL_PAGES; pageCount += 1) {
          if (cancelled()) return;
          const page = await listArchiveInbox({
            ...(baseQuery.list === undefined ? {} : { list: baseQuery.list }),
            cursor: pageCursor,
            filter: incrementalFilter,
          });
          if (cancelled()) return;
          pageStorage = page.storage;
          const accepted = page.items.filter((item) => item.capturedAt >= fromCapturedAt);
          collected = mergeArchiveRows(collected, accepted);
          if (!page.hasMore || page.nextCursor === null) break;
          if (sameCursor(pageCursor, page.nextCursor)) break;
          pageCursor = page.nextCursor;
          if (pageCount === MAX_INCREMENTAL_PAGES - 1) hitCap = true;
        }
        if (cancelled()) return;
        if (hitCap) {
          // Unread rows remain beyond the incremental cap; replace the window instead of skipping
          // them until the next full refresh.
          await runFull();
          return;
        }
        if (collected.length > 0) {
          setItems(mergeNewerArchiveRows(itemsRef.current, collected));
        }
        if (pageStorage !== undefined) setStorage(pageStorage);
        boundaryRef.current = startedAt;
        loadedKeyRef.current = params.filterKey;
        setError(false);
        setLoading(false);
      };

      const run = async () => {
        try {
          if (change.scope === "newer") await runNewer();
          else await runFull();
        } catch (caught: unknown) {
          void caught;
          if (cancelled()) return;
          // Keep the rows already on screen; the next signal or foreground retries.
          setLoading(false);
        } finally {
          releaseBusy(token);
        }
      };
      void run();
    },
    [releaseBusy, setItems],
  );
  startRefreshRef.current = startInPlaceRefresh;

  const requestRefresh = useCallback(
    (input?: ArchiveChangeInput) => {
      if (!mountedRef.current) return;
      const change = normalizeChange(input);
      if (busyTokenRef.current !== null) {
        const existing = pendingRefreshRef.current;
        if (existing === null) {
          pendingRefreshRef.current = { depth: itemsRef.current.length, change };
        } else {
          existing.change = mergeChanges(existing.change, change);
        }
        return;
      }
      startInPlaceRefresh(itemsRef.current.length, change);
    },
    [startInPlaceRefresh],
  );

  useEffect(() => {
    // A new query starts clean and cancels any previous walk; the effect owns the fresh load.
    loadedKeyRef.current = null;
    pendingRefreshRef.current = null;
    pendingLoadMoreRef.current = false;
    boundaryRef.current = Date.now();
    generationRef.current += 1;
    const generation = generationRef.current;
    const token = busyCounterRef.current + 1;
    busyCounterRef.current = token;
    busyTokenRef.current = token;
    let active = true;
    const cancelled = () => !active || generation !== generationRef.current;

    loadingMoreRef.current = false;
    cursorRef.current = null;
    hasMoreRef.current = false;
    setItems([]);
    setHasMore(false);
    setLoading(true);
    setError(false);
    setLoadingMore(false);
    setLoadMoreError(false);
    setStillSearching(false);
    const slowTimer = setTimeout(() => {
      if (!cancelled()) setStillSearching(true);
    }, ARCHIVE_STILL_SEARCHING_MS);

    const walkFrom = (startCursor: ArchiveCursor | null) =>
      walkArchivePages(
        listArchiveInbox,
        startCursor,
        (cursor) => archiveQueryFor(list, filter, query, cursor, new Date()),
        { isCancelled: cancelled },
      );

    const run = async () => {
      try {
        const walk = await walkFrom(null);
        if (cancelled()) return;
        setItems(walk.items);
        setHasMore(walk.hasMore);
        cursorRef.current = walk.nextCursor;
        hasMoreRef.current = walk.hasMore;
        if (walk.storage !== undefined) setStorage(walk.storage);
        loadedKeyRef.current = filterKey;
        setError(false);
        setLoading(false);
      } catch (caught: unknown) {
        void caught;
        if (cancelled()) return;
        setError(true);
        setLoading(false);
        setItems([]);
        setHasMore(false);
        cursorRef.current = null;
        hasMoreRef.current = false;
      } finally {
        clearTimeout(slowTimer);
        if (!cancelled()) setStillSearching(false);
        releaseBusy(token);
      }
    };
    void run();
    return () => {
      active = false;
      clearTimeout(slowTimer);
    };
    // filterKey captures every field the query depends on; fresh filter/query objects would re-run
    // on every render.
  }, [filterKey, restartToken, releaseBusy, setItems]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") requestRefresh("all");
    });
    const unsubscribe = subscribeArchiveChanges(requestRefresh);
    return () => {
      subscription.remove();
      unsubscribe();
    };
  }, [requestRefresh]);

  const reload = useCallback(() => {
    requestRefresh("all");
  }, [requestRefresh]);

  const runLoadMore = useCallback((): boolean => {
    if (loading || loadingMoreRef.current || !hasMoreRef.current) return false;
    const startCursor = cursorRef.current;
    if (startCursor === null) return false;
    if (busyTokenRef.current !== null) {
      // Reaching the end while a refresh runs should continue once the refresh settles.
      pendingLoadMoreRef.current = true;
      return false;
    }
    const generation = generationRef.current;
    const token = busyCounterRef.current + 1;
    busyCounterRef.current = token;
    busyTokenRef.current = token;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(false);
    const slowTimer = setTimeout(() => {
      if (generation === generationRef.current && mountedRef.current) setStillSearching(true);
    }, ARCHIVE_STILL_SEARCHING_MS);

    const run = async () => {
      try {
        const walk = await walkArchivePages(
          listArchiveInbox,
          startCursor,
          (cursor) => archiveQueryFor(list, filter, query, cursor, new Date()),
          { isCancelled: () => generation !== generationRef.current || !mountedRef.current },
        );
        if (walk.cancelled || generation !== generationRef.current) return;
        cursorRef.current = walk.nextCursor;
        hasMoreRef.current = walk.hasMore;
        setHasMore(walk.hasMore);
        if (walk.storage !== undefined) setStorage(walk.storage);
        if (walk.items.length > 0) {
          setItems(mergeArchiveRows(itemsRef.current, walk.items));
        }
        loadingMoreRef.current = false;
        setLoadingMore(false);
      } catch (caught: unknown) {
        void caught;
        if (generation !== generationRef.current) return;
        // The cursor is only advanced on success, so retrying asks for the same page again.
        setLoadMoreError(true);
        loadingMoreRef.current = false;
        setLoadingMore(false);
      } finally {
        clearTimeout(slowTimer);
        if (generation === generationRef.current && mountedRef.current) {
          setStillSearching(false);
        }
        releaseBusy(token);
      }
    };
    void run();
    return true;
  }, [filter, list, loading, query, releaseBusy, setItems]);
  startLoadMoreRef.current = runLoadMore;

  const loadMore = useCallback(() => {
    void runLoadMore();
  }, [runLoadMore]);

  return {
    items,
    loading,
    error,
    loadingMore,
    loadMoreError,
    hasMore,
    stillSearching,
    storage,
    reload,
    loadMore,
  };
}
