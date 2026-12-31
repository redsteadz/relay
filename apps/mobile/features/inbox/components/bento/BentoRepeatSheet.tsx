import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { fontFamilies, useRelayTheme } from "@/theme";

import {
  listArchiveInboxCopies,
  type ArchiveInboxItem,
  type ArchiveInboxQuery,
} from "../../api/archiveInbox";
import {
  archiveRowAccessibilityLabel,
  presentArchiveRow,
  rowMessageDuplicatesTitle,
  type BentoRowView,
} from "../../models/archiveInboxPresentation";
import { BentoButton } from "./BentoButton";
import { useBentoScale } from "./bentoScale";
import {
  MESSAGE_MEASURE_LINES,
  MESSAGE_PREVIEW_LINES,
  useClampedMessage,
} from "./useClampedMessage";

const SHEET_HEIGHT_RATIO = 0.88;

type BentoRepeatSheetProps = {
  labels: ReadonlyMap<string, string>;
  onClose: () => void;
  onOpenCopy: (copy: ArchiveInboxItem) => void;
  query: ArchiveInboxQuery;
  row: BentoRowView;
  smsPackage?: string | undefined;
};

type CopiesState =
  | { status: "loading" }
  | { status: "ready"; copies: readonly ArchiveInboxItem[] }
  | { status: "error" };

/**
 * Every matching copy of a repeated inbox row, newest first.
 *
 * Copies are read uncapped for the same list, filter and search as the row that opened the sheet.
 * Each copy names its own author when a group has several, opens its own detail, and keeps the
 * two-line message with an in-place expand.
 */
export function BentoRepeatSheet({
  labels,
  onClose,
  onOpenCopy,
  query,
  row,
  smsPackage,
}: BentoRepeatSheetProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [state, setState] = useState<CopiesState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [now] = useState(() => new Date());
  const mixedAuthors = (row.repeatAuthors?.length ?? 0) > 1;

  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    void listArchiveInboxCopies(row.profileId, row.archiveId, query)
      .then((copies) => {
        if (active) setState({ status: "ready", copies });
      })
      .catch(() => {
        if (active) setState({ status: "error" });
      });
    return () => {
      active = false;
    };
  }, [attempt, query, row.archiveId, row.profileId, row.repeatCount]);

  const count = state.status === "ready" ? state.copies.length : row.repeatCount;
  const countText = `${String(count)} ${count === 1 ? "copy" : "copies"}, newest first`;
  const subtitle = row.author === undefined ? countText : `${row.author}. ${countText}`;

  return (
    <Modal animationType="slide" onRequestClose={onClose} transparent visible>
      <View style={styles.modalRoot}>
        <Pressable
          accessible={false}
          onPress={onClose}
          style={[StyleSheet.absoluteFill, { backgroundColor: bento.scrim }]}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderTopLeftRadius: radii.xl,
              borderTopRightRadius: radii.xl,
              borderWidth: borders.hairline,
              maxHeight: height * SHEET_HEIGHT_RATIO,
              paddingBottom: Math.max(insets.bottom, spacing.lg),
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.md,
            },
          ]}
        >
          <View style={[styles.sheetHead, { gap: spacing.sm }]}>
            <View style={{ flex: 1, gap: spacing.xxs }}>
              <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="heading">
                {row.title}
              </AppText>
              <AppText style={{ color: bento.muted }} variant="caption">
                {subtitle}
              </AppText>
            </View>
            <Pressable
              accessibilityLabel="Close copies"
              accessibilityRole="button"
              onPress={onClose}
              style={({ pressed }) => [
                styles.close,
                {
                  backgroundColor: bento.surfaceSoft,
                  borderRadius: radii.lg,
                  height: sizes.touchTarget,
                  opacity: pressed ? interaction.pressedOpacity : 1,
                  width: sizes.touchTarget,
                },
              ]}
            >
              <Icon color={bento.ink} size={scale(sizes.icon.md)} source="close" />
            </Pressable>
          </View>

          {state.status === "loading" ? (
            <View
              accessibilityLabel="Loading copies"
              accessibilityLiveRegion="polite"
              accessibilityRole="progressbar"
              style={[styles.center, { gap: spacing.sm, paddingVertical: spacing.xl }]}
            >
              <ActivityIndicator color={bento.blue} size="small" />
              <AppText style={{ color: bento.muted }} variant="caption">
                Loading copies
              </AppText>
            </View>
          ) : state.status === "error" ? (
            <View
              accessibilityLiveRegion="assertive"
              style={[styles.center, { gap: spacing.sm, paddingVertical: spacing.xl }]}
            >
              <AppText style={{ color: bento.coral }} variant="caption">
                Couldn&apos;t load copies.
              </AppText>
              <BentoButton
                label="Try again"
                onPress={() => setAttempt((value) => value + 1)}
                tone="primary"
              />
            </View>
          ) : state.copies.length === 0 ? (
            <View style={[styles.center, { paddingVertical: spacing.xl }]}>
              <AppText style={{ color: bento.muted }} variant="caption">
                No copies match this view.
              </AppText>
            </View>
          ) : (
            <FlatList
              contentContainerStyle={{ gap: spacing.sm, paddingTop: spacing.md }}
              data={state.copies}
              initialNumToRender={10}
              keyExtractor={(copy) => `${copy.profileId}:${copy.id}`}
              maxToRenderPerBatch={10}
              renderItem={({ item }) => (
                <BentoCopyRow
                  copy={item}
                  labels={labels}
                  mixedAuthors={mixedAuthors}
                  now={now}
                  onPress={() => onOpenCopy(item)}
                  smsPackage={smsPackage}
                />
              )}
              showsVerticalScrollIndicator={false}
              style={{ flexShrink: 1 }}
              windowSize={7}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

function BentoCopyRow({
  copy,
  labels,
  mixedAuthors,
  now,
  onPress,
  smsPackage,
}: {
  copy: ArchiveInboxItem;
  labels: ReadonlyMap<string, string>;
  mixedAuthors: boolean;
  now: Date;
  onPress: () => void;
  smsPackage?: string | undefined;
}) {
  const theme = useRelayTheme();
  const { bento, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { expanded, overflowing, toggle, onClampedLayout, onMeasureLayout } = useClampedMessage();
  const row = presentArchiveRow(copy, { labels, now, smsPackage });
  const sender = copy.sender?.trim();
  const author =
    row.author ??
    (mixedAuthors && sender !== undefined && sender.length > 0 && sender.toLowerCase() !== "you"
      ? sender
      : undefined);
  const showMessage = !rowMessageDuplicatesTitle(row.title, row.message);

  return (
    <View
      style={{
        backgroundColor: bento.surfaceSoft,
        borderRadius: radii.lg,
        gap: spacing.xs,
        padding: spacing.md,
      }}
    >
      <Pressable
        accessibilityHint="Opens this copy"
        accessibilityLabel={archiveRowAccessibilityLabel(row)}
        accessibilityRole="button"
        onPress={onPress}
        style={({ pressed }) => [
          {
            gap: spacing.xs,
            minHeight: scale(sizes.touchTarget),
            opacity: pressed ? interaction.pressedOpacity : 1,
          },
        ]}
      >
        <View style={[styles.copyHead, { gap: spacing.sm }]}>
          <AppText
            numberOfLines={1}
            style={{
              color: author === undefined ? bento.muted : bento.ink,
              flexShrink: 1,
              fontFamily: fontFamilies.bodyStrong,
            }}
            variant="caption"
          >
            {author ?? row.time}
          </AppText>
          {author === undefined ? null : (
            <AppText style={{ color: bento.muted, flexShrink: 0 }} variant="caption">
              {row.time}
            </AppText>
          )}
        </View>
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
      </Pressable>
      {showMessage && overflowing ? (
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
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  close: { alignItems: "center", justifyContent: "center" },
  copyHead: { alignItems: "baseline", flexDirection: "row", justifyContent: "space-between" },
  measure: { left: 0, opacity: 0, pointerEvents: "none", position: "absolute", right: 0, top: 0 },
  messageWrap: { position: "relative" },
  modalRoot: { flex: 1, justifyContent: "flex-end" },
  sheet: { position: "relative", width: "100%" },
  sheetHead: { alignItems: "center", flexDirection: "row" },
  toggle: { alignSelf: "flex-start", justifyContent: "center" },
});
