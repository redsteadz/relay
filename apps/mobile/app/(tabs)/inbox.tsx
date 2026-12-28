import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import type { ArchiveInboxItem } from "@/features/inbox/api/archiveInbox";
import { BentoActiveFilters } from "@/features/inbox/components/bento/BentoActiveFilters";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCategoryRow } from "@/features/inbox/components/bento/BentoCategoryRow";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { BentoFilterSheet } from "@/features/inbox/components/bento/BentoFilterSheet";
import { BentoHeader } from "@/features/inbox/components/bento/BentoHeader";
import { BentoInboxRow } from "@/features/inbox/components/bento/BentoInboxRow";
import { BentoListTabs } from "@/features/inbox/components/bento/BentoListTabs";
import { BentoLoadingRows } from "@/features/inbox/components/bento/BentoLoadingRows";
import { BentoStorageBanner } from "@/features/inbox/components/bento/BentoStorageBanner";
import { useArchiveCategories, useArchiveVisuals } from "@/features/inbox/hooks/useArchiveVisuals";
import { useArchiveInbox } from "@/features/inbox/hooks/useArchiveInbox";
import {
  activeFilterChips,
  activeFilterCount,
  applicationOptionsFor,
  categoryOptionsFor,
  hasActiveSearchOrFilter,
  presentArchiveRow,
  removeActiveFilter,
  summariseBentoCategories,
  type BentoActiveFilter,
  type BentoCategorySummary,
  type BentoFilterKey,
  type BentoFilterState,
  type BentoInboxList,
  type BentoRowView,
} from "@/features/inbox/models/archiveInboxPresentation";
import { demoModeEnabled } from "@/lib/demo/mode";
import { openStorageSettings } from "@/lib/storage-settings";
import { useRelayTheme } from "@/theme";

const SEARCH_DEBOUNCE_MS = 250;
const MAX_SEEN_ITEMS = 400;

/**
 * The Bento inbox: what arrived across every account on the phone, signed in or not.
 *
 * Four lists share one archive read: All, Needs you, Quiet and Categories. Filter and search ask the
 * archive itself, not the loaded page; a quiet message is one a rule cleared, and Needs you keeps
 * dated and unsure messages together with their reason. Every state is drawn here: first load,
 * older pages, failures, empty, no match, storage warnings and the archive's own row statuses.
 */
export default function InboxScreen() {
  const router = useRouter();
  const theme = useRelayTheme();
  const { bento, layout, radii, sizes, spacing } = theme.relay;
  const insets = useSafeAreaInsets();

  const [list, setList] = useState<BentoInboxList>("all");
  const [filter, setFilter] = useState<BentoFilterState>({});
  const [filterOpen, setFilterOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchValue, setSearchValue] = useState("");
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (searchValue === query) return;
    const timer = setTimeout(() => setQuery(searchValue), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchValue, query]);

  const inbox = useArchiveInbox({ list, filter, query });
  const items = inbox.items;
  const categories = useArchiveCategories();

  const applicationIds = useMemo(
    () => items.flatMap((item) => (item.applicationId === undefined ? [] : [item.applicationId])),
    [items],
  );
  const visuals = useArchiveVisuals(applicationIds);

  // Filter options come from apps and categories seen across every list loaded this session, so
  // opening Filter on Needs you still offers the apps the All list already revealed.
  const [seenItems, setSeenItems] = useState<readonly ArchiveInboxItem[]>([]);
  useEffect(() => {
    if (items.length === 0) return;
    setSeenItems((current) => {
      const seen = new Set(current.map((item) => `${item.profileId}:${item.id}`));
      const fresh = items.filter((item) => !seen.has(`${item.profileId}:${item.id}`));
      if (fresh.length === 0) return current;
      const merged = [...current, ...fresh];
      return merged.length > MAX_SEEN_ITEMS ? merged.slice(-MAX_SEEN_ITEMS) : merged;
    });
  }, [items]);

  const appOptions = useMemo(
    () => applicationOptionsFor(seenItems, visuals.labels, visuals.smsPackage),
    [seenItems, visuals.labels, visuals.smsPackage],
  );
  const categoryOptions = useMemo(
    () => categoryOptionsFor(seenItems, categories),
    [seenItems, categories],
  );

  const activeChips = useMemo<BentoActiveFilter[]>(() => {
    const app =
      filter.applicationId !== undefined
        ? appOptions.find((option) => option.applicationId === filter.applicationId)
        : filter.sourceKind !== undefined
          ? appOptions.find((option) => option.sourceKind === filter.sourceKind)
          : undefined;
    const optionMatch =
      filter.categoryId === undefined
        ? undefined
        : categoryOptions.find((option) => option.id === filter.categoryId);
    const itemMatch =
      filter.categoryId === undefined || optionMatch !== undefined
        ? undefined
        : seenItems.find((item) => item.category?.id === filter.categoryId)?.category;
    const categoryName = optionMatch?.label ?? itemMatch?.name;
    return activeFilterChips(filter, {
      appName: app?.label,
      categoryName,
    });
  }, [appOptions, categoryOptions, filter, seenItems]);
  const filterCount = activeFilterCount(filter);

  const now = new Date();
  const rows = useMemo<BentoRowView[]>(
    () =>
      items.map((item) =>
        presentArchiveRow(item, {
          labels: visuals.labels,
          now,
          smsPackage: visuals.smsPackage,
        }),
      ),
    [items, visuals.labels, visuals.smsPackage],
  );
  const categorySummaries = useMemo<BentoCategorySummary[]>(
    () => summariseBentoCategories(items, categories, visuals.labels, visuals.smsPackage),
    [categories, items, visuals.labels, visuals.smsPackage],
  );

  const rowListRef = useRef<FlatList<BentoRowView>>(null);
  const categoryListRef = useRef<FlatList<BentoCategorySummary>>(null);
  const viewKey = [
    list,
    filter.applicationId ?? "",
    filter.sourceKind ?? "",
    filter.categoryId ?? "",
    filter.reason ?? "",
    filter.date ?? "any",
    query.trim(),
  ].join("|");
  useEffect(() => {
    rowListRef.current?.scrollToOffset({ animated: false, offset: 0 });
    categoryListRef.current?.scrollToOffset({ animated: false, offset: 0 });
  }, [viewKey]);

  const selectList = useCallback((next: BentoInboxList) => {
    setList(next);
    if (next !== "needs-you") {
      setFilter((current) => {
        if (current.reason === undefined) return current;
        const copy = { ...current };
        delete copy.reason;
        return copy;
      });
    }
  }, []);

  const applyFilter = useCallback((next: BentoFilterState) => {
    setFilter(next);
    setFilterOpen(false);
  }, []);

  const removeFilter = useCallback((key: BentoFilterKey) => {
    setFilter((current) => removeActiveFilter(current, key));
  }, []);

  const clearFilters = useCallback(() => {
    setFilter({});
    setSearchValue("");
    setQuery("");
  }, []);

  const toggleSearch = useCallback(() => {
    setSearching((current) => {
      if (current) {
        setSearchValue("");
        setQuery("");
      }
      return !current;
    });
  }, []);

  const openCategory = useCallback((summary: BentoCategorySummary) => {
    if (summary.id === undefined) return;
    setFilter({ categoryId: summary.id });
    setList("all");
  }, []);

  const openRow = useCallback(
    (row: BentoRowView) => {
      if (row.eventId === undefined) return;
      router.push(`/inbox/${encodeURIComponent(row.eventId)}`);
    },
    [router],
  );

  const filtered = hasActiveSearchOrFilter(filter, query, list) || searchValue.trim().length > 0;
  const showLoading =
    inbox.loading || (items.length === 0 && inbox.hasMore && !inbox.error && !inbox.loadMoreError);
  const showError = items.length === 0 && (inbox.error || inbox.loadMoreError);

  const renderRow = useCallback(
    ({ item }: { item: BentoRowView }) => (
      <BentoInboxRow
        icons={visuals.icons}
        onPress={item.eventId === undefined ? undefined : () => openRow(item)}
        row={item}
      />
    ),
    [openRow, visuals.icons],
  );

  const renderCategory = useCallback(
    ({ item }: { item: BentoCategorySummary }) => (
      <BentoCategoryRow onPress={() => openCategory(item)} summary={item} />
    ),
    [openCategory],
  );

  const rowFooter = () => {
    if (inbox.loading || inbox.error) return null;
    if (inbox.loadingMore) {
      return (
        <View
          accessibilityLiveRegion="polite"
          accessibilityRole="progressbar"
          style={[styles.footer, { gap: spacing.sm, paddingVertical: spacing.lg }]}
        >
          <ActivityIndicator color={bento.blue} size="small" />
          <AppText style={{ color: bento.muted }} variant="caption">
            Loading older messages
          </AppText>
        </View>
      );
    }
    if (inbox.loadMoreError) {
      return (
        <View
          accessibilityLiveRegion="assertive"
          style={[styles.footerColumn, { gap: spacing.sm, paddingVertical: spacing.lg }]}
        >
          <View style={[styles.footer, { gap: spacing.xs }]}>
            <AppText style={{ color: bento.coral }} variant="caption">
              Couldn&apos;t load older messages.
            </AppText>
          </View>
          <BentoButton label="Try again" onPress={inbox.loadMore} tone="primary" />
        </View>
      );
    }
    if (!inbox.hasMore && items.length > 0) {
      return (
        <View style={[styles.footer, { paddingVertical: spacing.lg }]}>
          <AppText style={{ color: bento.muted }} variant="caption">
            No older messages
          </AppText>
        </View>
      );
    }
    return null;
  };

  const listEmpty = () => {
    if (!showLoading && showError) {
      return (
        <BentoCenterState
          actions={
            <BentoButton label="Try again" onPress={inbox.error ? inbox.reload : inbox.loadMore} />
          }
          detail="Your messages are still on this phone."
          icon="alert-outline"
          title="Couldn't open your messages."
          tone="coral"
        />
      );
    }
    if (list === "categories") {
      if (filtered) {
        return (
          <BentoCenterState
            actions={<BentoButton label="Clear filters" onPress={clearFilters} />}
            detail="Try different filters, or clear them."
            icon="filter-variant"
            title="No messages match"
            tone="blue"
          />
        );
      }
      return (
        <BentoCenterState
          detail="Messages filed by rules show up here."
          icon="folder-outline"
          title="No categories yet"
          tone="neutral"
        />
      );
    }
    if (filtered) {
      return (
        <BentoCenterState
          actions={<BentoButton label="Clear filters" onPress={clearFilters} />}
          detail="Try different filters, or clear them."
          icon="filter-variant"
          title="No messages match"
          tone="blue"
        />
      );
    }
    return (
      <BentoCenterState
        detail="New notifications show up here."
        icon="inbox-outline"
        title="No messages yet"
        tone="neutral"
      />
    );
  };

  const listContent =
    list === "categories" ? (
      showLoading ? (
        <View style={{ paddingTop: spacing.sm }}>
          <BentoLoadingRows />
        </View>
      ) : categorySummaries.length === 0 ? (
        <View style={styles.fill}>{listEmpty()}</View>
      ) : (
        <FlatList
          contentContainerStyle={{
            gap: spacing.sm,
            paddingBottom: sizes.touchTarget,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          }}
          data={categorySummaries}
          keyExtractor={(item) => item.key}
          ref={categoryListRef}
          renderItem={renderCategory}
          showsVerticalScrollIndicator={false}
        />
      )
    ) : showLoading ? (
      <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
        <BentoLoadingRows />
      </View>
    ) : rows.length === 0 ? (
      <View style={styles.fill}>{listEmpty()}</View>
    ) : (
      <FlatList
        contentContainerStyle={{
          gap: spacing.sm,
          paddingBottom: layout.screenBottom,
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.sm,
        }}
        data={rows}
        keyExtractor={(item) => item.key}
        ListFooterComponent={rowFooter}
        onEndReached={inbox.loadMore}
        onEndReachedThreshold={0.4}
        ref={rowListRef}
        renderItem={renderRow}
        showsVerticalScrollIndicator={false}
      />
    );

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: bento.canvas,
          paddingTop: insets.top,
        },
      ]}
    >
      <BentoHeader
        filterCount={filterCount}
        menuOpen={menuOpen}
        onChangeSearch={setSearchValue}
        onDismissMenu={() => setMenuOpen(false)}
        onOpenApplications={() => router.push("/inbox/apps")}
        onOpenDemo={demoModeEnabled() ? () => router.push("/demo") : undefined}
        onOpenFilter={() => setFilterOpen(true)}
        onOpenRemoved={() => router.push("/inbox/hidden")}
        onToggleMenu={() => setMenuOpen((open) => !open)}
        onToggleSearch={toggleSearch}
        searchValue={searchValue}
        searching={searching}
      />

      <View
        style={{
          gap: spacing.sm,
          paddingBottom: spacing.xs,
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.sm,
        }}
      >
        <BentoListTabs onSelect={selectList} selected={list} />
        <BentoActiveFilters
          filters={activeChips}
          onClearAll={clearFilters}
          onRemove={removeFilter}
        />
        <BentoStorageBanner onOpenStorage={openStorageSettings} storage={inbox.storage} />
      </View>

      <View style={[styles.fill, { borderRadius: radii.xl }]}>{listContent}</View>

      {filterOpen ? (
        <BentoFilterSheet
          appOptions={appOptions}
          categoryOptions={categoryOptions}
          filter={filter}
          icons={visuals.icons}
          list={list}
          onApply={applyFilter}
          onClose={() => setFilterOpen(false)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  footer: { alignItems: "center", flexDirection: "row", justifyContent: "center" },
  footerColumn: { alignItems: "center", justifyContent: "center" },
  root: { flex: 1 },
});
