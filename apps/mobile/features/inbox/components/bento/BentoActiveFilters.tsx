import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

import type { BentoActiveFilter, BentoFilterKey } from "../../models/archiveInboxPresentation";
import { useBentoScale } from "./bentoScale";

/** Applied filters as removable chips, plus one Clear all for the whole set. */
export function BentoActiveFilters({
  filters,
  onClearAll,
  onRemove,
}: {
  filters: readonly BentoActiveFilter[];
  onClearAll: () => void;
  onRemove: (key: BentoFilterKey) => void;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  if (filters.length === 0) return null;
  return (
    <View style={[styles.row, { gap: spacing.xs }]}>
      {filters.map((filter) => (
        <Pressable
          accessibilityLabel={`Remove ${filter.label} filter`}
          accessibilityRole="button"
          key={filter.key}
          onPress={() => onRemove(filter.key)}
          style={({ pressed }) => [
            styles.chip,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderRadius: radii.pill,
              borderWidth: borders.hairline,
              gap: spacing.xs,
              minHeight: sizes.touchTarget,
              opacity: pressed ? interaction.pressedOpacity : 1,
              paddingHorizontal: spacing.sm,
            },
          ]}
        >
          <AppText style={{ color: bento.ink }} variant="label">
            {filter.label}
          </AppText>
          <Icon color={bento.muted} size={scale(sizes.icon.sm)} source="close" />
        </Pressable>
      ))}
      <Pressable
        accessibilityRole="button"
        onPress={onClearAll}
        style={[styles.clear, { minHeight: sizes.touchTarget, paddingHorizontal: spacing.xs }]}
      >
        <AppText style={{ color: bento.blue }} variant="label">
          Clear all
        </AppText>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: { alignItems: "center", flexDirection: "row" },
  clear: { alignItems: "center", justifyContent: "center" },
  row: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
});
