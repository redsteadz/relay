import { Icon } from "react-native-paper";
import { StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { useRelayTheme, fontFamilies } from "@/theme";

import type { BentoRowTag } from "../../models/archiveInboxPresentation";
import { bentoToneColors } from "./bentoColors";
import { useBentoScale } from "./bentoScale";

/** A state or reason pill: icon plus word, with colour as the third signal. */
export function BentoTag({ tag }: { tag: BentoRowTag }) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  const scale = useBentoScale();
  const tone = bentoToneColors(bento, tag.tone);
  return (
    <View
      style={[
        styles.tag,
        {
          backgroundColor: tone.background,
          borderRadius: radii.pill,
          gap: spacing.xxs,
          paddingHorizontal: spacing.sm,
          paddingVertical: spacing.xs,
        },
      ]}
    >
      <Icon color={tone.foreground} size={scale(theme.relay.sizes.icon.xs)} source={tag.icon} />
      <AppText
        style={{ color: tone.foreground, fontFamily: fontFamilies.bodyStrong }}
        variant="caption"
      >
        {tag.label}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  tag: { alignItems: "center", flexDirection: "row", flexShrink: 0 },
});
