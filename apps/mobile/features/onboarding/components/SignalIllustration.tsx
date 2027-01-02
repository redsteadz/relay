import { StyleSheet, View } from "react-native";
import Animated, { FadeInDown, ReduceMotion } from "react-native-reanimated";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import {
  bentoToneColors,
  type BentoColorTone,
} from "@/features/inbox/components/bento/bentoColors";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme } from "@/theme";

/** Synthetic noise: the kind of thing Relay exists to keep out of the way. */
const NOISE: readonly { icon: string; label: string; tone: BentoColorTone }[] = [
  { icon: "tag-outline", label: "20% off everything", tone: "rose" },
  { icon: "heart-outline", label: "Someone liked your post", tone: "lilac" },
  { icon: "timer-sand", label: "Sale ends tonight", tone: "butter" },
];

/**
 * Many notifications in, one receipt out.
 *
 * The product's claim drawn rather than written: three dimmed notifications fan in from the top and
 * resolve into the one item Relay kept, filed. It is decoration, so assistive technology skips it and
 * reads the heading beneath instead.
 */
export function SignalIllustration() {
  const theme = useRelayTheme();
  const { bento, borders, interaction, motion, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const offsets = [-spacing.lg, spacing.md, -spacing.xs];
  const fades = [interaction.disabledOpacity, interaction.pressedOpacity, 1];
  const compactTile = scale(sizes.tileCompact);
  const filedTile = scale(sizes.tile);
  const filed = bentoToneColors(bento, "sky");

  function entrance(order: number) {
    return FadeInDown.delay(order * motion.duration.fast)
      .duration(motion.duration.emphasis)
      .reduceMotion(ReduceMotion.System);
  }

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.frame, { maxWidth: sizes.noticeMaxWidth, paddingHorizontal: spacing.sm }]}
    >
      {NOISE.map((signal, index) => {
        const colors = bentoToneColors(bento, signal.tone);
        return (
          <Animated.View
            entering={entrance(index)}
            key={signal.label}
            style={[
              styles.card,
              {
                backgroundColor: bento.surface,
                borderColor: bento.line,
                borderRadius: radii.lg,
                borderWidth: borders.hairline,
                gap: spacing.md,
                marginTop: index === 0 ? 0 : -spacing.sm,
                opacity: fades[index],
                padding: spacing.md,
                transform: [{ translateX: offsets[index] ?? 0 }],
              },
            ]}
          >
            <View
              style={[
                styles.tile,
                {
                  backgroundColor: colors.background,
                  borderRadius: radii.md,
                  height: compactTile,
                  width: compactTile,
                },
              ]}
            >
              <Icon color={colors.foreground} size={scale(sizes.icon.sm)} source={signal.icon} />
            </View>
            <View style={[styles.lines, { gap: spacing.xs }]}>
              <AppText numberOfLines={1} style={{ color: bento.muted }} variant="caption">
                {signal.label}
              </AppText>
              <View
                style={[
                  styles.bar,
                  {
                    backgroundColor: bento.surfaceSoft,
                    borderRadius: radii.pill,
                    height: spacing.xs,
                  },
                ]}
              />
            </View>
          </Animated.View>
        );
      })}

      <Animated.View
        entering={entrance(NOISE.length)}
        style={[
          styles.connector,
          { backgroundColor: bento.blue, height: spacing.xl, width: borders.emphasis },
        ]}
      />

      <Animated.View
        entering={entrance(NOISE.length + 1)}
        style={[
          styles.card,
          {
            backgroundColor: bento.surface,
            borderColor: bento.blue,
            borderRadius: radii.lg,
            borderWidth: borders.emphasis,
            gap: spacing.md,
            padding: spacing.md,
          },
        ]}
      >
        <View
          style={[
            styles.tile,
            {
              backgroundColor: filed.background,
              borderRadius: radii.md,
              height: filedTile,
              width: filedTile,
            },
          ]}
        >
          <Icon
            color={filed.foreground}
            size={scale(sizes.icon.md)}
            source="package-variant-closed"
          />
        </View>
        <View style={[styles.lines, { gap: spacing.xxs }]}>
          <AppText numberOfLines={1} style={{ color: bento.ink }} variant="bodyStrong">
            Parcel arrives today
          </AppText>
          <AppText numberOfLines={1} style={{ color: bento.blue }} variant="monoMeta">
            ✓ Filed · Deliveries
          </AppText>
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { width: "60%" },
  card: { alignItems: "center", flexDirection: "row", width: "100%" },
  connector: { alignSelf: "center" },
  frame: { alignItems: "center", alignSelf: "center", width: "100%" },
  lines: { flex: 1 },
  tile: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
});
