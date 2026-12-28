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

/**
 * Pages the permanent archive for one Bento list and filter.
 *
 * A filtered read can return an empty page with `hasMore: true` (the scan cap was reached before
 * anything matched), so both the first load and older-page loads keep walking until they have rows
 * or the archive ends. "No messages match" is only allowed once `hasMore` is false.
 *
 * A new search or filter cancels the previous walk between pages instead of letting it run to the
 * end of the archive. A refresh on foreground, sync completion or an explicit reload keeps the rows
 * already on screen and their scroll depth until the fresh answer replaces them.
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
  const [reloadToken, setReloadToken] = useState(0);

  const itemsRef = useRef<readonly ArchiveInboxItem[]>([]);
  const setItems = useCallback((next: readonly ArchiveInboxItem[]) => {
    itemsRef.current = next;
    setItemsState(next);
  }, []);

  const generationRef = useRef(0);
  const loadedKeyRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const cursorRef = useRef<ArchiveCursor | null>(null);
  const hasMoreRef = useRef(false);

  const filterKey = [
    list,
    filter.applicationId ?? "",
    filter.sourceKind ?? "",
    filter.categoryId ?? "",
    filter.reason ?? "",
    filter.date ?? "any",
    query.trim(),
  ].join("\u001f");

  useEffect(() => {
    // A reload for the same query keeps the rows on screen so the list does not jump or lose its
    // scroll position. A different query starts clean and shows the first-load state.
    const isRefresh = loadedKeyRef.current === filterKey;
    const previousCount = itemsRef.current.length;
    generationRef.current += 1;
    const generation = generationRef.current;
    let active = true;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelled = () => !active || generation !== generationRef.current;

    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoadMoreError(false);

    if (!isRefresh) {
      loadedKeyRef.current = null;
      cursorRef.current = null;
      hasMoreRef.current = false;
      setItems([]);
      setHasMore(false);
      setLoading(true);
      setError(false);
      setStillSearching(false);
      slowTimer = setTimeout(() => {
        if (!cancelled()) setStillSearching(true);
      }, ARCHIVE_STILL_SEARCHING_MS);
    }

    const walkFrom = (startCursor: ArchiveCursor | null) =>
      walkArchivePages(
        listArchiveInbox,
        startCursor,
        (cursor) => archiveQueryFor(list, filter, query, cursor, new Date()),
        { isCancelled: cancelled },
      );

    const run = async () => {
      try {
        let walk = await walkFrom(null);
        if (cancelled()) return;
        let collected = walk.items;

        // A refresh keeps the number of rows that were loaded, so scrolled pages stay filled.
        if (isRefresh && previousCount > collected.length) {
          let extraPages = 0;
          while (
            walk.hasMore &&
            walk.nextCursor !== null &&
            collected.length < previousCount &&
            extraPages < MAX_REFRESH_PAGES
          ) {
            extraPages += 1;
            const nextWalk = await walkFrom(walk.nextCursor);
            if (cancelled()) return;
            collected = mergeArchiveRows(collected, nextWalk.items);
            walk = nextWalk;
          }
        }

        setItems(collected);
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
        if (isRefresh) {
          // Keep the rows already on screen; the next foreground or sync notification retries.
          setLoading(false);
          return;
        }
        setError(true);
        setLoading(false);
        setItems([]);
        setHasMore(false);
        cursorRef.current = null;
        hasMoreRef.current = false;
      } finally {
        if (slowTimer !== undefined) clearTimeout(slowTimer);
        if (!cancelled()) setStillSearching(false);
      }
    };
    void run();
    return () => {
      active = false;
      if (slowTimer !== undefined) clearTimeout(slowTimer);
    };
    // filterKey captures every field the query depends on; fresh filter/query objects would re-run
    // on every render.
  }, [filterKey, reloadToken, setItems]);

  useEffect(() => {
    const reload = () => setReloadToken((token) => token + 1);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") reload();
    });
    const unsubscribe = subscribeArchiveChanges(reload);
    return () => {
      subscription.remove();
      unsubscribe();
    };
  }, []);

  const reload = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  const loadMore = useCallback(() => {
    if (loading || loadingMoreRef.current || !hasMoreRef.current) return;
    const generation = generationRef.current;
    const startCursor = cursorRef.current;
    if (startCursor === null) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(false);
    const slowTimer = setTimeout(() => {
      if (generation === generationRef.current) setStillSearching(true);
    }, ARCHIVE_STILL_SEARCHING_MS);

    const run = async () => {
      try {
        const walk = await walkArchivePages(
          listArchiveInbox,
          startCursor,
          (cursor) => archiveQueryFor(list, filter, query, cursor, new Date()),
          { isCancelled: () => generation !== generationRef.current },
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
        if (generation === generationRef.current) setStillSearching(false);
      }
    };
    void run();
  }, [filter, list, loading, query, setItems]);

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
