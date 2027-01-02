import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import {
  bentoToneColors,
  type BentoColorTone,
} from "@/features/inbox/components/bento/bentoColors";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { PermissionId, PermissionRow } from "../models/setupPresentation";

const TONE: Record<PermissionId, BentoColorTone> = { background: "lilac", notifications: "sky" };

/**
 * One permission: what it reads, and the control that grants it, side by side.
 *
 * The detail line is the disclosure, so it is never hidden behind the button or a dialog. Once
 * Android reports the permission granted, the button gives way to a confirmation rather than
 * disappearing, so the row still says what was allowed.
 */
export function PermissionCard({
  busy,
  onAllow,
  row,
}: {
  busy: boolean;
  onAllow: () => void;
  row: PermissionRow;
}) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const granted = row.state === "granted";
  const colors = bentoToneColors(bento, TONE[row.id]);
  const tile = scale(sizes.bentoTile);
  const pillColor = granted
    ? { background: bento.mint, foreground: bento.mintInk }
    : { background: bento.surfaceSoft, foreground: bento.ink };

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
      <View
        style={[
          styles.tile,
          {
            backgroundColor: colors.background,
            borderRadius: radii.md,
            height: tile,
            width: tile,
          },
        ]}
      >
        <Icon color={colors.foreground} size={scale(sizes.icon.md)} source={row.icon} />
      </View>
      <View style={[styles.text, { gap: spacing.xxs }]}>
        <AppText style={{ color: bento.ink }} variant="label">
          {row.title}
        </AppText>
        {row.detail.length === 0 ? null : (
          <AppText style={{ color: bento.muted }} variant="caption">
            {row.detail}
          </AppText>
        )}
      </View>
      {granted || row.state === "checking" ? (
        <View
          accessibilityLabel={`Status: ${granted ? "Allowed" : "Checking"}`}
          accessibilityLiveRegion="polite"
          style={[
            styles.pill,
            {
              backgroundColor: pillColor.background,
              borderRadius: radii.pill,
              paddingHorizontal: spacing.sm,
              paddingVertical: spacing.xxs,
            },
          ]}
        >
          <AppText
            numberOfLines={1}
            style={{ color: pillColor.foreground, fontFamily: fontFamilies.bodyStrong }}
            variant="caption"
          >
            {granted ? "Allowed" : "Checking"}
          </AppText>
        </View>
      ) : (
        <BentoButton
          accessibilityHint={row.detail.length > 0 ? row.detail : undefined}
          accessibilityLabel={`Allow: ${row.title}`}
          disabled={busy}
          label="Allow"
          loading={busy}
          onPress={onAllow}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignItems: "center", flexDirection: "row", width: "100%" },
  pill: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
  text: { flex: 1, minWidth: 0 },
  tile: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
});
