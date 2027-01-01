import { StyleSheet, useWindowDimensions, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { TodayCounts } from "../models/todayPresentation";

const BIG_COUNT_SIZE = 50;
const BIG_COUNT_LINE = 52;
const SMALL_COUNT_SIZE = 28;
const SMALL_COUNT_LINE = 30;
const TILE_LABEL_GAP = 2;

type BentoTodayTilesProps = {
  bars: readonly number[];
  counts: TodayCounts;
};

/** The three Bento tiles: yellow captured, coral needs you, sky filed. */
export function BentoTodayTiles({ bars, counts }: BentoTodayTilesProps) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { fontScale } = useWindowDimensions();
  // At large text sizes the big tile would leave no room beside it, so the three tiles stack.
  const stacked = fontScale >= 1.5;
  const maxBar = Math.max(0, ...bars);

  const capturedTile = (
    <View
      accessible
      accessibilityLabel={`${String(counts.captured)} ${
        counts.captured === 1 ? "message" : "messages"
      } captured today`}
      style={[
        styles.tile,
        styles.big,
        {
          backgroundColor: bento.butter,
          borderRadius: radii.xl,
          gap: spacing.sm,
          minHeight: stacked ? undefined : scale(140),
          padding: spacing.md,
        },
      ]}
    >
      <View>
        <AppText style={[styles.bigCount, { color: bento.butterInk }]}>
          {String(counts.captured)}
        </AppText>
        <AppText style={[styles.tileLabel, { color: bento.butterInk }]} variant="caption">
          captured
        </AppText>
      </View>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[styles.bars, { gap: scale(3), height: scale(22) }]}
      >
        {bars.map((value, index) => {
          const height =
            maxBar === 0 ? scale(3) : scale(Math.max(3, Math.round(22 * (value / maxBar))));
          return (
            <View
              key={index}
              style={{
                backgroundColor: bento.butterInk,
                borderRadius: scale(3),
                height,
                opacity: value === 0 ? 0.35 : 0.92,
                width: scale(6),
              }}
            />
          );
        })}
      </View>
    </View>
  );

  const needsYouTile = (
    <View
      accessible
      accessibilityLabel={`${String(counts.needsYou)} ${
        counts.needsYou === 1 ? "message needs" : "messages need"
      } you`}
      style={[
        styles.tile,
        styles.small,
        {
          backgroundColor: bento.coral,
          borderRadius: radii.xl,
          gap: spacing.sm,
          minHeight: stacked ? undefined : scale(66),
          padding: spacing.md,
        },
      ]}
    >
      <View>
        <AppText style={[styles.smallCount, { color: bento.coralInk }]}>
          {String(counts.needsYou)}
        </AppText>
        <AppText style={[styles.tileLabel, { color: bento.coralInk }]} variant="caption">
          needs you
        </AppText>
      </View>
      <Icon color={bento.coralInk} size={scale(sizes.icon.lg)} source="bell-outline" />
    </View>
  );

  const filedTile = (
    <View
      accessible
      accessibilityLabel={`${String(counts.filed)} filed today`}
      style={[
        styles.tile,
        styles.small,
        {
          backgroundColor: bento.sky,
          borderRadius: radii.xl,
          gap: spacing.sm,
          minHeight: stacked ? undefined : scale(66),
          padding: spacing.md,
        },
      ]}
    >
      <View>
        <AppText style={[styles.smallCount, { color: bento.skyInk }]}>
          {String(counts.filed)}
        </AppText>
        <AppText style={[styles.tileLabel, { color: bento.skyInk }]} variant="caption">
          filed
        </AppText>
      </View>
      <Icon color={bento.skyInk} size={scale(sizes.icon.lg)} source="check" />
    </View>
  );

  if (stacked) {
    return (
      <View style={{ gap: spacing.sm }}>
        {capturedTile}
        {needsYouTile}
        {filedTile}
      </View>
    );
  }

  return (
    <View style={[styles.row, { gap: spacing.sm }]}>
      {capturedTile}
      <View style={[styles.column, { gap: spacing.sm }]}>
        {needsYouTile}
        {filedTile}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bars: { alignItems: "flex-end", flexDirection: "row" },
  big: { flex: 1.18, justifyContent: "space-between" },
  bigCount: {
    fontFamily: fontFamilies.display,
    fontSize: BIG_COUNT_SIZE,
    fontVariant: ["tabular-nums"],
    letterSpacing: -1.5,
    lineHeight: BIG_COUNT_LINE,
  },
  column: { flex: 1, minWidth: 0 },
  row: { alignItems: "stretch", flexDirection: "row" },
  small: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
  smallCount: {
    fontFamily: fontFamilies.display,
    fontSize: SMALL_COUNT_SIZE,
    fontVariant: ["tabular-nums"],
    letterSpacing: -0.6,
    lineHeight: SMALL_COUNT_LINE,
  },
  tile: { minWidth: 0 },
  tileLabel: { fontFamily: fontFamilies.bodyStrong, marginTop: TILE_LABEL_GAP },
});
