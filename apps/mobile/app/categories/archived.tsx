import type { Category } from "@relay/contracts";
import { useRouter } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { BentoConfirmDialog } from "@/features/categories/components/BentoConfirmDialog";
import {
  BentoCategoryLoadingRows,
  BentoCategoryStateCard,
} from "@/features/categories/components/BentoCategoryStates";
import { BentoCategoryTopBar } from "@/features/categories/components/BentoCategoryTopBar";
import { useCategoryManagement } from "@/features/categories/hooks/useCategoryManagement";
import { clearCategoryDraft } from "@/features/categories/models/categoryDrafts";
import {
  categoryActionErrorMessage,
  categoryMessageCount,
  deleteCategoryConfirmation,
  messageCountLabel,
} from "@/features/categories/models/categoryManagementPresentation";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { bentoToneColors } from "@/features/inbox/components/bento/bentoColors";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useArchiveTotals } from "@/features/inbox/hooks/useArchiveVisuals";
import { categoryTone } from "@/features/inbox/models/archiveInboxPresentation";
import { useAuth } from "@/lib/auth-context";
import { fontFamilies, useRelayTheme } from "@/theme";

type ArchivedCardProps = {
  busy: boolean;
  category: Category;
  count: number | undefined;
  deleting: boolean;
  onDelete: () => void;
  onRestore: () => void;
  restoring: boolean;
};

function ArchivedCategoryCard({
  busy,
  category,
  count,
  deleting,
  onDelete,
  onRestore,
  restoring,
}: ArchivedCardProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const tone = bentoToneColors(bento, categoryTone(category));
  const dangerInk = theme.dark ? bento.coral : bento.coralInk;
  return (
    <View
      style={{
        backgroundColor: bento.surface,
        borderColor: bento.line,
        borderRadius: radii.xl,
        borderWidth: borders.hairline,
        gap: spacing.md,
        padding: spacing.md,
      }}
    >
      <View style={[styles.cardHead, { gap: spacing.md }]}>
        <View
          style={{
            alignItems: "center",
            backgroundColor: tone.background,
            borderRadius: radii.md,
            height: scale(sizes.bentoCategoryTile),
            justifyContent: "center",
            width: scale(sizes.bentoCategoryTile),
          }}
        >
          <Icon color={tone.foreground} size={scale(sizes.icon.md)} source="folder-outline" />
        </View>
        <View style={{ flex: 1, gap: spacing.xxs, minWidth: 0 }}>
          <AppText style={{ color: bento.ink }} variant="label">
            {category.name}
          </AppText>
          <AppText style={{ color: bento.muted }} variant="caption">
            {count === undefined ? "Archived" : messageCountLabel(count)}
          </AppText>
        </View>
      </View>
      <View style={[styles.actions, { gap: spacing.sm }]}>
        <BentoButton
          disabled={busy}
          flex
          label="Restore"
          loading={restoring}
          onPress={onRestore}
          tone="ghost"
        />
        <Pressable
          accessibilityLabel={`Delete ${category.name}`}
          accessibilityRole="button"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={onDelete}
          style={({ pressed }) => [
            styles.deleteButton,
            {
              borderColor: bento.line,
              borderRadius: radii.pill,
              borderWidth: borders.hairline,
              gap: spacing.xs,
              minHeight: sizes.touchTarget,
              opacity: busy
                ? interaction.disabledOpacity
                : pressed
                  ? interaction.pressedOpacity
                  : 1,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          {deleting ? null : (
            <Icon color={dangerInk} size={scale(sizes.icon.sm)} source="trash-can-outline" />
          )}
          <AppText
            style={{ color: dangerInk, fontFamily: fontFamilies.bodyStrong }}
            variant="label"
          >
            {deleting ? "Deleting..." : "Delete"}
          </AppText>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Archived categories: kept with their messages, out of new filing and filter choices. Restore
 * returns one to its saved order; Delete moves its messages to Unfiled after confirmation.
 */
export default function ArchivedCategoriesScreen() {
  const router = useRouter();
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { bento, sizes, spacing } = theme.relay;
  const { client, session } = useAuth();
  const categories = useCategoryManagement(client, session?.user.id);
  const archiveTotals = useArchiveTotals();
  const [restoringId, setRestoringId] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [deleteTarget, setDeleteTarget] = useState<Category>();
  const [deleteError, setDeleteError] = useState<string>();
  const [deleting, setDeleting] = useState(false);

  const totals = archiveTotals.totals?.categories ?? [];
  const loadFailed =
    !categories.available ||
    (!categories.hasData && categories.loadError !== null && categories.loadError !== undefined);
  const busy = restoringId !== undefined || deleting;
  const targetCount =
    deleteTarget === undefined || archiveTotals.totals === undefined
      ? undefined
      : categoryMessageCount(deleteTarget, totals);
  const confirmation =
    deleteTarget === undefined
      ? undefined
      : deleteCategoryConfirmation(deleteTarget.name, targetCount);

  async function restore(category: Category) {
    if (busy) return;
    setRestoringId(category.id);
    setActionError(undefined);
    try {
      await categories.restore(category);
      clearCategoryDraft(category.id);
      AccessibilityInfo.announceForAccessibility(
        `${category.name} restored. It is back in Your categories.`,
      );
    } catch (caught: unknown) {
      setActionError(categoryActionErrorMessage("restore", caught));
    } finally {
      setRestoringId(undefined);
    }
  }

  async function confirmDelete() {
    if (deleteTarget === undefined) return;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      const name = deleteTarget.name;
      await categories.remove(deleteTarget);
      clearCategoryDraft(deleteTarget.id);
      setDeleteTarget(undefined);
      AccessibilityInfo.announceForAccessibility(`${name} deleted. Its messages moved to Unfiled.`);
    } catch (caught: unknown) {
      setDeleteError(categoryActionErrorMessage("delete", caught));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            gap: spacing.md,
            maxWidth: sizes.contentMaxWidth,
            paddingBottom: spacing.xxxl,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <BentoCategoryTopBar onBack={() => router.back()} title="Archived" />

        <AppText style={{ color: bento.muted }} variant="caption">
          Restoring puts a category back in its saved order. Deleting moves its messages to Unfiled.
        </AppText>

        {loadFailed ? (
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
        ) : !categories.hasData ? (
          <BentoCategoryLoadingRows label="Loading archived categories" />
        ) : categories.archivedCustom.length === 0 ? (
          <BentoCategoryStateCard>
            <BentoCenterState
              detail="Categories you archive appear here. Restore one to use it again, or delete it."
              icon="archive-outline"
              title="No archived categories"
              tone="neutral"
            />
          </BentoCategoryStateCard>
        ) : (
          <>
            {actionError === undefined ? null : (
              <AppText
                accessibilityLiveRegion="assertive"
                style={{ color: theme.relay.colors.danger }}
                variant="caption"
              >
                {actionError}
              </AppText>
            )}
            <View style={{ gap: spacing.sm }}>
              {categories.archivedCustom.map((category) => (
                <ArchivedCategoryCard
                  busy={busy}
                  category={category}
                  count={
                    archiveTotals.totals === undefined
                      ? undefined
                      : categoryMessageCount(category, totals)
                  }
                  deleting={deleting && deleteTarget?.id === category.id}
                  key={category.id}
                  onDelete={() => {
                    setDeleteError(undefined);
                    setDeleteTarget(category);
                  }}
                  onRestore={() => void restore(category)}
                  restoring={restoringId === category.id}
                />
              ))}
            </View>
          </>
        )}
      </ScrollView>

      {confirmation === undefined ? null : (
        <BentoConfirmDialog
          confirmLabel="Delete"
          destructive
          detail={confirmation.detail}
          errorMessage={deleteError}
          loading={deleting}
          onCancel={() => {
            if (!deleting) {
              setDeleteTarget(undefined);
              setDeleteError(undefined);
            }
          }}
          onConfirm={() => void confirmDelete()}
          title={confirmation.title}
          visible
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap" },
  cardHead: { alignItems: "center", flexDirection: "row" },
  content: { alignSelf: "center", width: "100%" },
  deleteButton: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    justifyContent: "center",
  },
  root: { flex: 1 },
});
