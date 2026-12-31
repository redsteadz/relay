import { Pressable, StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme, useThemePreference, type ThemePreference } from "@/theme";

const choices: readonly { label: string; value: ThemePreference }[] = [
  { label: "System", value: "system" },
  { label: "Light", value: "light" },
  { label: "Dark", value: "dark" },
];

/** Appearance as one row of three: System, Light or Dark, selected in Lagoon blue. */
export function SettingsAppearanceCard() {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { preference, setPreference } = useThemePreference();
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.sm,
          padding: spacing.lg,
        },
      ]}
    >
      <AppText style={{ color: bento.ink }} variant="label">
        Appearance
      </AppText>
      <View accessibilityRole="radiogroup" style={[styles.row, { gap: spacing.sm }]}>
        {choices.map((choice) => {
          const selected = preference === choice.value;
          return (
            <Pressable
              accessibilityLabel={`${choice.label} theme`}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              key={choice.value}
              onPress={() => setPreference(choice.value)}
              style={({ pressed }) => [
                styles.option,
                {
                  backgroundColor: selected ? bento.blue : bento.surface,
                  borderColor: selected ? bento.blue : bento.line,
                  borderRadius: radii.lg,
                  borderWidth: borders.hairline,
                  minHeight: scale(sizes.touchTarget),
                  opacity: pressed ? interaction.pressedOpacity : 1,
                  paddingHorizontal: spacing.sm,
                  paddingVertical: spacing.sm,
                },
              ]}
            >
              <AppText
                style={{
                  color: selected ? bento.blueInk : bento.ink,
                  textAlign: "center",
                }}
                variant="label"
              >
                {choice.label}
              </AppText>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { width: "100%" },
  option: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
    minWidth: 0,
  },
  row: { flexDirection: "row", flexWrap: "wrap" },
});
