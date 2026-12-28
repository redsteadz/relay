import { StyleSheet, View } from "react-native";

import { useRelayTheme } from "@/theme";

import { useBentoScale } from "./bentoScale";

/** First-load placeholder rows; the container announces itself as "Loading messages". */
export function BentoLoadingRows() {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      accessibilityLabel="Loading messages"
      accessibilityLiveRegion="polite"
      accessibilityRole="progressbar"
      style={[styles.list, { gap: spacing.sm }]}
    >
      {[0, 1, 2].map((index) => (
        <View
          key={index}
          style={[
            styles.card,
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
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.md,
              height: scale(sizes.bentoTile),
              width: scale(sizes.bentoTile),
            }}
          />
          <View style={[styles.lines, { gap: spacing.sm }]}>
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
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignItems: "flex-start", flexDirection: "row" },
  lines: { flex: 1, minWidth: 0 },
  list: { flexDirection: "column" },
});
