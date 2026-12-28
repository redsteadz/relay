import type { ReactNode } from "react";
import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { ArchiveReason } from "../../api/archiveInbox";
import {
  BENTO_DATE_PRESETS,
  BENTO_LISTS,
  categoryTone,
  reasonFilterLabel,
  type BentoAppOption,
  type BentoDatePreset,
  type BentoFilterState,
  type BentoInboxList,
} from "../../models/archiveInboxPresentation";
import { BentoAppIcon } from "./BentoAppIcon";
import { BentoButton } from "./BentoButton";
import { bentoToneColors } from "./bentoColors";
import { useBentoScale } from "./bentoScale";

type BentoFilterSheetProps = {
  appOptions: readonly BentoAppOption[];
  categoryOptions: readonly { id: string; label: string; slug: string }[];
  filter: BentoFilterState;
  icons: ReadonlyMap<string, string>;
  list: BentoInboxList;
  onApply: (filter: BentoFilterState) => void;
  onClose: () => void;
};

const SHEET_HEIGHT_RATIO = 0.88;

function OptionChip({
  children,
  label,
  onPress,
  selected,
}: {
  children?: ReactNode;
  label: string;
  onPress: () => void;
  selected: boolean;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.option,
        {
          backgroundColor: selected ? bento.blue : bento.surfaceSoft,
          borderColor: selected ? bento.blue : "transparent",
          borderRadius: radii.pill,
          borderWidth: borders.emphasis,
          gap: spacing.xs,
          minHeight: sizes.touchTarget,
          opacity: pressed ? interaction.pressedOpacity : 1,
          paddingHorizontal: spacing.md,
        },
      ]}
    >
      {selected ? <Icon color={bento.blueInk} size={scale(sizes.icon.xs)} source="check" /> : null}
      {children}
      <AppText
        style={{
          color: selected ? bento.blueInk : bento.ink,
          fontFamily: selected ? fontFamilies.bodyStrong : fontFamilies.bodyMedium,
        }}
        variant="caption"
      >
        {label}
      </AppText>
    </Pressable>
  );
}

function CategoryChip({
  label,
  onPress,
  selected,
  tone,
}: {
  label: string;
  onPress: () => void;
  selected: boolean;
  tone: ReturnType<typeof categoryTone>;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const colors = bentoToneColors(bento, tone);
  const foreground = selected ? bento.blueInk : colors.foreground;
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.option,
        {
          backgroundColor: selected ? bento.blue : colors.background,
          borderColor: selected ? bento.blue : "transparent",
          borderRadius: radii.pill,
          borderWidth: borders.emphasis,
          gap: spacing.xs,
          minHeight: sizes.touchTarget,
          opacity: pressed ? interaction.pressedOpacity : 1,
          paddingHorizontal: spacing.md,
        },
      ]}
    >
      {selected ? (
        <Icon color={bento.blueInk} size={scale(sizes.icon.xs)} source="check" />
      ) : (
        <Icon color={foreground} size={scale(sizes.icon.sm)} source="folder-outline" />
      )}
      <AppText
        style={{
          color: foreground,
          fontFamily: selected ? fontFamilies.bodyStrong : fontFamilies.bodyMedium,
        }}
        variant="caption"
      >
        {label}
      </AppText>
    </Pressable>
  );
}

/** The filter sheet: App, Category and Date, with Reason only on Needs you. */
export function BentoFilterSheet({
  appOptions,
  categoryOptions,
  filter,
  icons,
  list,
  onApply,
  onClose,
}: BentoFilterSheetProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [draft, setDraft] = useState<BentoFilterState>({ ...filter });
  const listLabel = BENTO_LISTS.find((entry) => entry.key === list)?.label ?? "Inbox";
  const activeDate: BentoDatePreset = draft.date ?? "any";

  const toggleApp = (option: BentoAppOption) => {
    setDraft((current) => {
      const selected =
        (option.sourceKind !== undefined && current.sourceKind === option.sourceKind) ||
        (option.applicationId !== undefined && current.applicationId === option.applicationId);
      if (selected) {
        const next = { ...current };
        delete next.applicationId;
        delete next.sourceKind;
        return next;
      }
      const next = { ...current };
      delete next.applicationId;
      delete next.sourceKind;
      if (option.sourceKind !== undefined) next.sourceKind = option.sourceKind;
      if (option.applicationId !== undefined) next.applicationId = option.applicationId;
      return next;
    });
  };

  const toggleCategory = (categoryId: string) => {
    setDraft((current) => {
      const next = { ...current };
      if (next.categoryId === categoryId) delete next.categoryId;
      else next.categoryId = categoryId;
      return next;
    });
  };

  const selectDate = (preset: BentoDatePreset) => {
    setDraft((current) => {
      const next = { ...current };
      if (preset === "any" || next.date === preset) delete next.date;
      else next.date = preset;
      return next;
    });
  };

  const toggleReason = (reason: ArchiveReason) => {
    setDraft((current) => {
      const next = { ...current };
      if (next.reason === reason) delete next.reason;
      else next.reason = reason;
      return next;
    });
  };

  const submit = () => {
    const next = { ...draft };
    if (list !== "needs-you") delete next.reason;
    onApply(next);
  };

  return (
    <Modal animationType="slide" onRequestClose={onClose} transparent visible>
      <View style={styles.modalRoot}>
        <Pressable
          accessible={false}
          onPress={onClose}
          style={[StyleSheet.absoluteFill, { backgroundColor: bento.scrim }]}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderTopLeftRadius: radii.xl,
              borderTopRightRadius: radii.xl,
              borderWidth: borders.hairline,
              maxHeight: height * SHEET_HEIGHT_RATIO,
              paddingBottom: Math.max(insets.bottom, spacing.lg),
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.md,
            },
          ]}
        >
          <View style={[styles.sheetHead, { gap: spacing.sm }]}>
            <View style={{ flex: 1, gap: spacing.xxs }}>
              <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="heading">
                Filter
              </AppText>
              <AppText style={{ color: bento.muted }} variant="caption">
                {`${listLabel} list`}
              </AppText>
            </View>
            <Pressable
              accessibilityLabel="Close filter"
              accessibilityRole="button"
              onPress={onClose}
              style={({ pressed }) => [
                styles.close,
                {
                  backgroundColor: bento.surfaceSoft,
                  borderRadius: radii.lg,
                  height: sizes.touchTarget,
                  opacity: pressed ? interaction.pressedOpacity : 1,
                  width: sizes.touchTarget,
                },
              ]}
            >
              <Icon color={bento.ink} size={scale(sizes.icon.md)} source="close" />
            </Pressable>
          </View>

          <ScrollView
            contentContainerStyle={{ gap: spacing.md, paddingTop: spacing.md }}
            keyboardShouldPersistTaps="handled"
            style={{ flexShrink: 1 }}
          >
            {appOptions.length === 0 ? null : (
              <View style={{ gap: spacing.xs }}>
                <AppText style={{ color: bento.ink }} variant="label">
                  App
                </AppText>
                <View style={[styles.options, { gap: spacing.xs }]}>
                  {appOptions.map((option) => {
                    const selected =
                      (option.sourceKind !== undefined && draft.sourceKind === option.sourceKind) ||
                      (option.applicationId !== undefined &&
                        draft.applicationId === option.applicationId);
                    return (
                      <OptionChip
                        key={option.key}
                        label={option.label}
                        onPress={() => toggleApp(option)}
                        selected={selected}
                      >
                        <BentoAppIcon
                          compact
                          icons={icons}
                          identity={{
                            key: option.key,
                            name: option.label,
                            packageName: option.packageName,
                            isSms: option.isSms,
                            letter: option.letter,
                            tone: option.tone,
                          }}
                          size={scale(sizes.icon.lg)}
                        />
                      </OptionChip>
                    );
                  })}
                </View>
              </View>
            )}

            {categoryOptions.length === 0 ? null : (
              <View style={{ gap: spacing.xs }}>
                <AppText style={{ color: bento.ink }} variant="label">
                  Category
                </AppText>
                <View style={[styles.options, { gap: spacing.xs }]}>
                  {categoryOptions.map((category) => (
                    <CategoryChip
                      key={category.id}
                      label={category.label}
                      onPress={() => toggleCategory(category.id)}
                      selected={draft.categoryId === category.id}
                      tone={categoryTone({ name: category.label, slug: category.slug })}
                    />
                  ))}
                </View>
              </View>
            )}

            <View style={{ gap: spacing.xs }}>
              <AppText style={{ color: bento.ink }} variant="label">
                Date
              </AppText>
              <View style={[styles.options, { gap: spacing.xs }]}>
                {BENTO_DATE_PRESETS.map((preset) => (
                  <OptionChip
                    key={preset.key}
                    label={preset.label}
                    onPress={() => selectDate(preset.key)}
                    selected={activeDate === preset.key}
                  />
                ))}
              </View>
            </View>

            {list === "needs-you" ? (
              <View style={{ gap: spacing.xs }}>
                <AppText style={{ color: bento.ink }} variant="label">
                  Reason
                </AppText>
                <View style={[styles.options, { gap: spacing.xs }]}>
                  {(["has-date", "unsure"] as const).map((reason) => (
                    <OptionChip
                      key={reason}
                      label={reasonFilterLabel(reason)}
                      onPress={() => toggleReason(reason)}
                      selected={draft.reason === reason}
                    />
                  ))}
                </View>
              </View>
            ) : null}
          </ScrollView>

          <View style={[styles.actions, { gap: spacing.sm, paddingTop: spacing.md }]}>
            <BentoButton flex label="Clear" onPress={() => setDraft({})} tone="ghost" />
            <BentoButton flex label="Apply" onPress={submit} tone="blue" />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row" },
  close: { alignItems: "center", justifyContent: "center" },
  modalRoot: { flex: 1, justifyContent: "flex-end" },
  option: { alignItems: "center", flexDirection: "row" },
  options: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  sheet: { position: "relative", width: "100%" },
  sheetHead: { alignItems: "center", flexDirection: "row" },
});
