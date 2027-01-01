import type { Category } from "@relay/contracts";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { BentoCategoryLinkRow } from "@/features/categories/components/BentoCategoryLinkRow";
import {
  BentoCategoryLoadingRows,
  BentoCategoryNote,
  BentoCategorySectionLabel,
  BentoCategoryStateCard,
} from "@/features/categories/components/BentoCategoryStates";
import { BentoCategoryTopBar } from "@/features/categories/components/BentoCategoryTopBar";
import { useCategoryManagement } from "@/features/categories/hooks/useCategoryManagement";
import {
  archivedCategoriesSubtitle,
  categoryManagementPhase,
  categoryMessageCount,
  systemCategoriesSubtitle,
} from "@/features/categories/models/categoryManagementPresentation";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCategoryRow } from "@/features/inbox/components/bento/BentoCategoryRow";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useArchiveTotals } from "@/features/inbox/hooks/useArchiveVisuals";
import {
  categoryTone,
  type BentoCategorySummary,
} from "@/features/inbox/models/archiveInboxPresentation";
import { useAuth } from "@/lib/auth-context";
import { useRelayTheme } from "@/theme";

function categorySummary(
  category: Category,
  totals: Parameters<typeof categoryMessageCount>[1],
): BentoCategorySummary {
  const count = categoryMessageCount(category, totals);
  return {
    key: category.id,
    id: category.id,
    name: category.name,
    slug: category.slug,
    count,
    appNames: [],
    subtitle:
      count === 0 ? "No messages yet" : `${String(count)} ${count === 1 ? "message" : "messages"}`,
    tone: categoryTone(category),
  };
}

/**
 * Manage categories in Lagoon: saved on this phone, no account needed.
 *
 * Custom categories come first and open the shared edit form. System categories stay behind a
 * disclosure and only show their messages; archived categories keep their messages and are
 * restored or deleted from their own screen. Loading, empty and read failures never hide the New
 * action or take away categories already saved.
 */
export default function CategoriesScreen() {
  const router = useRouter();
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { bento, layout, sizes, spacing } = theme.relay;
  const { client, session } = useAuth();
  const categories = useCategoryManagement(client, session?.user.id);
  const archiveTotals = useArchiveTotals();
  const [systemOpen, setSystemOpen] = useState(false);

  const totals = archiveTotals.totals?.categories ?? [];
  const phase = categoryManagementPhase({
    activeCustomCount: categories.activeCustom.length,
    available: categories.available,
    hasData: categories.hasData,
    loadError: categories.loadError,
  });

  function openNewCategory() {
    categories.clearError();
    router.push({ pathname: "/categories/edit" });
  }

  function openCategory(category: Category) {
    categories.clearError();
    router.push({ pathname: "/categories/edit", params: { id: category.id } });
  }

  function openSystemCategoryMessages(category: Category) {
    const total =
      totals.find((entry) => entry.id === category.id) ??
      totals.find((entry) => entry.slug === category.slug);
    categories.clearError();
    router.push({ pathname: "/inbox", params: { categoryId: total?.id ?? category.id } });
  }

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            gap: spacing.md,
            maxWidth: sizes.contentMaxWidth,
            paddingBottom: layout.screenBottom,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <BentoCategoryTopBar
          onBack={() => router.back()}
          right={
            <BentoButton
              accessibilityLabel="New category"
              icon="plus"
              label="New"
              onPress={openNewCategory}
              tone="blue"
            />
          }
        />

        <View style={{ gap: spacing.xxs }}>
          <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="display">
            Categories
          </AppText>
          <AppText style={{ color: bento.muted }} variant="caption">
            Saved on this phone. No account needed.
          </AppText>
        </View>

        {phase === "loading" ? (
          <View style={{ gap: spacing.md, paddingTop: spacing.xs }}>
            <BentoCategorySectionLabel label="Your categories" />
            <BentoCategoryLoadingRows />
          </View>
        ) : phase === "error" ? (
          <View style={{ paddingTop: spacing.xs }}>
            <BentoCategoryStateCard>
              <BentoCenterState
                actions={
                  <BentoButton
                    label="Try again"
                    onPress={() => void categories.refresh()}
                    tone="ghost"
                  />
                }
                detail="Your messages and categories are still safe on this phone."
                icon="alert-outline"
                title="Couldn't open categories"
                tone="coral"
              />
            </BentoCategoryStateCard>
          </View>
        ) : (
          <>
            {phase === "ready" ? (
              <View style={{ gap: spacing.sm }}>
                <BentoCategorySectionLabel
                  label="Your categories"
                  trailing={String(categories.activeCustom.length)}
                />
                <View style={{ gap: spacing.sm }}>
                  {categories.activeCustom.map((category) => (
                    <BentoCategoryRow
                      key={category.id}
                      onPress={() => openCategory(category)}
                      summary={categorySummary(category, totals)}
                    />
                  ))}
                </View>
              </View>
            ) : (
              <BentoCategoryStateCard>
                <BentoCenterState
                  actions={
                    <BentoButton label="New category" onPress={openNewCategory} tone="primary" />
                  }
                  detail="Make one for messages your rules file into. System categories still work."
                  icon="folder-outline"
                  title="No categories yet"
                  tone="neutral"
                />
              </BentoCategoryStateCard>
            )}

            <View style={{ gap: spacing.sm, paddingTop: spacing.xs }}>
              <BentoCategoryLinkRow
                accessibilityLabel="System categories"
                expanded={systemOpen}
                icon="lock-outline"
                onPress={() => setSystemOpen((open) => !open)}
                subtitle={systemCategoriesSubtitle(categories.systemCategories.length)}
                title="System categories"
                trailingIcon={systemOpen ? "chevron-up" : "chevron-down"}
              />
              {systemOpen ? (
                <View style={{ gap: spacing.sm }}>
                  {categories.systemCategories.map((category) => (
                    <BentoCategoryRow
                      key={category.id}
                      onPress={() => openSystemCategoryMessages(category)}
                      summary={categorySummary(category, totals)}
                    />
                  ))}
                </View>
              ) : null}
              <BentoCategoryLinkRow
                accessibilityLabel="Archived categories"
                icon="archive-outline"
                onPress={() => router.push("/categories/archived")}
                subtitle={archivedCategoriesSubtitle(categories.archivedCustom.length)}
                title="Archived"
                trailingIcon="chevron-right"
              />
            </View>

            <BentoCategoryNote text="Categories are used by rules and the Filter menu as soon as you save them." />
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { alignSelf: "center", width: "100%" },
  root: { flex: 1 },
});
