import { Pressable, StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { BentoRowView } from "../../models/archiveInboxPresentation";
import { BentoAppIcon } from "./BentoAppIcon";
import { useBentoScale } from "./bentoScale";
import { BentoTag } from "./BentoTag";

type BentoInboxRowProps = {
  icons: ReadonlyMap<string, string>;
  onPress?: (() => void) | undefined;
  row: BentoRowView;
};

/** One message in the Bento inbox: app, what it says, when, and why it needs you. */
export function BentoInboxRow({ icons, onPress, row }: BentoInboxRowProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const tagsLabel = row.tags.map((tag) => tag.label).join(", ");
  const accessibilityLabel = [row.app.name, row.message, row.time, tagsLabel]
    .filter((part) => part.length > 0)
    .join(". ");
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole={onPress === undefined ? undefined : "button"}
      disabled={onPress === undefined}
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.md,
          opacity: pressed ? interaction.pressedOpacity : 1,
          padding: spacing.md,
        },
      ]}
    >
      <BentoAppIcon icons={icons} identity={row.app} size={scale(sizes.bentoTile)} />
      <View style={[styles.body, { gap: spacing.xs }]}>
        <View style={[styles.top, { gap: spacing.sm }]}>
          <AppText
            style={{ color: bento.ink, flexShrink: 1, fontFamily: fontFamilies.bodyStrong }}
            variant="label"
          >
            {row.app.name}
          </AppText>
          <AppText style={{ color: bento.muted, flexShrink: 0 }} variant="caption">
            {row.time}
          </AppText>
        </View>
        <AppText style={{ color: bento.ink }} variant="bodyStrong">
          {row.message}
        </AppText>
        {row.note === undefined ? null : (
          <AppText style={{ color: bento.muted }} variant="caption">
            {row.note}
          </AppText>
        )}
        {row.tags.length === 0 ? null : (
          <View style={[styles.tags, { gap: spacing.xs, marginTop: spacing.xxs }]}>
            {row.tags.map((tag) => (
              <BentoTag key={tag.key} tag={tag} />
            ))}
          </View>
        )}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  body: { flex: 1, minWidth: 0 },
  card: { alignItems: "flex-start", flexDirection: "row" },
  tags: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  top: {
    alignItems: "baseline",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
  },
});
