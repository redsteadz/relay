import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

/** Placeholder timeline rows during the first read. */
export function BentoActivityLoadingRows() {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      accessibilityLabel="Loading activity"
      accessibilityLiveRegion="polite"
      accessibilityRole="progressbar"
      style={{ gap: spacing.sm }}
    >
      {[0, 1, 2].map((index) => (
        <View
          key={index}
          style={{
            alignItems: "center",
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.xl,
            borderWidth: borders.hairline,
            flexDirection: "row",
            gap: spacing.md,
            opacity: index === 2 ? 0.7 : 1,
            padding: spacing.md,
          }}
        >
          <View
            style={{
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.md,
              height: scale(sizes.bentoTile),
              width: scale(sizes.bentoTile),
            }}
          />
          <View style={{ flex: 1, gap: spacing.xs }}>
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.xs,
                height: spacing.md,
                width: "58%",
              }}
            />
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.xs,
                height: spacing.sm,
                width: "86%",
              }}
            />
          </View>
        </View>
      ))}
    </View>
  );
}

/** A surface card wrapping a centred empty or error state. */
export function BentoActivityStateCard({ children }: { children: ReactNode }) {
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
      ]}
    >
      {children}
    </View>
  );
}

/** A quiet note or warning above the timeline. */
export function BentoActivityNotice({
  message,
  tone = "butter",
}: {
  message: string;
  tone?: "butter" | "coral";
}) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  const background = tone === "coral" ? bento.coral : bento.butter;
  const ink = tone === "coral" ? bento.coralInk : bento.butterInk;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        backgroundColor: background,
        borderRadius: radii.lg,
        padding: spacing.md,
      }}
    >
      <AppText style={{ color: ink }} variant="caption">
        {message}
      </AppText>
    </View>
  );
}

/** The top bar: back square and the Activity title. */
export function BentoActivityTopBar({ onBack }: { onBack: () => void }) {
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
        Activity
      </AppText>
    </View>
  );
}

/** One filter pill. The selected one is blue; the rest sit on the surface with a hairline. */
export function BentoActivityFilterChip({
  count,
  label,
  onPress,
  selected,
}: {
  count: number;
  label: string;
  onPress: () => void;
  selected: boolean;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  return (
    <Pressable
      accessibilityLabel={
        count > 0 ? `${label}, ${String(count)} ${count === 1 ? "entry" : "entries"}` : label
      }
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
          minHeight: sizes.touchTarget,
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

const styles = StyleSheet.create({
  back: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
  bar: { alignItems: "center", flexDirection: "row", width: "100%" },
  card: { overflow: "hidden", width: "100%" },
  chip: { alignItems: "center", justifyContent: "center" },
  title: { flex: 1, minWidth: 0 },
});
