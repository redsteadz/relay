import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

type BentoFieldProps = {
  autoCapitalize?: "none" | undefined;
  error?: string | undefined;
  hint?: string | undefined;
  label: string;
  maxLength?: number | undefined;
  multiline?: boolean | undefined;
  onChangeText: (value: string) => void;
  placeholder: string;
  secureTextEntry?: boolean | undefined;
  value: string;
};

/** A Lagoon-labelled text field with its own validation line. */
export function BentoField({
  autoCapitalize,
  error,
  hint,
  label,
  maxLength,
  multiline = false,
  onChangeText,
  placeholder,
  secureTextEntry,
  value,
}: BentoFieldProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing, typography } = theme.relay;
  const scale = useBentoScale();
  return (
    <View style={{ gap: spacing.xs }}>
      <AppText
        style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
        variant="caption"
      >
        {label}
      </AppText>
      <TextInput
        accessibilityLabel={label}
        autoCapitalize={autoCapitalize}
        autoCorrect={autoCapitalize === "none" ? false : undefined}
        maxLength={maxLength}
        multiline={multiline}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={bento.muted}
        secureTextEntry={secureTextEntry}
        selectionColor={bento.blue}
        style={[
          styles.input,
          {
            ...typography.body,
            backgroundColor: bento.surface,
            borderColor: error === undefined ? bento.line : theme.relay.colors.danger,
            borderRadius: radii.lg,
            borderWidth: borders.hairline,
            color: bento.ink,
            fontFamily: fontFamilies.bodyMedium,
            minHeight: scale(multiline ? 116 : sizes.touchTarget + spacing.xxs),
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
            textAlignVertical: multiline ? "top" : "center",
          },
        ]}
        value={value}
      />
      {error === undefined ? null : (
        <AppText
          accessibilityLiveRegion="assertive"
          style={{ color: theme.relay.colors.danger }}
          variant="caption"
        >
          {error}
        </AppText>
      )}
      {hint === undefined ? null : (
        <AppText style={{ color: bento.muted }} variant="caption">
          {hint}
        </AppText>
      )}
    </View>
  );
}

/** A selectable Lagoon pill for categories and similar single-choice controls. */
export function BentoChoiceChip({
  accessibilityHint,
  label,
  onPress,
  selected,
}: {
  accessibilityHint?: string | undefined;
  label: string;
  onPress: () => void;
  selected: boolean;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        {
          backgroundColor: selected ? bento.blue : bento.surface,
          borderColor: selected ? bento.blue : bento.line,
          borderRadius: radii.pill,
          borderWidth: borders.hairline,
          minHeight: scale(sizes.touchTarget),
          opacity: pressed ? interaction.pressedOpacity : 1,
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.xs,
        },
      ]}
    >
      <AppText
        style={{
          color: selected ? bento.blueInk : bento.ink,
          fontFamily: fontFamilies.bodyStrong,
          textAlign: "center",
        }}
        variant="caption"
      >
        {label}
      </AppText>
    </Pressable>
  );
}

/** A short explanatory or error card in Lagoon colours, for model and save failures. */
export function BentoRuleNotice({
  message,
  title,
  tone = "coral",
}: {
  message: string;
  title?: string | undefined;
  tone?: "butter" | "coral" | "mint";
}) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  const background = tone === "coral" ? bento.coral : tone === "mint" ? bento.mint : bento.butter;
  const ink = tone === "coral" ? bento.coralInk : tone === "mint" ? bento.mintInk : bento.butterInk;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        backgroundColor: background,
        borderRadius: radii.lg,
        gap: spacing.xxs,
        padding: spacing.md,
      }}
    >
      {title === undefined ? null : (
        <AppText style={{ color: ink, fontFamily: fontFamilies.bodyStrong }} variant="caption">
          {title}
        </AppText>
      )}
      <AppText style={{ color: ink }} variant="body">
        {message}
      </AppText>
    </View>
  );
}

/** Lagoon top bar for the rule editor: a back square and the screen title. */
export function BentoRuleTopBar({ onBack, title }: { onBack: () => void; title: string }) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View style={[styles.bar, { gap: spacing.sm }]}>
      <Pressable
        accessibilityLabel="Go back"
        accessibilityRole="button"
        onPress={onBack}
        style={({ pressed }) => [
          styles.back,
          {
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.lg,
            borderWidth: borders.hairline,
            height: sizes.touchTarget,
            opacity: pressed ? interaction.pressedOpacity : 1,
            width: sizes.touchTarget,
          },
        ]}
      >
        <Icon color={bento.ink} size={scale(sizes.icon.md)} source="chevron-left" />
      </Pressable>
      <AppText
        accessibilityRole="header"
        style={[styles.title, { color: bento.ink }]}
        variant="display"
      >
        {title}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  back: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
  bar: { alignItems: "center", flexDirection: "row", width: "100%" },
  chip: { alignItems: "center", justifyContent: "center" },
  input: { width: "100%" },
  title: { flex: 1, minWidth: 0 },
});
