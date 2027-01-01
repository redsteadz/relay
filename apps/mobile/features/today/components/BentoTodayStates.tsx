import { StyleSheet, useWindowDimensions, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

/** The first-load placeholder for Today: tile blocks and one message card, announced as loading. */
export function BentoTodayLoading() {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { fontScale } = useWindowDimensions();
  const stacked = fontScale >= 1.5;
  const block = (height: number) => (
    <View
      style={{
        backgroundColor: bento.surfaceSoft,
        borderRadius: radii.xl,
        minHeight: height,
      }}
    />
  );
  return (
    <View
      accessibilityLabel="Loading today"
      accessibilityLiveRegion="polite"
      accessibilityRole="progressbar"
      style={{ gap: spacing.md }}
    >
      {stacked ? (
        <View style={{ gap: spacing.sm }}>
          {block(scale(140))}
          {block(scale(66))}
          {block(scale(66))}
        </View>
      ) : (
        <View style={[styles.row, { gap: spacing.sm }]}>
          <View style={{ flex: 1.18 }}>{block(scale(140))}</View>
          <View style={[styles.fill, { gap: spacing.sm }]}>
            {block(scale(66))}
            {block(scale(66))}
          </View>
        </View>
      )}

      <View
        style={{
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.md,
          padding: spacing.md,
        }}
      >
        <View
          style={{
            backgroundColor: bento.surfaceSoft,
            borderRadius: radii.xs,
            height: spacing.md,
            width: "32%",
          }}
        />
        <View style={[styles.row, { gap: spacing.md }]}>
          <View
            style={{
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.md,
              height: scale(sizes.bentoTile),
              width: scale(sizes.bentoTile),
            }}
          />
          <View style={[styles.fill, { gap: spacing.sm }]}>
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.xs,
                height: spacing.sm,
                width: "45%",
              }}
            />
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.xs,
                height: spacing.md,
                width: "92%",
              }}
            />
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.xs,
                height: spacing.md,
                width: "64%",
              }}
            />
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.pill,
                height: spacing.lg,
                width: "34%",
              }}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

type BentoTodayEmptyProps = {
  detail: string;
  icon: string;
  title: string;
};

/** A compact in-page empty state for one Today section, keeping the tiles above it. */
export function BentoTodayEmpty({ detail, icon, title }: BentoTodayEmptyProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      style={[
        styles.empty,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.md,
          padding: spacing.md,
        },
      ]}
    >
      <View
        style={{
          alignItems: "center",
          backgroundColor: bento.surfaceSoft,
          borderRadius: radii.lg,
          height: scale(sizes.tile),
          justifyContent: "center",
          width: scale(sizes.tile),
        }}
      >
        <Icon color={bento.muted} size={scale(sizes.icon.md)} source={icon} />
      </View>
      <View style={styles.fill}>
        <AppText style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }} variant="label">
          {title}
        </AppText>
        <AppText style={{ color: bento.muted }} variant="caption">
          {detail}
        </AppText>
      </View>
    </View>
  );
}

type BentoTodaySectionLabelProps = {
  label: string;
  trailing?: string | undefined;
};

/** One section heading with its count on the right, as in the approved Today drawing. */
export function BentoTodaySectionLabel({ label, trailing }: BentoTodaySectionLabelProps) {
  const theme = useRelayTheme();
  const { bento, spacing } = theme.relay;
  return (
    <View style={[styles.sectionLabel, { gap: spacing.sm }]}>
      <AppText
        accessibilityRole="header"
        style={{ color: bento.ink, flexShrink: 1, fontFamily: fontFamilies.bodyStrong }}
        variant="label"
      >
        {label}
      </AppText>
      {trailing === undefined ? null : (
        <AppText style={{ color: bento.muted }} variant="caption">
          {trailing}
        </AppText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  empty: { alignItems: "center", flexDirection: "row" },
  fill: { flex: 1, minWidth: 0 },
  row: { alignItems: "flex-start", flexDirection: "row" },
  sectionLabel: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
  },
});
