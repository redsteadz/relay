import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

import { bentoToneColors, type BentoColorTone } from "./bentoColors";
import { useBentoScale } from "./bentoScale";

type BentoCenterStateProps = {
  actions?: ReactNode;
  detail: string;
  icon: string;
  title: string;
  tone?: BentoColorTone;
};

/** Empty, failed and no-match states in Bento: a tonal icon disc, a short title, a fix. */
export function BentoCenterState({
  actions,
  detail,
  icon,
  title,
  tone = "blue",
}: BentoCenterStateProps) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const colors = bentoToneColors(bento, tone);
  const disc = scale(sizes.touchTarget + spacing.lg);
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[
        styles.state,
        {
          gap: spacing.sm,
          minHeight: sizes.stateMinHeight,
          padding: spacing.xl,
        },
      ]}
    >
      <View
        style={[
          styles.disc,
          {
            backgroundColor: colors.background,
            borderRadius: radii.xl,
            height: disc,
            width: disc,
          },
        ]}
      >
        <Icon color={colors.foreground} size={scale(sizes.icon.lg + spacing.xxs)} source={icon} />
      </View>
      <AppText
        accessibilityRole="header"
        style={[styles.centered, { color: bento.ink }]}
        variant="title"
      >
        {title}
      </AppText>
      <AppText style={[styles.centered, { color: bento.muted }]} variant="caption">
        {detail}
      </AppText>
      {actions === undefined ? null : (
        <View style={[styles.actions, { gap: spacing.sm, marginTop: spacing.xs }]}>{actions}</View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  actions: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
  },
  centered: { textAlign: "center" },
  disc: { alignItems: "center", justifyContent: "center" },
  state: { alignItems: "center", flex: 1, justifyContent: "center" },
});
