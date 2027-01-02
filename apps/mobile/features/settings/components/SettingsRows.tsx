import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { Icon, Switch } from "react-native-paper";

import { AppText } from "@/components/ui";
import {
  bentoToneColors,
  type BentoColorTone,
} from "@/features/inbox/components/bento/bentoColors";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

/** The Lagoon surface card the Settings rows live in: white or dark blue, rounded, hairline edge. */
export function SettingsCard({
  children,
  style,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useRelayTheme();
  const { bento, borders, radii } = theme.relay;
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function SettingsDivider() {
  const theme = useRelayTheme();
  const { bento, borders } = theme.relay;
  return <View style={{ backgroundColor: bento.line, height: borders.hairline, width: "100%" }} />;
}

function RowIcon({ icon }: { icon: string }) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const tile = scale(sizes.bentoTile + spacing.xxs);
  return (
    <View
      style={[
        styles.tile,
        {
          backgroundColor: bento.surfaceSoft,
          borderRadius: radii.md,
          height: tile,
          width: tile,
        },
      ]}
    >
      <Icon color={bento.ink} size={scale(sizes.icon.md)} source={icon} />
    </View>
  );
}

function RowText({ subtitle, title }: { subtitle?: string | undefined; title: string }) {
  const theme = useRelayTheme();
  const { bento } = theme.relay;
  return (
    <View style={styles.text}>
      <AppText style={{ color: bento.ink }} variant="label">
        {title}
      </AppText>
      {subtitle === undefined || subtitle.length === 0 ? null : (
        <AppText style={{ color: bento.muted }} variant="caption">
          {subtitle}
        </AppText>
      )}
    </View>
  );
}

export type SettingsTagTone = BentoColorTone;

export function SettingsTag({ label, tone }: { label: string; tone: SettingsTagTone }) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  const colors = bentoToneColors(bento, tone);
  return (
    <View
      style={[
        styles.tag,
        {
          backgroundColor: colors.background,
          borderRadius: radii.pill,
          paddingHorizontal: spacing.sm,
          paddingVertical: spacing.xxs,
        },
      ]}
    >
      <AppText
        style={{ color: colors.foreground, fontFamily: fontFamilies.bodyStrong }}
        variant="caption"
      >
        {label}
      </AppText>
    </View>
  );
}

type SettingsPressRowProps = {
  accessibilityLabel: string;
  accessibilityHint?: string | undefined;
  disabled?: boolean;
  icon: string;
  onPress: () => void;
  subtitle?: string | undefined;
  tag?: { label: string; tone: SettingsTagTone };
  title: string;
};

/** A whole-row target: icon, title, optional count or state, and a way in. */
export function SettingsPressRow({
  accessibilityHint,
  accessibilityLabel,
  disabled = false,
  icon,
  onPress,
  subtitle,
  tag,
  title,
}: SettingsPressRowProps) {
  const theme = useRelayTheme();
  const { bento, interaction, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          gap: spacing.md,
          minHeight: scale(sizes.touchTarget + spacing.lg),
          opacity: disabled
            ? interaction.disabledOpacity
            : pressed
              ? interaction.pressedOpacity
              : 1,
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.sm,
        },
      ]}
    >
      <RowIcon icon={icon} />
      <RowText subtitle={subtitle} title={title} />
      {tag === undefined ? null : <SettingsTag label={tag.label} tone={tag.tone} />}
      <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
    </Pressable>
  );
}

type SettingsSwitchRowProps = {
  accessibilityLabel: string;
  busy?: boolean;
  disabled?: boolean;
  icon: string;
  onValueChange: (next: boolean) => void;
  subtitle?: string | undefined;
  title: string;
  value: boolean;
};

/** A row whose control is its switch; the row itself is not a second target. */
export function SettingsSwitchRow({
  accessibilityLabel,
  busy = false,
  disabled = false,
  icon,
  onValueChange,
  subtitle,
  title,
  value,
}: SettingsSwitchRowProps) {
  const theme = useRelayTheme();
  const { bento, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      style={[
        styles.row,
        {
          gap: spacing.md,
          minHeight: scale(sizes.touchTarget + spacing.lg),
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.sm,
        },
      ]}
    >
      <RowIcon icon={icon} />
      <RowText subtitle={subtitle} title={title} />
      <View style={[styles.switchWrap, { minHeight: sizes.touchTarget }]}>
        <Switch
          accessibilityLabel={accessibilityLabel}
          color={bento.blue}
          disabled={disabled || busy}
          onValueChange={onValueChange}
          value={value}
        />
      </View>
    </View>
  );
}

type SettingsNoticeProps = {
  message: string;
  tone?: "error" | "success" | "info";
};

/** One status line under a Settings card, for a failure or a saved change. */
export function SettingsNotice({ message, tone = "error" }: SettingsNoticeProps) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  const colors =
    tone === "error"
      ? { background: bento.coral, foreground: bento.coralInk }
      : tone === "success"
        ? { background: bento.mint, foreground: bento.mintInk }
        : { background: bento.butter, foreground: bento.butterInk };
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{ backgroundColor: colors.background, borderRadius: radii.lg, padding: spacing.sm }}
    >
      <AppText style={{ color: colors.foreground }} variant="caption">
        {message}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { overflow: "hidden", width: "100%" },
  row: { alignItems: "center", flexDirection: "row", width: "100%" },
  switchWrap: { justifyContent: "center" },
  tag: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
  text: { flex: 1, minWidth: 0 },
  tile: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
});
