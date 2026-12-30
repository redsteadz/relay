import { useRef, useState } from "react";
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

/** A long message shows two lines until the reader expands it in place. */
export const MESSAGE_PREVIEW_LINES = 2;
/** Hidden measuring text stops at three lines so a huge message is never laid out in full. */
export const MESSAGE_MEASURE_LINES = 3;

type BentoInboxRowProps = {
  icons: ReadonlyMap<string, string>;
  onPress?: (() => void) | undefined;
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
export function BentoInboxRow({ icons, onPress, row }: BentoInboxRowProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const clampedHeight = useRef(0);
  const fullHeight = useRef(0);
  const accessibilityLabel = archiveRowAccessibilityLabel(row);
  const showMessage = !rowMessageDuplicatesTitle(row.title, row.message);
  const hasTags = row.tags.length > 0;
  const showToggle = showMessage && overflowing;
  const showFooter = hasTags || showToggle;

  function checkOverflow(): void {
    if (clampedHeight.current <= 0 || fullHeight.current <= 0) return;
    setOverflowing(fullHeight.current > clampedHeight.current + 1);
  }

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
              numberOfLines={1}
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
                onLayout={
                  expanded
                    ? undefined
                    : (event) => {
                        clampedHeight.current = event.nativeEvent.layout.height;
                        checkOverflow();
                      }
                }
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
                  onLayout={(event) => {
                    fullHeight.current = event.nativeEvent.layout.height;
                    checkOverflow();
                  }}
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
              minHeight: showToggle ? scale(sizes.touchTarget) : undefined,
            },
          ]}
        >
          {hasTags ? row.tags.map((tag) => <BentoTag key={tag.key} tag={tag} />) : null}
          {showToggle ? (
            <Pressable
              accessibilityLabel={expanded ? "Show less" : "Show more"}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setExpanded((value) => !value)}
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
