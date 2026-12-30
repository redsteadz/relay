import { Pressable, StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { fontFamilies, useRelayTheme } from "@/theme";

import {
  archiveRowAccessibilityLabel,
  rowMessageDuplicatesTitle,
  type BentoRowView,
} from "../../models/archiveInboxPresentation";
import { BentoAppIcon } from "./BentoAppIcon";
import { useBentoScale } from "./bentoScale";
import { BentoTag } from "./BentoTag";
import {
  MESSAGE_MEASURE_LINES,
  MESSAGE_PREVIEW_LINES,
  useClampedMessage,
} from "./useClampedMessage";

type BentoInboxRowProps = {
  icons: ReadonlyMap<string, string>;
  onPress?: (() => void) | undefined;
  onShowCopies?: ((row: BentoRowView) => void) | undefined;
  row: BentoRowView;
};

/**
 * One message in the Bento inbox: app icon, who or what the message is from, the message, when,
 * and why it needs you.
 *
 * The heading is the conversation, sender or headline rather than the app name; the icon still
 * names the app at a glance and the app name stays first in the screen reader label. Messages
 * longer than two lines get an in-place Show more control on the tags line; the row itself still
 * opens the detail.
 */
export function BentoInboxRow({ icons, onPress, onShowCopies, row }: BentoInboxRowProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { expanded, overflowing, toggle, onClampedLayout, onMeasureLayout } = useClampedMessage();
  const accessibilityLabel = archiveRowAccessibilityLabel(row);
  const showMessage = !rowMessageDuplicatesTitle(row.title, row.message);
  const hasTags = row.tags.length > 0;
  const showCount = row.repeatCount > 1 && onShowCopies !== undefined;
  const showToggle = showMessage && overflowing;
  const showFooter = hasTags || showCount || showToggle;

  return (
    <View
      style={{
        backgroundColor: bento.surface,
        borderColor: bento.line,
        borderRadius: radii.xl,
        borderWidth: borders.hairline,
        padding: spacing.md,
      }}
    >
      <Pressable
        accessibilityLabel={accessibilityLabel}
        accessibilityRole={onPress === undefined ? undefined : "button"}
        disabled={onPress === undefined}
        onPress={onPress}
        style={({ pressed }) => [
          styles.main,
          { gap: spacing.md, opacity: pressed ? interaction.pressedOpacity : 1 },
        ]}
      >
        <BentoAppIcon icons={icons} identity={row.app} size={scale(sizes.bentoTile)} />
        <View style={[styles.body, { gap: spacing.xs }]}>
          <View style={[styles.top, { gap: spacing.sm }]}>
            <AppText
              numberOfLines={1}
              style={{
                color: bento.ink,
                flexShrink: 1,
                fontFamily: fontFamilies.bodyStrong,
              }}
              variant="label"
            >
              {row.title}
            </AppText>
            <AppText style={{ color: bento.muted, flexShrink: 0 }} variant="caption">
              {row.time}
            </AppText>
          </View>
          {row.author === undefined ? null : (
            <AppText
              style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
              variant="caption"
            >
              {`${row.author} wrote`}
            </AppText>
          )}
          {showMessage ? (
            <View style={styles.messageWrap}>
              <AppText
                numberOfLines={expanded ? undefined : MESSAGE_PREVIEW_LINES}
                onLayout={expanded ? undefined : onClampedLayout}
                style={{ color: bento.ink }}
                variant="bodyStrong"
              >
                {row.message}
              </AppText>
              {expanded ? null : (
                <AppText
                  accessibilityElementsHidden
                  aria-hidden
                  importantForAccessibility="no-hide-descendants"
                  numberOfLines={MESSAGE_MEASURE_LINES}
                  onLayout={onMeasureLayout}
                  style={[styles.measure, theme.relay.typography.bodyStrong]}
                  variant="bodyStrong"
                >
                  {row.message}
                </AppText>
              )}
            </View>
          ) : null}
          {row.note === undefined ? null : (
            <AppText style={{ color: bento.muted }} variant="caption">
              {row.note}
            </AppText>
          )}
        </View>
      </Pressable>
      {showFooter ? (
        <View
          style={[
            styles.footer,
            {
              gap: spacing.xs,
              marginLeft: scale(sizes.bentoTile) + spacing.md,
              marginTop: spacing.xxs,
              minHeight: showToggle || showCount ? scale(sizes.touchTarget) : undefined,
            },
          ]}
        >
          {showCount ? (
            <Pressable
              accessibilityHint="Shows every copy in this group"
              accessibilityLabel={`${String(row.repeatCount)} copies, show copies`}
              accessibilityRole="button"
              onPress={() => onShowCopies?.(row)}
              style={({ pressed }) => [
                styles.countTarget,
                {
                  minHeight: scale(sizes.touchTarget),
                  minWidth: scale(sizes.touchTarget),
                  opacity: pressed ? interaction.pressedOpacity : 1,
                },
              ]}
            >
              <View
                style={[
                  styles.countPill,
                  {
                    backgroundColor: bento.blue,
                    borderRadius: radii.pill,
                    minHeight: scale(24),
                    paddingHorizontal: spacing.sm,
                  },
                ]}
              >
                <AppText
                  style={{
                    color: bento.blueInk,
                    fontFamily: fontFamilies.bodyStrong,
                    fontVariant: ["tabular-nums"],
                  }}
                  variant="caption"
                >
                  {`×${String(row.repeatCount)}`}
                </AppText>
              </View>
            </Pressable>
          ) : null}
          {hasTags ? row.tags.map((tag) => <BentoTag key={tag.key} tag={tag} />) : null}
          {showToggle ? (
            <Pressable
              accessibilityLabel={expanded ? "Show less" : "Show more"}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={toggle}
              style={({ pressed }) => [
                styles.toggle,
                {
                  minHeight: scale(sizes.touchTarget),
                  opacity: pressed ? interaction.pressedOpacity : 1,
                },
              ]}
            >
              <AppText style={{ color: bento.blue }} variant="label">
                {expanded ? "Show less" : "Show more"}
              </AppText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { flex: 1, minWidth: 0 },
  countPill: { alignItems: "center", justifyContent: "center" },
  countTarget: { alignItems: "center", justifyContent: "center" },
  footer: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  main: { alignItems: "flex-start", flexDirection: "row" },
  measure: { left: 0, opacity: 0, pointerEvents: "none", position: "absolute", right: 0, top: 0 },
  messageWrap: { position: "relative" },
  toggle: { justifyContent: "center" },
  top: {
    alignItems: "baseline",
    flexDirection: "row",
    flexWrap: "nowrap",
    justifyContent: "space-between",
  },
});
