import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

type BentoCategoryLinkRowProps = {
  accessibilityLabel?: string | undefined;
  expanded?: boolean | undefined;
  icon: string;
  onPress: () => void;
  subtitle: string;
  title: string;
  trailingIcon: string;
};

/** The soft footer row for System categories and Archived, as drawn in Manage categories. */
export function BentoCategoryLinkRow({
  accessibilityLabel,
  expanded,
  icon,
  onPress,
  subtitle,
  title,
  trailingIcon,
}: BentoCategoryLinkRowProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? `${title}. ${subtitle}`}
      accessibilityRole="button"
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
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
      <View
        style={{
          alignItems: "center",
          backgroundColor: bento.surfaceSoft,
          borderRadius: radii.md,
          height: scale(sizes.bentoCategoryTile),
          justifyContent: "center",
          width: scale(sizes.bentoCategoryTile),
        }}
      >
        <Icon color={bento.ink} size={scale(sizes.icon.md)} source={icon} />
      </View>
      <View style={[styles.copy, { gap: spacing.xxs }]}>
        <AppText style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }} variant="label">
          {title}
        </AppText>
        <AppText style={{ color: bento.muted }} variant="caption">
          {subtitle}
        </AppText>
      </View>
      <Icon color={bento.muted} size={scale(sizes.icon.md)} source={trailingIcon} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  copy: { flex: 1, minWidth: 0 },
  row: { alignItems: "center", flexDirection: "row", width: "100%" },
});
