import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { BentoActiveFilters } from "@/features/inbox/components/bento/BentoActiveFilters";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCategoryRow } from "@/features/inbox/components/bento/BentoCategoryRow";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { BentoFilterSheet } from "@/features/inbox/components/bento/BentoFilterSheet";
import { BentoHeader } from "@/features/inbox/components/bento/BentoHeader";
import { BentoInboxRow } from "@/features/inbox/components/bento/BentoInboxRow";
import { BentoListTabs } from "@/features/inbox/components/bento/BentoListTabs";
import { BentoLoadingRows } from "@/features/inbox/components/bento/BentoLoadingRows";
import { BentoRepeatSheet } from "@/features/inbox/components/bento/BentoRepeatSheet";
import { BentoStorageBanner } from "@/features/inbox/components/bento/BentoStorageBanner";
import type { ArchiveInboxItem, ArchiveInboxQuery } from "@/features/inbox/api/archiveInbox";
import { useArchiveTotals, useArchiveVisuals } from "@/features/inbox/hooks/useArchiveVisuals";
import { useArchiveInbox } from "@/features/inbox/hooks/useArchiveInbox";
import {
  activeFilterChips,
  activeFilterCount,
  applicationOptionsFor,
  applicationOptionsFromTotals,
  archiveQueryFor,
  archiveTotalsFilterFor,
  categoryNameMatchesQuery,
  categoryOptionsFor,
  categoryOptionsFromTotals,
  hasActiveSearchOrFilter,
  presentArchiveRow,
  removeActiveFilter,
  summariseBentoCategories,
  summariseBentoCategoriesFromTotals,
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
  const { bento, layout, radii, spacing } = theme.relay;
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ categoryId?: string | string[] }>();
  const incomingCategoryId = Array.isArray(params.categoryId)
    ? params.categoryId[0]
    : params.categoryId;

  const [list, setList] = useState<BentoInboxList>("all");
  const [filter, setFilter] = useState<BentoFilterState>({});
  const [filterOpen, setFilterOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchValue, setSearchValue] = useState("");
  const [query, setQuery] = useState("");
  const [copiesTarget, setCopiesTarget] = useState<{
    query: ArchiveInboxQuery;
    row: BentoRowView;
  } | null>(null);

  useEffect(() => {
    if (searchValue === query) return;
    const timer = setTimeout(() => setQuery(searchValue), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchValue, query]);

  // Tapping a system category in Manage categories opens the Inbox already filtered to it.
  useEffect(() => {
    if (incomingCategoryId === undefined || incomingCategoryId.length === 0) return;
    setList("all");
    setFilter((current) => ({ ...current, categoryId: incomingCategoryId }));
    router.setParams({ categoryId: "" });
  }, [incomingCategoryId, router]);

  const now = new Date();
  // Categories search looks at category names only, never at message text.
  const archiveQuery = list === "categories" ? "" : query;
  const inbox = useArchiveInbox({ list, filter, query: archiveQuery });
  const items = inbox.items;
  const totalsState = useArchiveTotals();
  const totals = totalsState.totals;
  const filteredTotalsState = useArchiveTotals(
    archiveTotalsFilterFor(filter, now),
    list === "categories",
  );

  const applicationIds = useMemo(
    () => [
      ...items.flatMap((item) => (item.applicationId === undefined ? [] : [item.applicationId])),
      ...(totals?.apps.flatMap((app) => (app.applicationId === null ? [] : [app.applicationId])) ??
        []),
    ],
    [items, totals],
  );
  const visuals = useArchiveVisuals(applicationIds);

  // Filter options come from whole-archive totals once loaded, so an app or category whose messages
  // are all older than the loaded page is still offered. The loaded rows remain a fallback while
  // totals are in flight.
  const appOptions = useMemo(
    () =>
      totals === undefined
        ? applicationOptionsFor(items, visuals.labels, visuals.smsPackage)
        : applicationOptionsFromTotals(totals.apps, visuals.labels, visuals.smsPackage, items),
    [items, totals, visuals.labels, visuals.smsPackage],
  );
  const categoryOptions = useMemo(
    () =>
      totals === undefined
        ? categoryOptionsFor(items, [])
        : categoryOptionsFromTotals(totals.categories, items),
    [items, totals],
  );

  const activeChips = useMemo<BentoActiveFilter[]>(() => {
    const app =
      filter.applicationId !== undefined
        ? appOptions.find((option) => option.applicationId === filter.applicationId)
        : filter.sourceKind !== undefined
          ? appOptions.find((option) => option.sourceKind === filter.sourceKind)
          : undefined;
    const categoryName =
      filter.categoryId === undefined
        ? undefined
        : (totals?.categories.find((category) => category.id === filter.categoryId)?.name ??
          items.find((item) => item.category?.id === filter.categoryId)?.category?.name);
    return activeFilterChips(filter, {
      appName: app?.label,
      categoryName,
    });
  }, [appOptions, filter, items, totals]);
  const filterCount = activeFilterCount(filter);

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
  const categoryTotals = list === "categories" ? filteredTotalsState.totals : totals;
  const categorySummaries = useMemo<BentoCategorySummary[]>(() => {
    if (list === "categories" && categoryTotals === undefined) return [];
    const base =
      categoryTotals === undefined
        ? summariseBentoCategories(items, [], visuals.labels, visuals.smsPackage)
        : summariseBentoCategoriesFromTotals(
            categoryTotals,
            items,
            visuals.labels,
            visuals.smsPackage,
          );
    if (list !== "categories") return base;
    return base.filter((summary) => {
      if (filter.categoryId !== undefined && summary.id !== filter.categoryId) return false;
      return categoryNameMatchesQuery(summary.name, query);
    });
  }, [categoryTotals, filter.categoryId, items, list, query, visuals.labels, visuals.smsPackage]);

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
    const categoryId = summary.id;
    if (categoryId === undefined) return;
    setFilter((current) => ({ ...current, categoryId }));
    setList("all");
  }, []);

  const openManageCategories = useCallback(() => {
    router.push("/categories");
  }, [router]);

  const openRow = useCallback(
    (row: BentoRowView) => {
      router.push({
        pathname: "/inbox/[id]",
        params: { id: row.archiveId, profileId: row.profileId },
      });
    },
    [router],
  );

  const openCopies = useCallback(
    (row: BentoRowView) => {
      setCopiesTarget({
        query: archiveQueryFor(list, filter, archiveQuery, null, new Date()),
        row,
      });
    },
    [archiveQuery, filter, list],
  );

  const openCopy = useCallback(
    (copy: ArchiveInboxItem) => {
      setCopiesTarget(null);
      router.push({
        pathname: "/inbox/[id]",
        params: { id: copy.id, profileId: copy.profileId },
      });
    },
    [router],
  );

  const filtered = hasActiveSearchOrFilter(filter, query, list) || searchValue.trim().length > 0;
  const showLoading =
    list === "categories"
      ? filteredTotalsState.loading
      : inbox.loading ||
        (items.length === 0 && inbox.hasMore && !inbox.error && !inbox.loadMoreError);
  const showError =
    list === "categories"
      ? filteredTotalsState.error
      : items.length === 0 && (inbox.error || inbox.loadMoreError);

  const renderRow = useCallback(
    ({ item }: { item: BentoRowView }) => (
      <BentoInboxRow
        icons={visuals.icons}
        onPress={() => openRow(item)}
        onShowCopies={openCopies}
        row={item}
      />
    ),
    [openCopies, openRow, visuals.icons],
  );

  const copiesRow =
    copiesTarget === null
      ? null
      : (rows.find((row) => row.key === copiesTarget.row.key) ?? copiesTarget.row);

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
            {inbox.stillSearching ? "Still searching" : "Loading older messages"}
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
            <BentoButton
              label="Try again"
              onPress={
                list === "categories"
                  ? filteredTotalsState.reload
                  : inbox.error
                    ? inbox.reload
                    : inbox.loadMore
              }
            />
          }
          detail="Your messages are still on this phone."
          icon="alert-outline"
          title={
            list === "categories" ? "Couldn't count your messages." : "Couldn't open your messages."
          }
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

  const categoriesContent = showLoading ? (
    <View style={{ paddingTop: spacing.sm }}>
      <BentoLoadingRows />
    </View>
  ) : showError ? (
    <View style={styles.fill}>{listEmpty()}</View>
  ) : categorySummaries.length === 0 ? (
    <View style={styles.fill}>{listEmpty()}</View>
  ) : (
    <FlatList
      contentContainerStyle={{
        gap: spacing.sm,
        paddingBottom: spacing.sm,
        paddingHorizontal: spacing.lg,
        paddingTop: spacing.sm,
      }}
      data={categorySummaries}
      keyExtractor={(item) => item.key}
      ref={categoryListRef}
      renderItem={renderCategory}
      showsVerticalScrollIndicator={false}
      style={styles.fill}
    />
  );

  const listContent =
    list === "categories" ? (
      <View style={styles.fill}>
        <View style={styles.fill}>{categoriesContent}</View>
        <View
          style={{
            paddingBottom: spacing.sm,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          }}
        >
          <BentoButton
            fullWidth
            icon="folder-outline"
            label="Manage categories"
            onPress={openManageCategories}
            tone="ghost"
          />
        </View>
      </View>
    ) : showLoading ? (
      inbox.stillSearching ? (
        <View style={styles.fill}>
          <BentoCenterState
            detail={
              filtered ? "Checking the archive for a match." : "Checking the archive for messages."
            }
            icon="magnify"
            title="Still searching"
            tone="blue"
          />
        </View>
      ) : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <BentoLoadingRows />
        </View>
      )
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
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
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

      {copiesTarget !== null && copiesRow !== null ? (
        <BentoRepeatSheet
          labels={visuals.labels}
          onClose={() => setCopiesTarget(null)}
          onOpenCopy={openCopy}
          query={copiesTarget.query}
          row={copiesRow}
          smsPackage={visuals.smsPackage}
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
