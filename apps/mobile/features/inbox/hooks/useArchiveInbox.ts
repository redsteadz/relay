import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { subscribeArchiveChanges } from "@/lib/archive-change-signal";
import type { ArchiveCursor, DeviceStorageStatus } from "@/modules/relay-device-ingress";

import { listArchiveInbox, type ArchiveInboxItem } from "../api/archiveInbox";
import {
  archiveQueryFor,
  mergeArchiveRows,
  type BentoFilterState,
  type BentoInboxList,
} from "../models/archiveInboxPresentation";
import { walkArchivePages } from "../models/archivePager";

/** How long a load may take before the screen says it is still searching. */
export const ARCHIVE_STILL_SEARCHING_MS = 1_200;
/** Upper bound on extra pages fetched to keep the current scroll depth during a refresh. */
const MAX_REFRESH_PAGES = 100;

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

type PendingRefresh = { depth: number };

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
 * finishes, keeping the rows and scroll depth already on screen until the fresh answer replaces it.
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
  const startRefreshRef = useRef<(targetDepth: number) => void>(() => undefined);

  const releaseBusy = useCallback((token: number) => {
    if (busyTokenRef.current !== token) return;
    busyTokenRef.current = null;
    const pending = pendingRefreshRef.current;
    if (pending === null || !mountedRef.current) return;
    pendingRefreshRef.current = null;
    startRefreshRef.current(pending.depth);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      pendingRefreshRef.current = null;
      busyTokenRef.current = null;
    };
  }, []);

  const startInPlaceRefresh = useCallback(
    (targetDepth: number) => {
      if (!mountedRef.current) return;
      if (busyTokenRef.current !== null) {
        if (pendingRefreshRef.current === null) {
          pendingRefreshRef.current = { depth: itemsRef.current.length };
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
      const cancelled = () => generation !== generationRef.current || !mountedRef.current;
      const walkFrom = (startCursor: ArchiveCursor | null) =>
        walkArchivePages(
          listArchiveInbox,
          startCursor,
          (cursor) => archiveQueryFor(params.list, params.filter, params.query, cursor, new Date()),
          { isCancelled: cancelled },
        );

      const run = async () => {
        try {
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
          loadedKeyRef.current = params.filterKey;
          setError(false);
          setLoading(false);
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

  const requestRefresh = useCallback(() => {
    if (!mountedRef.current) return;
    if (busyTokenRef.current !== null) {
      if (pendingRefreshRef.current === null) {
        pendingRefreshRef.current = { depth: itemsRef.current.length };
      }
      return;
    }
    startInPlaceRefresh(itemsRef.current.length);
  }, [startInPlaceRefresh]);

  useEffect(() => {
    // A new query starts clean and cancels any previous walk; the effect owns the fresh load.
    loadedKeyRef.current = null;
    pendingRefreshRef.current = null;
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
      if (state === "active") requestRefresh();
    });
    const unsubscribe = subscribeArchiveChanges(requestRefresh);
    return () => {
      subscription.remove();
      unsubscribe();
    };
  }, [requestRefresh]);

  const reload = requestRefresh;

  const loadMore = useCallback(() => {
    if (loading || busyTokenRef.current !== null || loadingMoreRef.current || !hasMoreRef.current) {
      return;
    }
    const generation = generationRef.current;
    const startCursor = cursorRef.current;
    if (startCursor === null) return;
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
  }, [filter, list, loading, query, releaseBusy, setItems]);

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
