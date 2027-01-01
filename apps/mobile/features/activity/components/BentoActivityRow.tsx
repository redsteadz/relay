import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { bentoToneColors } from "@/features/inbox/components/bento/bentoColors";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { formatCaptureTime } from "@/features/inbox/models/inboxPresentation";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { BentoActivityEntry } from "../models/localActivityPresentation";

/** One row of the Lagoon activity column: what happened, when, and the metadata it may show. */
export function BentoActivityRow({ entry }: { entry: BentoActivityEntry }) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const tone = bentoToneColors(bento, entry.tone);
  const error = entry.kind === "error";
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.sm,
          padding: spacing.md,
        },
      ]}
    >
      <View style={[styles.row, { gap: spacing.md }]}>
        <View
          style={{
            alignItems: "center",
            backgroundColor: tone.background,
            borderRadius: radii.md,
            height: scale(sizes.bentoTile),
            justifyContent: "center",
            width: scale(sizes.bentoTile),
          }}
        >
          <Icon color={tone.foreground} size={scale(sizes.icon.md)} source={entry.icon} />
        </View>
        <View style={[styles.copy, { gap: spacing.xxs }]}>
          <View style={[styles.heading, { gap: spacing.sm }]}>
            <AppText
              style={{ color: bento.ink, flexShrink: 1, fontFamily: fontFamilies.bodyStrong }}
              variant="body"
            >
              {entry.title}
            </AppText>
            <AppText style={{ color: bento.muted }} variant="caption">
              {formatCaptureTime(entry.occurredAt)}
            </AppText>
          </View>
          <AppText
            style={{ color: error ? theme.relay.colors.danger : bento.muted }}
            variant="caption"
          >
            {entry.detail}
          </AppText>
          {entry.tags === undefined && entry.fields === undefined ? null : (
            <View style={[styles.tags, { gap: spacing.xs, marginTop: spacing.xxs }]}>
              {entry.tags?.map((tag) => (
                <BentoTag key={tag.key} tag={tag} />
              ))}
              {entry.fields?.map((field) => (
                <BentoTag
                  key={`field-${field}`}
                  tag={{
                    icon: "eye-outline",
                    key: field,
                    label: field,
                    tone: "neutral",
                  }}
                />
              ))}
            </View>
          )}
          {entry.note === undefined ? null : (
            <AppText style={{ color: bento.muted, marginTop: spacing.xxs }} variant="caption">
              {entry.note}
            </AppText>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { width: "100%" },
  copy: { flex: 1, minWidth: 0 },
  heading: { alignItems: "flex-start", flexDirection: "row", flexWrap: "wrap" },
  row: { alignItems: "flex-start", flexDirection: "row" },
  tags: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
});
