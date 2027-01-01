import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

import { useBentoScale } from "./bentoScale";

type BentoTextFieldProps = {
  autoCapitalize?: "none" | "sentences" | undefined;
  autoCorrect?: boolean | undefined;
  autoFocus?: boolean | undefined;
  error?: string | undefined;
  label: string;
  maxLength?: number | undefined;
  multiline?: boolean | undefined;
  onChangeText: (value: string) => void;
  onToggleSecure?: (() => void) | undefined;
  onSubmitEditing?: (() => void) | undefined;
  placeholder?: string | undefined;
  returnKeyType?: "done" | "go" | "next" | undefined;
  secureTextEntry?: boolean | undefined;
  value: string;
};

/** A Lagoon text field with its label above and its error line underneath. */
export function BentoTextField({
  autoCapitalize,
  autoCorrect,
  autoFocus,
  error,
  label,
  maxLength,
  multiline = false,
  onChangeText,
  onToggleSecure,
  onSubmitEditing,
  placeholder,
  returnKeyType,
  secureTextEntry = false,
  value,
}: BentoTextFieldProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing, typography } = theme.relay;
  const scale = useBentoScale();
  const borderColor = error === undefined ? bento.line : bento.coral;
  return (
    <View style={{ gap: spacing.xs }}>
      <AppText style={{ color: bento.muted }} variant="caption">
        {label}
      </AppText>
      <View style={styles.wrap}>
        <TextInput
          accessibilityLabel={label}
          autoCapitalize={autoCapitalize}
          autoCorrect={autoCorrect}
          autoFocus={autoFocus}
          maxLength={maxLength}
          multiline={multiline}
          onChangeText={onChangeText}
          onSubmitEditing={onSubmitEditing}
          placeholder={placeholder}
          placeholderTextColor={bento.muted}
          returnKeyType={returnKeyType}
          secureTextEntry={secureTextEntry}
          selectionColor={bento.blue}
          style={[
            styles.input,
            {
              ...typography.body,
              backgroundColor: bento.surface,
              borderColor,
              borderRadius: radii.lg,
              borderWidth: borders.hairline,
              color: bento.ink,
              minHeight: scale(multiline ? 104 : sizes.touchTarget + spacing.xxs),
              paddingHorizontal: spacing.md,
              paddingRight: onToggleSecure === undefined ? spacing.md : 54,
              paddingVertical: spacing.sm,
              textAlignVertical: multiline ? "top" : "center",
            },
          ]}
          value={value}
        />
        {onToggleSecure === undefined ? null : (
          <Pressable
            accessibilityLabel={secureTextEntry ? "Show key" : "Hide key"}
            accessibilityRole="button"
            onPress={onToggleSecure}
            style={[styles.eye, { height: sizes.touchTarget, width: sizes.touchTarget }]}
          >
            <Icon
              color={bento.muted}
              size={scale(sizes.icon.md)}
              source={secureTextEntry ? "eye" : "eye-off"}
            />
          </Pressable>
        )}
      </View>
      {error === undefined ? null : (
        <View
          accessibilityLiveRegion="assertive"
          style={[
            styles.errorLine,
            {
              backgroundColor: bento.coral,
              borderRadius: radii.md,
              gap: spacing.xs,
              paddingHorizontal: spacing.sm,
              paddingVertical: spacing.xs,
            },
          ]}
        >
          <Icon color={bento.coralInk} size={scale(sizes.icon.sm)} source="alert-outline" />
          <AppText style={{ color: bento.coralInk, flex: 1 }} variant="caption">
            {error}
          </AppText>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  errorLine: { alignItems: "center", flexDirection: "row" },
  eye: { alignItems: "center", justifyContent: "center", position: "absolute", right: 2, top: 3 },
  input: { width: "100%" },
  wrap: { position: "relative", width: "100%" },
});
