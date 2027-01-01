import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

type BentoTodayHeaderProps = {
  dateLabel: string;
  onOpenActivity: () => void;
};

/** The Lagoon Today header: the day, the title, and the Activity ledger button. */
export function BentoTodayHeader({ dateLabel, onOpenActivity }: BentoTodayHeaderProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      style={[
        styles.top,
        { gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
      ]}
    >
      <View style={styles.titles}>
        <AppText
          style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
          variant="caption"
        >
          {dateLabel}
        </AppText>
        <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="display">
          Today
        </AppText>
      </View>
      <Pressable
        accessibilityHint="Shows what Relay did with your messages"
        accessibilityLabel="Open the activity ledger"
        accessibilityRole="button"
        onPress={onOpenActivity}
        style={({ pressed }) => [
          styles.square,
          {
            backgroundColor: bento.ink,
            borderColor: bento.ink,
            borderRadius: radii.lg,
            borderWidth: borders.hairline,
            height: sizes.touchTarget,
            opacity: pressed ? interaction.pressedOpacity : 1,
            width: sizes.touchTarget,
          },
        ]}
      >
        <Icon color={bento.onInk} size={scale(sizes.icon.md)} source="clock-outline" />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  square: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
  titles: { flexShrink: 1 },
  top: {
    alignItems: "flex-start",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    width: "100%",
  },
});
