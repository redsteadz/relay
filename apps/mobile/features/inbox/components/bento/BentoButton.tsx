import { ActivityIndicator, Pressable, StyleSheet } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

import { useBentoScale } from "./bentoScale";

type BentoButtonProps = {
  accessibilityHint?: string | undefined;
  accessibilityLabel?: string;
  disabled?: boolean;
  flex?: boolean;
  fullWidth?: boolean;
  icon?: string;
  label: string;
  large?: boolean;
  loading?: boolean;
  onPress: () => void;
  tone?: "primary" | "blue" | "ghost" | "coral";
};

/** Bento's solid pill control: ink by default, blue for Apply, coral for destructive confirms. */
export function BentoButton({
  accessibilityHint,
  accessibilityLabel,
  disabled = false,
  flex = false,
  fullWidth = false,
  icon,
  label,
  large = false,
  loading = false,
  onPress,
  tone = "primary",
}: BentoButtonProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const palette =
    tone === "blue"
      ? { background: bento.blue, foreground: bento.blueInk, border: bento.blue }
      : tone === "coral"
        ? { background: bento.coral, foreground: bento.coralInk, border: bento.coral }
        : tone === "ghost"
          ? { background: "transparent", foreground: bento.ink, border: bento.line }
          : { background: bento.ink, foreground: bento.onInk, border: bento.ink };
  const inactive = disabled || loading;
  return (
    <Pressable
      {...(accessibilityHint === undefined ? {} : { accessibilityHint })}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ busy: loading, disabled: inactive }}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        flex ? styles.flex : undefined,
        fullWidth ? styles.fullWidth : undefined,
        {
          backgroundColor: palette.background,
          borderColor: palette.border,
          borderRadius: radii.pill,
          borderWidth: borders.hairline,
          gap: spacing.xs,
          minHeight: large ? scale(sizes.touchTarget + spacing.xs) : sizes.touchTarget,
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
      {loading ? (
        <ActivityIndicator color={palette.foreground} size="small" />
      ) : icon === undefined ? null : (
        <Icon color={palette.foreground} size={scale(sizes.icon.sm)} source={icon} />
      )}
      <AppText style={{ color: palette.foreground }} variant="label">
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "center",
  },
  flex: { flex: 1 },
  fullWidth: { alignSelf: "stretch" },
});
