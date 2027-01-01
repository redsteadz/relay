import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

type BentoSheetHeaderProps = {
  onBack?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  title: string;
};

/** Sheet title row with the same 48dp square buttons used across Lagoon. */
export function BentoSheetHeader({ onBack, onClose, title }: BentoSheetHeaderProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  return (
    <View
      style={[styles.head, { gap: spacing.sm, minHeight: sizes.compactTouchTarget + spacing.xs }]}
    >
      {onBack === undefined ? null : (
        <Pressable
          accessibilityLabel="Back"
          accessibilityRole="button"
          onPress={onBack}
          style={({ pressed }) => [
            styles.square,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderRadius: radii.lg,
              borderWidth: borders.hairline,
              height: sizes.compactTouchTarget + spacing.xxs,
              opacity: pressed ? interaction.pressedOpacity : 1,
              width: sizes.compactTouchTarget + spacing.xxs,
            },
          ]}
        >
          <Icon color={bento.ink} size={sizes.icon.md} source="chevron-left" />
        </Pressable>
      )}
      <AppText
        accessibilityRole="header"
        numberOfLines={1}
        style={[styles.title, { color: bento.ink }]}
        variant="heading"
      >
        {title}
      </AppText>
      {onClose === undefined ? null : (
        <Pressable
          accessibilityLabel="Close"
          accessibilityRole="button"
          onPress={onClose}
          style={({ pressed }) => [
            styles.square,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderRadius: radii.lg,
              borderWidth: borders.hairline,
              height: sizes.compactTouchTarget + spacing.xxs,
              opacity: pressed ? interaction.pressedOpacity : 1,
              width: sizes.compactTouchTarget + spacing.xxs,
            },
          ]}
        >
          <Icon color={bento.ink} size={sizes.icon.md} source="close" />
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  head: { alignItems: "center", flexDirection: "row", width: "100%" },
  square: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
  title: { flex: 1, minWidth: 0 },
});
