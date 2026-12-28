import { Pressable, StyleSheet } from "react-native";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

type BentoButtonProps = {
  accessibilityLabel?: string | undefined;
  disabled?: boolean;
  label: string;
  onPress: () => void;
  tone?: "primary" | "blue" | "ghost";
  flex?: boolean;
};

/** Bento's solid pill control: ink by default, blue for Apply, ghost for Clear. */
export function BentoButton({
  accessibilityLabel,
  disabled = false,
  flex = false,
  label,
  onPress,
  tone = "primary",
}: BentoButtonProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const palette =
    tone === "blue"
      ? { background: bento.blue, foreground: bento.blueInk, border: bento.blue }
      : tone === "ghost"
        ? { background: "transparent", foreground: bento.ink, border: bento.line }
        : { background: bento.ink, foreground: bento.onInk, border: bento.ink };
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        flex ? styles.flex : undefined,
        {
          backgroundColor: palette.background,
          borderColor: palette.border,
          borderRadius: radii.pill,
          borderWidth: borders.hairline,
          minHeight: sizes.touchTarget,
          opacity: disabled
            ? interaction.disabledOpacity
            : pressed
              ? interaction.pressedOpacity
              : 1,
          paddingHorizontal: spacing.lg,
          paddingVertical: spacing.sm,
        },
      ]}
    >
      <AppText style={{ color: palette.foreground }} variant="label">
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { alignItems: "center", justifyContent: "center" },
  flex: { flex: 1 },
});
