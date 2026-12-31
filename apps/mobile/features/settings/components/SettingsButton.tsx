import { ActivityIndicator, Pressable, StyleSheet } from "react-native";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme } from "@/theme";

type SettingsButtonTone = "primary" | "ghost" | "danger";

type SettingsButtonProps = {
  accessibilityLabel?: string | undefined;
  disabled?: boolean;
  flex?: boolean;
  label: string;
  loading?: boolean;
  onPress: () => void;
  tone?: SettingsButtonTone;
};

/** A Lagoon pill button for Settings, dialogs and retries. */
export function SettingsButton({
  accessibilityLabel,
  disabled = false,
  flex = false,
  label,
  loading = false,
  onPress,
  tone = "primary",
}: SettingsButtonProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const palette =
    tone === "danger"
      ? { background: bento.coral, foreground: bento.coralInk, border: bento.coral }
      : tone === "ghost"
        ? { background: "transparent", foreground: bento.ink, border: bento.line }
        : { background: bento.ink, foreground: bento.onInk, border: bento.ink };
  const inactive = disabled || loading;
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ busy: loading, disabled: inactive }}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        flex ? styles.flex : undefined,
        {
          backgroundColor: palette.background,
          borderColor: palette.border,
          borderRadius: radii.pill,
          borderWidth: borders.hairline,
          minHeight: scale(sizes.touchTarget),
          opacity: inactive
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
      ) : (
        <AppText style={{ color: palette.foreground, textAlign: "center" }} variant="label">
          {label}
        </AppText>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { alignItems: "center", justifyContent: "center" },
  flex: { flex: 1 },
});
