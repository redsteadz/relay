import { useCallback, useEffect, useRef, useState } from "react";

import type { ArchiveCursor, DeviceStorageStatus } from "@/modules/relay-device-ingress";

import { listArchiveInbox, type ArchiveInboxItem } from "../api/archiveInbox";
import {
  archiveQueryFor,
  mergeArchiveRows,
  type BentoFilterState,
  type BentoInboxList,
} from "../models/archiveInboxPresentation";
import { walkArchivePages } from "../models/archivePager";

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
 */
export function useArchiveInbox({
  list,
  filter,
  query,
}: ArchiveInboxQueryInput): ArchiveInboxState {
  const [items, setItems] = useState<readonly ArchiveInboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [storage, setStorage] = useState<DeviceStorageStatus | undefined>();
  const [reloadToken, setReloadToken] = useState(0);

  const generationRef = useRef(0);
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
    generationRef.current += 1;
    const generation = generationRef.current;
    let active = true;
    loadingMoreRef.current = false;
    cursorRef.current = null;
    hasMoreRef.current = false;
    setItems([]);
    setLoading(true);
    setError(false);
    setLoadingMore(false);
    setLoadMoreError(false);
    setHasMore(false);

    const run = async () => {
      try {
        const walk = await walkArchivePages(listArchiveInbox, null, (cursor) =>
          archiveQueryFor(list, filter, query, cursor, new Date()),
        );
        if (!active || generation !== generationRef.current) return;
        setItems(walk.items);
        setHasMore(walk.hasMore);
        cursorRef.current = walk.nextCursor;
        hasMoreRef.current = walk.hasMore;
        if (walk.storage !== undefined) setStorage(walk.storage);
        setLoading(false);
      } catch (caught: unknown) {
        void caught;
        if (!active || generation !== generationRef.current) return;
        setError(true);
        setLoading(false);
        setItems([]);
        setHasMore(false);
        cursorRef.current = null;
        hasMoreRef.current = false;
      }
    };
    void run();
    return () => {
      active = false;
    };
    // filterKey captures every field the query depends on; filter/query objects would re-run on every render.
  }, [filterKey, reloadToken]);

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

    const run = async () => {
      try {
        const walk = await walkArchivePages(listArchiveInbox, startCursor, (cursor) =>
          archiveQueryFor(list, filter, query, cursor, new Date()),
        );
        if (generation !== generationRef.current) return;
        cursorRef.current = walk.nextCursor;
        hasMoreRef.current = walk.hasMore;
        setHasMore(walk.hasMore);
        if (walk.storage !== undefined) setStorage(walk.storage);
        if (walk.items.length > 0) setItems((current) => mergeArchiveRows(current, walk.items));
        setLoadingMore(false);
        loadingMoreRef.current = false;
      } catch (caught: unknown) {
        void caught;
        if (generation !== generationRef.current) return;
        // The cursor is only advanced on success, so retrying asks for the same page again.
        setLoadMoreError(true);
        setLoadingMore(false);
        loadingMoreRef.current = false;
      }
    };
    void run();
  }, [filter, list, loading, query]);

  return {
    items,
    loading,
    error,
    loadingMore,
    loadMoreError,
    hasMore,
    storage,
    reload,
    loadMore,
  };
}
