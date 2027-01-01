import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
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
  const [expanded, setExpanded] = useState(false);
  const tone = bentoToneColors(bento, entry.tone);
  const error = entry.kind === "error";
  const fields = entry.fields;
  const canExpand = fields !== undefined && fields.length > 0;

  const body = (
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
        {entry.tags === undefined ? null : (
          <View style={[styles.tags, { gap: spacing.xs, marginTop: spacing.xxs }]}>
            {entry.tags.map((tag) => (
              <BentoTag key={tag.key} tag={tag} />
            ))}
          </View>
        )}
        {entry.note === undefined ? null : (
          <AppText style={{ color: bento.muted, marginTop: spacing.xxs }} variant="caption">
            {entry.note}
          </AppText>
        )}
        {canExpand && expanded ? (
          <View style={[styles.tags, { gap: spacing.xs, marginTop: spacing.xs }]}>
            {fields.map((field) => (
              <BentoTag
                key={`field-${field}`}
                tag={{ icon: "eye-outline", key: field, label: field, tone: "neutral" }}
              />
            ))}
          </View>
        ) : null}
      </View>
      {canExpand ? (
        <Icon
          color={bento.muted}
          size={scale(sizes.icon.sm)}
          source={expanded ? "chevron-up" : "chevron-down"}
        />
      ) : null}
    </View>
  );

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          padding: spacing.md,
        },
      ]}
    >
      {canExpand ? (
        <Pressable
          accessibilityLabel={expanded ? "Hide fields sent" : "Show fields sent"}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((value) => !value)}
          style={({ pressed }) => ({
            opacity: pressed ? theme.relay.interaction.pressedOpacity : 1,
          })}
        >
          {body}
        </Pressable>
      ) : (
        body
      )}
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
