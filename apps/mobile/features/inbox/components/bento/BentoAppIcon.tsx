import { Image, StyleSheet, View } from "react-native";

import { useRelayTheme } from "@/theme";

import type { BentoAppIdentity } from "../../models/archiveInboxPresentation";
import { bentoToneColors } from "./bentoColors";
import { BentoLetter } from "./BentoLetter";

type BentoAppIconProps = {
  identity: BentoAppIdentity;
  icons: ReadonlyMap<string, string>;
  size: number;
  large?: boolean;
  compact?: boolean;
};

/** Real app icon on a rounded tile, or the first letter when the phone cannot supply one. */
export function BentoAppIcon({
  identity,
  icons,
  size,
  large = false,
  compact = false,
}: BentoAppIconProps) {
  const theme = useRelayTheme();
  const { bento, radii } = theme.relay;
  const uri = identity.packageName === undefined ? undefined : icons.get(identity.packageName);
  const tone = bentoToneColors(bento, identity.tone);
  const radius = compact ? radii.sm : large ? radii.lg : radii.md;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.tile,
        {
          backgroundColor: tone.background,
          borderRadius: radius,
          height: size,
          width: size,
        },
      ]}
    >
      {uri === undefined ? (
        <BentoLetter
          color={tone.foreground}
          letter={identity.letter}
          size={large ? theme.relay.sizes.icon.lg : theme.relay.sizes.icon.md}
        />
      ) : (
        <Image
          accessibilityIgnoresInvertColors
          resizeMode="cover"
          source={{ uri }}
          style={{ borderRadius: radius, height: size, width: size }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  tile: { alignItems: "center", flexShrink: 0, justifyContent: "center", overflow: "hidden" },
});
