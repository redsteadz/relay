import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme } from "@/theme";

type BentoCategoryTopBarProps = {
  disabled?: boolean | undefined;
  onBack: () => void;
  right?: ReactNode;
  title?: string | undefined;
};

/** Lagoon top bar: a square back control, an optional inline title, and an optional trailing action. */
export function BentoCategoryTopBar({
  disabled = false,
  onBack,
  right,
  title,
}: BentoCategoryTopBarProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View style={[styles.row, { gap: spacing.sm }]}>
      <Pressable
        accessibilityLabel="Go back"
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onBack}
        style={({ pressed }) => [
          styles.square,
          {
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.lg,
            borderWidth: borders.hairline,
            height: sizes.touchTarget,
            opacity: disabled
              ? interaction.disabledOpacity
              : pressed
                ? interaction.pressedOpacity
                : 1,
            width: sizes.touchTarget,
          },
        ]}
      >
        <Icon color={bento.ink} size={scale(sizes.icon.md)} source="chevron-left" />
      </Pressable>
      {title === undefined ? (
        <View style={styles.grow} />
      ) : (
        <AppText
          accessibilityRole="header"
          style={[styles.title, { color: bento.ink }]}
          variant="display"
        >
          {title}
        </AppText>
      )}
      {right}
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1 },
  row: { alignItems: "center", flexDirection: "row", width: "100%" },
  square: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
  title: { flex: 1, minWidth: 0 },
});
