import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { fontFamilies, useRelayTheme } from "@/theme";

import { BENTO_LISTS, type BentoInboxList } from "../../models/archiveInboxPresentation";
import { bentoToneColors, type BentoColorTone } from "./bentoColors";
import { useBentoScale } from "./bentoScale";

const LIST_TONES: Record<BentoInboxList, BentoColorTone> = {
  all: "neutral",
  "needs-you": "coral",
  quiet: "mint",
  categories: "sky",
};

/** Four lists on one line; wraps at large text sizes. Selected adds an ink ring, bold label and check. */
export function BentoListTabs({
  onSelect,
  selected,
}: {
  onSelect: (list: BentoInboxList) => void;
  selected: BentoInboxList;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View accessibilityRole="tablist" style={[styles.row, { gap: spacing.xxs }]}>
      {BENTO_LISTS.map((list) => {
        const active = list.key === selected;
        const colors =
          list.key === "all" && active
            ? { background: bento.ink, foreground: bento.onInk }
            : bentoToneColors(bento, LIST_TONES[list.key]);
        return (
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            hitSlop={spacing.xs}
            key={list.key}
            onPress={() => onSelect(list.key)}
            style={({ pressed }) => [
              styles.chip,
              {
                backgroundColor: colors.background,
                borderColor: active ? bento.ink : "transparent",
                borderRadius: radii.pill,
                borderWidth: borders.emphasis,
                gap: spacing.xxs,
                minHeight: sizes.touchTarget,
                opacity: pressed ? interaction.pressedOpacity : 1,
                paddingHorizontal: spacing.sm,
              },
            ]}
          >
            {active ? (
              <Icon color={colors.foreground} size={scale(sizes.icon.xs)} source="check" />
            ) : null}
            <AppText
              style={{
                color: colors.foreground,
                fontFamily: active ? fontFamilies.bodyStrong : fontFamilies.bodyMedium,
              }}
              variant="caption"
            >
              {list.label}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  chip: { alignItems: "center", flexDirection: "row", justifyContent: "center", flexShrink: 0 },
  row: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
});
