import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

import type { BentoCategorySummary } from "../../models/archiveInboxPresentation";
import { bentoToneColors } from "./bentoColors";
import { useBentoScale } from "./bentoScale";

/** One category in the Categories list: colored folder tile, name, and how many messages filed. */
export function BentoCategoryRow({
  onPress,
  summary,
}: {
  onPress: () => void;
  summary: BentoCategorySummary;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const tone = bentoToneColors(bento, summary.tone);
  return (
    <Pressable
      accessibilityLabel={`${summary.name}. ${summary.subtitle}`}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.md,
          opacity: pressed ? interaction.pressedOpacity : 1,
          padding: spacing.md,
        },
      ]}
    >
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
      <View style={[styles.copy, { gap: spacing.xxs }]}>
        <AppText style={{ color: bento.ink }} variant="label">
          {summary.name}
        </AppText>
        <AppText style={{ color: bento.muted }} variant="caption">
          {summary.subtitle}
        </AppText>
      </View>
      <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { alignItems: "center", flexDirection: "row" },
  copy: { flex: 1, minWidth: 0 },
});
