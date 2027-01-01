import { StyleSheet, useWindowDimensions, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoAppIcon } from "@/features/inbox/components/bento/BentoAppIcon";
import { bentoToneColors } from "@/features/inbox/components/bento/bentoColors";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { TodaySource } from "../models/todayPresentation";

type SourceTone = "butter" | "mint" | "sky" | "lilac";
const SOURCE_TONES: readonly SourceTone[] = ["butter", "mint", "sky", "lilac"];
const SOURCE_COUNT_SIZE = 20;
const SOURCE_COUNT_LINE = 22;

type BentoTodaySourcesProps = {
  icons: ReadonlyMap<string, string>;
  sources: readonly TodaySource[];
};

type TonedSource = { source: TodaySource; tone: SourceTone };

function chunkRows(sources: readonly TonedSource[], columns: number): TonedSource[][] {
  const rows: TonedSource[][] = [];
  for (let index = 0; index < sources.length; index += columns) {
    rows.push(sources.slice(index, index + columns));
  }
  return rows;
}

/** Today's top sources as coloured cards with the app's real icon and a bell for waiting work. */
export function BentoTodaySources({ icons, sources }: BentoTodaySourcesProps) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { fontScale, width } = useWindowDimensions();
  // At 200% text or on a narrow phone two cards per row keep names readable.
  const columns = fontScale >= 1.5 || width < 360 ? 2 : 4;
  const toned: TonedSource[] = sources.map((source, index) => ({
    source,
    tone: SOURCE_TONES[index % SOURCE_TONES.length] ?? "butter",
  }));
  const rows = chunkRows(toned, columns);

  return (
    <View style={{ gap: spacing.sm }}>
      {rows.map((row, rowIndex) => (
        <View key={rowIndex} style={[styles.row, { gap: spacing.sm }]}>
          {row.map(({ source, tone }) => {
            const palette = bentoToneColors(bento, tone);
            const badgeBackground = tone === "butter" ? bento.ink : bento.butter;
            const badgeForeground = tone === "butter" ? bento.onInk : bento.butterInk;
            return (
              <View
                accessible
                accessibilityLabel={`${source.name}, ${String(source.count)} today${
                  source.needsYou ? ", needs you" : ""
                }`}
                key={source.key}
                style={[
                  styles.card,
                  {
                    backgroundColor: palette.background,
                    borderRadius: radii.xl,
                    gap: spacing.xs + spacing.xxs,
                    padding: spacing.sm + spacing.xxs,
                  },
                ]}
              >
                <View style={styles.cardTop}>
                  <BentoAppIcon
                    icons={icons}
                    identity={source.identity}
                    size={scale(sizes.bentoTile - 8)}
                  />
                  {source.needsYou ? (
                    <View
                      style={[
                        styles.badge,
                        {
                          backgroundColor: badgeBackground,
                          borderRadius: radii.pill,
                          height: scale(21),
                          width: scale(21),
                        },
                      ]}
                    >
                      <Icon
                        color={badgeForeground}
                        size={scale(sizes.icon.xs)}
                        source="bell-outline"
                      />
                    </View>
                  ) : null}
                </View>
                <AppText style={[styles.count, { color: palette.foreground }]}>
                  {String(source.count)}
                </AppText>
                <AppText
                  style={{ color: palette.foreground, fontFamily: fontFamilies.bodyStrong }}
                  variant="caption"
                >
                  {source.name}
                </AppText>
              </View>
            );
          })}
          {Array.from({ length: columns - row.length }, (_, index) => (
            <View key={`spacer-${String(index)}`} style={styles.spacer} />
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: { alignItems: "center", justifyContent: "center" },
  card: { flex: 1, minWidth: 0 },
  cardTop: {
    alignItems: "flex-start",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  count: {
    fontFamily: fontFamilies.display,
    fontSize: SOURCE_COUNT_SIZE,
    fontVariant: ["tabular-nums"],
    lineHeight: SOURCE_COUNT_LINE,
  },
  row: { alignItems: "stretch", flexDirection: "row" },
  spacer: { flex: 1 },
});
