import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { bentoToneColors } from "@/features/inbox/components/bento/bentoColors";
import { BentoSheet } from "@/features/inbox/components/bento/BentoSheet";
import { BentoSheetHeader } from "@/features/inbox/components/bento/BentoSheetHeader";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { categoryTone } from "@/features/inbox/models/archiveInboxPresentation";
import { fontFamilies, useRelayTheme } from "@/theme";

export type RuleCategoryOption = {
  archived: boolean;
  id: string;
  name: string;
};

type RuleCategoriesSheetProps = {
  allowNoCategory: boolean;
  categories: readonly RuleCategoryOption[];
  error: boolean;
  loading: boolean;
  onDismiss: () => void;
  onRetry: () => void;
  onSelect: (categoryId: string | undefined) => void;
  selectedId: string | undefined;
  visible: boolean;
};

/** The filing-target bottom sheet: a folder tile, a name and a tick on the chosen category. */
export function RuleCategoriesSheet({
  allowNoCategory,
  categories,
  error,
  loading,
  onDismiss,
  onRetry,
  onSelect,
  selectedId,
  visible,
}: RuleCategoriesSheetProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();

  function renderRow(id: string | undefined, name: string, archived: boolean) {
    const on = selectedId === id;
    const tone = bentoToneColors(bento, id === undefined ? "neutral" : categoryTone({ name }));
    return (
      <Pressable
        accessibilityLabel={archived ? `${name}, archived` : name}
        accessibilityRole="button"
        accessibilityState={{ selected: on }}
        key={id ?? "none"}
        onPress={() => {
          onSelect(id);
          onDismiss();
        }}
        style={({ pressed }) => [
          styles.option,
          {
            backgroundColor: on ? bento.surfaceSoft : bento.surface,
            borderColor: on ? bento.blue : bento.line,
            borderRadius: radii.lg,
            borderWidth: borders.hairline,
            gap: spacing.sm,
            minHeight: sizes.touchTarget + spacing.sm,
            opacity: pressed ? interaction.pressedOpacity : 1,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
          },
        ]}
      >
        <View
          style={[
            styles.tile,
            {
              backgroundColor: tone.background,
              borderRadius: radii.md,
              height: scale(30),
              width: scale(30),
            },
          ]}
        >
          <Icon
            color={tone.foreground}
            size={scale(sizes.icon.sm)}
            source={id === undefined ? "folder-remove-outline" : "folder-outline"}
          />
        </View>
        <AppText
          style={{ color: bento.ink, flex: 1, fontFamily: fontFamilies.bodyStrong }}
          variant="label"
        >
          {archived ? `${name} (archived)` : name}
        </AppText>
        {on ? (
          <View
            style={[
              styles.check,
              {
                backgroundColor: bento.blue,
                borderRadius: radii.pill,
                height: scale(sizes.icon.md + spacing.xxs),
                width: scale(sizes.icon.md + spacing.xxs),
              },
            ]}
          >
            <Icon color={bento.blueInk} size={scale(13)} source="check" />
          </View>
        ) : null}
      </Pressable>
    );
  }

  return (
    <BentoSheet accessibilityLabel="Categories" onDismiss={onDismiss} visible={visible}>
      <BentoSheetHeader onClose={onDismiss} title="Categories" />
      {loading ? (
        <AppText
          style={{ color: bento.muted, paddingVertical: spacing.lg, textAlign: "center" }}
          variant="caption"
        >
          Loading categories…
        </AppText>
      ) : error ? (
        <View style={[styles.center, { gap: spacing.sm, padding: spacing.xl }]}>
          <AppText style={{ color: bento.ink }} variant="label">
            Could not load categories
          </AppText>
          <Pressable accessibilityRole="button" onPress={onRetry}>
            <AppText style={{ color: bento.blue }} variant="label">
              Try again
            </AppText>
          </Pressable>
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ gap: spacing.xs + 2, paddingBottom: spacing.sm }}>
          {allowNoCategory ? renderRow(undefined, "No category", false) : null}
          {categories.map((category) => renderRow(category.id, category.name, category.archived))}
        </ScrollView>
      )}
    </BentoSheet>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center" },
  check: { alignItems: "center", justifyContent: "center" },
  option: { alignItems: "center", flexDirection: "row" },
  tile: { alignItems: "center", justifyContent: "center" },
});
