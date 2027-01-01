import type { Category, CategoryCreateRequest } from "@relay/contracts";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import {
  AccessibilityInfo,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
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
import {
  categoryDraftKey,
  clearCategoryDraft,
  readCategoryDraft,
  writeCategoryDraft,
} from "@/features/categories/models/categoryDrafts";
import {
  canMoveCategory,
  categoryActionErrorMessage,
  categoryMessageCount,
  categoryNameError,
  categoryNoteError,
  categoryPositionLabel,
  deleteCategoryConfirmation,
  uniqueCategorySlug,
} from "@/features/categories/models/categoryManagementPresentation";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useArchiveTotals } from "@/features/inbox/hooks/useArchiveVisuals";
import { useAuth } from "@/lib/auth-context";
import { fontFamilies, useRelayTheme } from "@/theme";

type BusyAction = "archive" | "delete" | "move" | "save";

type CategoryEditorFormProps = {
  activeCustom: readonly Category[];
  category: Category | null;
  isMutating: boolean;
  messageCount: number | undefined;
  onArchive: (category: Category) => Promise<void>;
  onBack: () => void;
  onCreate: (request: CategoryCreateRequest) => Promise<void>;
  onDelete: (category: Category) => Promise<void>;
  onMove: (category: Category, direction: -1 | 1) => Promise<void>;
  onSave: (category: Category, request: CategoryCreateRequest) => Promise<void>;
  slugTaken: readonly string[];
};

/**
 * New and Edit share one Lagoon form. The draft is written on every keystroke and stays after the
 * person leaves; Save clears it and closes only once the phone write has succeeded.
 */
function CategoryEditorForm({
  activeCustom,
  category,
  isMutating,
  messageCount,
  onArchive,
  onBack,
  onCreate,
  onDelete,
  onMove,
  onSave,
  slugTaken,
}: CategoryEditorFormProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing, typography } = theme.relay;
  const scale = useBentoScale();
  const draftKey = categoryDraftKey(category?.id);
  const draft = readCategoryDraft(draftKey);
  const [name, setName] = useState(draft?.name ?? category?.name ?? "");
  const [note, setNote] = useState(draft?.note ?? category?.description ?? "");
  const [attempted, setAttempted] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>();
  const [error, setError] = useState<string>();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();

  const position =
    category === null ? -1 : activeCustom.findIndex((item) => item.id === category.id);
  const total = activeCustom.length;
  const busy = busyAction !== undefined || isMutating;
  const nameProblem = attempted ? categoryNameError(name) : undefined;
  const noteProblem = attempted ? categoryNoteError(note) : undefined;
  const dangerInk = theme.dark ? bento.coral : bento.coralInk;
  const deleteCopy = deleteCategoryConfirmation(category?.name ?? name.trim(), messageCount);

  function changeName(value: string) {
    setName(value);
    writeCategoryDraft(draftKey, { name: value, note });
    setError(undefined);
  }

  function changeNote(value: string) {
    setNote(value);
    writeCategoryDraft(draftKey, { name, note: value });
    setError(undefined);
  }

  async function save() {
    setAttempted(true);
    if (categoryNameError(name) !== undefined || categoryNoteError(note) !== undefined) return;
    setBusyAction("save");
    setError(undefined);
    const trimmedName = name.trim();
    const trimmedNote = note.trim();
    try {
      if (category === null) {
        await onCreate({
          name: trimmedName,
          slug: uniqueCategorySlug(trimmedName, slugTaken),
          ...(trimmedNote.length === 0 ? {} : { description: trimmedNote }),
        });
      } else {
        await onSave(category, {
          description: trimmedNote.length === 0 ? undefined : trimmedNote,
          name: trimmedName,
          quietByDefault: category.quietByDefault,
          slug: category.slug,
        });
      }
      clearCategoryDraft(draftKey);
      onBack();
    } catch (caught: unknown) {
      setError(categoryActionErrorMessage("save", caught));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function archive() {
    if (category === null) return;
    setBusyAction("archive");
    setError(undefined);
    try {
      await onArchive(category);
      clearCategoryDraft(draftKey);
      onBack();
    } catch (caught: unknown) {
      setError(categoryActionErrorMessage("archive", caught));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function confirmDelete() {
    if (category === null) return;
    setBusyAction("delete");
    setDeleteError(undefined);
    try {
      await onDelete(category);
      clearCategoryDraft(draftKey);
      setDeleteOpen(false);
      onBack();
    } catch (caught: unknown) {
      setDeleteError(categoryActionErrorMessage("delete", caught));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function move(direction: -1 | 1) {
    if (category === null) return;
    const targetIndex = position + direction;
    if (!canMoveCategory(position, total, direction)) return;
    setBusyAction("move");
    setError(undefined);
    try {
      await onMove(category, direction);
      AccessibilityInfo.announceForAccessibility(
        `Moved to position ${String(targetIndex + 1)} of ${String(total)}.`,
      );
    } catch (caught: unknown) {
      setError(categoryActionErrorMessage("move", caught));
    } finally {
      setBusyAction(undefined);
    }
  }

  const orderButton = (direction: -1 | 1, label: string, icon: string) => {
    const available = canMoveCategory(position, total, direction);
    const enabled = available && !busy;
    return (
      <Pressable
        accessibilityHint={`Currently ${String(position + 1)} of ${String(total)}`}
        accessibilityLabel={`Move ${category?.name ?? "category"} ${direction === -1 ? "up" : "down"}`}
        accessibilityRole="button"
        accessibilityState={{ disabled: !enabled }}
        disabled={!enabled}
        onPress={() => void move(direction)}
        style={({ pressed }) => [
          styles.orderButton,
          {
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.lg,
            borderStyle: available ? "solid" : "dashed",
            borderWidth: borders.hairline,
            gap: spacing.xs,
            minHeight: sizes.touchTarget,
            opacity: enabled ? (pressed ? interaction.pressedOpacity : 1) : 1,
            paddingHorizontal: spacing.sm,
          },
        ]}
      >
        <Icon color={enabled ? bento.ink : bento.muted} size={scale(sizes.icon.sm)} source={icon} />
        <AppText
          style={{ color: enabled ? bento.ink : bento.muted, fontFamily: fontFamilies.bodyStrong }}
          variant="label"
        >
          {label}
        </AppText>
      </Pressable>
    );
  };

  return (
    <>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.fill}
      >
        <ScrollView
          contentContainerStyle={[
            styles.content,
            {
              gap: spacing.lg,
              maxWidth: sizes.contentMaxWidth,
              paddingBottom: spacing.xxxl,
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.md,
            },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={{ gap: spacing.xs }}>
            <AppText
              style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
              variant="caption"
            >
              Name
            </AppText>
            <TextInput
              accessibilityLabel="Name"
              autoCapitalize="words"
              maxLength={60}
              onChangeText={changeName}
              placeholder="Weekend Trip"
              placeholderTextColor={bento.muted}
              returnKeyType="done"
              selectionColor={bento.blue}
              style={[
                styles.input,
                {
                  ...typography.body,
                  backgroundColor: bento.surface,
                  borderColor: nameProblem === undefined ? bento.line : theme.relay.colors.danger,
                  borderRadius: radii.lg,
                  borderWidth: borders.hairline,
                  color: bento.ink,
                  fontFamily: fontFamilies.bodyMedium,
                  minHeight: scale(sizes.touchTarget + spacing.xxs),
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm,
                },
              ]}
              value={name}
            />
            {nameProblem === undefined ? null : (
              <AppText
                accessibilityLiveRegion="assertive"
                style={{ color: theme.relay.colors.danger }}
                variant="caption"
              >
                {nameProblem}
              </AppText>
            )}
          </View>

          <View style={{ gap: spacing.xs }}>
            <AppText
              style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
              variant="caption"
            >
              Note (optional)
            </AppText>
            <TextInput
              accessibilityLabel="Note (optional)"
              maxLength={280}
              multiline
              onChangeText={changeNote}
              placeholder="Trips, bookings and travel plans"
              placeholderTextColor={bento.muted}
              selectionColor={bento.blue}
              style={[
                styles.input,
                {
                  ...typography.body,
                  backgroundColor: bento.surface,
                  borderColor: noteProblem === undefined ? bento.line : theme.relay.colors.danger,
                  borderRadius: radii.lg,
                  borderWidth: borders.hairline,
                  color: bento.ink,
                  fontFamily: fontFamilies.bodyMedium,
                  minHeight: scale(78),
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm,
                },
              ]}
              textAlignVertical="top"
              value={note}
            />
            {noteProblem === undefined ? null : (
              <AppText
                accessibilityLiveRegion="assertive"
                style={{ color: theme.relay.colors.danger }}
                variant="caption"
              >
                {noteProblem}
              </AppText>
            )}
            <AppText style={{ color: bento.muted }} variant="caption">
              A note for yourself. Only shown when you edit this category.
            </AppText>
          </View>

          {category === null ? null : (
            <View style={{ gap: spacing.xs }}>
              <AppText
                style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
                variant="caption"
              >
                Order
              </AppText>
              <View style={[styles.orderRow, { gap: spacing.sm }]}>
                {orderButton(-1, "Move up", "chevron-up")}
                {orderButton(1, "Move down", "chevron-down")}
              </View>
              <AppText
                accessibilityLiveRegion="polite"
                style={{ color: bento.muted }}
                variant="caption"
              >
                {categoryPositionLabel(position, total)}
              </AppText>
            </View>
          )}

          {error === undefined ? null : (
            <AppText
              accessibilityLiveRegion="assertive"
              style={{ color: theme.relay.colors.danger }}
              variant="caption"
            >
              {error}
            </AppText>
          )}

          <View style={{ gap: spacing.sm, marginTop: spacing.xs }}>
            <BentoButton
              disabled={busyAction !== undefined && busyAction !== "save"}
              fullWidth
              label={category === null ? "Save category" : "Save changes"}
              large
              loading={busyAction === "save"}
              onPress={() => void save()}
              tone="primary"
            />
            {category === null ? null : (
              <>
                <BentoButton
                  disabled={busy && busyAction !== "archive"}
                  fullWidth
                  icon="archive-outline"
                  label="Archive category"
                  loading={busyAction === "archive"}
                  onPress={() => void archive()}
                  tone="ghost"
                />
                <Pressable
                  accessibilityLabel="Delete category"
                  accessibilityRole="button"
                  accessibilityState={{ disabled: busy }}
                  disabled={busy}
                  onPress={() => {
                    setDeleteError(undefined);
                    setDeleteOpen(true);
                  }}
                  style={({ pressed }) => [
                    styles.dangerLink,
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
                    },
                  ]}
                >
                  <Icon color={dangerInk} size={scale(17)} source="trash-can-outline" />
                  <AppText
                    style={{ color: dangerInk, fontFamily: fontFamilies.bodyStrong }}
                    variant="label"
                  >
                    Delete category
                  </AppText>
                </Pressable>
              </>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      {category === null ? null : (
        <BentoConfirmDialog
          confirmLabel="Delete"
          destructive
          detail={deleteCopy.detail}
          errorMessage={deleteError}
          loading={busyAction === "delete"}
          onCancel={() => {
            if (busyAction !== "delete") setDeleteOpen(false);
          }}
          onConfirm={() => void confirmDelete()}
          title={deleteCopy.title}
          visible={deleteOpen}
        />
      )}
    </>
  );
}

/**
 * New and Edit category. Edit reads the saved category and its position; New appends to the end.
 * Neither sends anything off the phone; a failed write stays on the form with the text intact.
 */
export default function CategoryEditScreen() {
  const router = useRouter();
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { bento, sizes, spacing } = theme.relay;
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const rawId = Array.isArray(params.id) ? params.id[0] : params.id;
  const categoryId = rawId === undefined || rawId.length === 0 ? undefined : rawId;
  const isNew = categoryId === undefined;
  const { client, session } = useAuth();
  const categories = useCategoryManagement(client, session?.user.id);
  const archiveTotals = useArchiveTotals();

  const category = isNew
    ? null
    : (categories.activeCustom.find((item) => item.id === categoryId) ?? null);
  const loadFailed =
    !categories.available ||
    (!categories.hasData && categories.loadError !== null && categories.loadError !== undefined);
  const title = isNew ? "New category" : "Edit category";
  const messageCount =
    category !== null && archiveTotals.totals !== undefined
      ? categoryMessageCount(category, archiveTotals.totals.categories)
      : undefined;
  const slugTaken = [
    ...categories.activeCustom,
    ...categories.archivedCustom,
    ...categories.systemCategories,
  ].map((item) => item.slug);

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <View
        style={[
          styles.shell,
          {
            maxWidth: sizes.contentMaxWidth,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          },
        ]}
      >
        <BentoCategoryTopBar onBack={() => router.back()} title={title} />
      </View>

      {loadFailed ? (
        <ScrollView
          contentContainerStyle={{
            gap: spacing.md,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.md,
          }}
        >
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
        </ScrollView>
      ) : !categories.hasData ? (
        <ScrollView
          contentContainerStyle={{
            gap: spacing.md,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.md,
          }}
        >
          <BentoCategoryLoadingRows label="Loading category" />
        </ScrollView>
      ) : !isNew && category === null ? (
        <ScrollView
          contentContainerStyle={{
            gap: spacing.md,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.md,
          }}
        >
          <BentoCategoryStateCard>
            <BentoCenterState
              actions={<BentoButton label="Go back" onPress={() => router.back()} tone="ghost" />}
              detail="This category is no longer active. It may have been archived or deleted."
              icon="alert-outline"
              title="Couldn't open category"
              tone="coral"
            />
          </BentoCategoryStateCard>
        </ScrollView>
      ) : (
        <View style={[styles.shell, { flex: 1, maxWidth: sizes.contentMaxWidth }]}>
          <CategoryEditorForm
            activeCustom={categories.activeCustom}
            category={category}
            isMutating={categories.isMutating}
            key={categoryId ?? "new"}
            messageCount={messageCount}
            onArchive={categories.setArchived}
            onBack={() => router.back()}
            onCreate={categories.create}
            onDelete={categories.remove}
            onMove={categories.move}
            onSave={categories.save}
            slugTaken={slugTaken}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { alignSelf: "center", width: "100%" },
  dangerLink: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "center",
  },
  fill: { flex: 1 },
  input: { width: "100%" },
  orderButton: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    justifyContent: "center",
  },
  orderRow: { flexDirection: "row" },
  root: { flex: 1 },
  shell: { alignSelf: "center", width: "100%" },
});
