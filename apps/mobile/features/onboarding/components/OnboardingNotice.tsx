import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme } from "@/theme";

/** An error in the introduction, on Lagoon coral so it reads as a stop rather than a hint. */
export function OnboardingNotice({ children }: { children: string }) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      accessibilityLiveRegion="assertive"
      accessibilityRole="alert"
      style={[
        styles.notice,
        {
          backgroundColor: bento.coral,
          borderRadius: radii.lg,
          gap: spacing.sm,
          padding: spacing.sm,
        },
      ]}
    >
      <Icon color={bento.coralInk} size={scale(sizes.icon.sm)} source="alert-circle-outline" />
      <AppText style={{ color: bento.coralInk, flex: 1 }}>{children}</AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  notice: { alignItems: "flex-start", flexDirection: "row", width: "100%" },
});
