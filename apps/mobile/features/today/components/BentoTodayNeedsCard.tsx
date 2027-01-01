import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import type { ArchiveInboxItem } from "@/features/inbox/api/archiveInbox";
import { BentoAppIcon } from "@/features/inbox/components/bento/BentoAppIcon";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import {
  archiveRowAccessibilityLabel,
  type BentoRowTag,
} from "@/features/inbox/models/archiveInboxPresentation";
import { openAppFailureMessage } from "@/features/inbox/models/archiveDetailPresentation";
import { fontFamilies, useRelayTheme } from "@/theme";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

import type { TodayNeedsCard } from "../models/todayPresentation";

type BentoTodayNeedsCardProps = {
  card: TodayNeedsCard;
  icons: ReadonlyMap<string, string>;
  item: ArchiveInboxItem;
  onOpen: () => void;
};

const NEEDS_YOU_TAG: BentoRowTag = {
  key: "needs-you",
  label: "Needs you",
  tone: "coral",
  icon: "bell-outline",
};
const META_TEXT_MIN_WIDTH = 120;

/**
 * The one Needs you message on Today: who it is from, what it says, why Relay is holding it, and
 * the source app's own screen. Tapping the card opens the full message.
 */
export function BentoTodayNeedsCard({ card, icons, item, onOpen }: BentoTodayNeedsCardProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const [openAvailable, setOpenAvailable] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | undefined>();

  useEffect(() => {
    let active = true;
    setOpenAvailable(false);
    setOpenError(undefined);
    setOpening(false);
    void RelayDeviceIngress.resolveSourceApp({
      applicationId: item.applicationId ?? null,
      sourceKind: item.sourceKind,
    })
      .then((result) => {
        if (active) setOpenAvailable(result.status === "available");
      })
      .catch(() => {
        if (active) setOpenAvailable(false);
      });
    return () => {
      active = false;
    };
  }, [item.applicationId, item.sourceKind]);

  async function openInApp(): Promise<void> {
    if (opening) return;
    setOpenError(undefined);
    setOpening(true);
    try {
      const result = await RelayDeviceIngress.openSourceApp({
        applicationId: item.applicationId ?? null,
        sourceKind: item.sourceKind,
      });
      if (result.status === "unavailable") {
        setOpenError(openAppFailureMessage(result.reason));
        if (result.reason !== "launch-failed") setOpenAvailable(false);
      }
    } catch {
      setOpenError(openAppFailureMessage("launch-failed"));
    } finally {
      setOpening(false);
    }
  }

  const { row } = card;
  const accessibilityLabel = `${archiveRowAccessibilityLabel(row)}. Opens this message`;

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
        accessibilityHint="Opens the full message"
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        onPress={onOpen}
        style={({ pressed }) => [
          styles.main,
          { gap: spacing.xs, opacity: pressed ? interaction.pressedOpacity : 1 },
        ]}
      >
        <View style={[styles.metaRow, { gap: spacing.sm }]}>
          <BentoAppIcon icons={icons} identity={row.app} size={scale(sizes.bentoTile)} />
          <View style={[styles.metaText, { gap: 0 }]}>
            <AppText
              numberOfLines={2}
              style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
              variant="label"
            >
              {row.title}
            </AppText>
            <AppText style={{ color: bento.muted }} variant="caption">
              {`${row.time} · ${card.appName}`}
            </AppText>
          </View>
          <BentoTag tag={NEEDS_YOU_TAG} />
        </View>

        <AppText
          numberOfLines={3}
          style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
          variant="message"
        >
          {row.message}
        </AppText>

        {card.reasonTag === undefined ? null : (
          <View style={[styles.tags, { gap: spacing.xs }]}>
            <BentoTag tag={card.reasonTag} />
          </View>
        )}
      </Pressable>

      {openAvailable ? (
        <View style={[styles.actions, { gap: spacing.sm, marginTop: spacing.sm }]}>
          <Pressable
            accessibilityHint={
              item.sourceKind === "sms"
                ? "Opens your messaging app"
                : "Opens the app that sent this message"
            }
            accessibilityLabel="Open app"
            accessibilityRole="button"
            accessibilityState={{ busy: opening, disabled: opening }}
            disabled={opening}
            onPress={() => void openInApp()}
            style={({ pressed }) => [
              styles.actionButton,
              {
                backgroundColor: bento.ink,
                borderColor: bento.ink,
                borderRadius: radii.pill,
                borderWidth: borders.hairline,
                gap: spacing.xs + spacing.xxs,
                minHeight: scale(sizes.touchTarget),
                opacity: opening
                  ? interaction.disabledOpacity
                  : pressed
                    ? interaction.pressedOpacity
                    : 1,
                paddingHorizontal: spacing.lg,
                paddingVertical: spacing.sm,
              },
            ]}
          >
            {opening ? (
              <ActivityIndicator color={bento.onInk} size="small" />
            ) : (
              <Icon color={bento.onInk} size={scale(sizes.icon.sm)} source="open-in-new" />
            )}
            <AppText style={{ color: bento.onInk }} variant="label">
              Open app
            </AppText>
          </Pressable>
        </View>
      ) : null}

      {openError === undefined ? null : (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.notice,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderRadius: radii.lg,
              borderWidth: borders.hairline,
              gap: spacing.sm,
              marginTop: spacing.sm,
              padding: spacing.md,
            },
          ]}
        >
          <Icon color={bento.coral} size={scale(sizes.icon.sm)} source="alert-circle-outline" />
          <AppText style={[styles.noticeText, { color: bento.ink }]} variant="actionText">
            {openError}
          </AppText>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  actionButton: {
    alignItems: "center",
    alignSelf: "flex-start",
    flexDirection: "row",
    justifyContent: "center",
  },
  actions: { alignItems: "flex-start", flexDirection: "row", flexWrap: "wrap" },
  main: { width: "100%" },
  metaRow: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  metaText: { flex: 1, minWidth: META_TEXT_MIN_WIDTH },
  notice: { alignItems: "flex-start", flexDirection: "row" },
  noticeText: { flex: 1, minWidth: 0 },
  tags: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
});
