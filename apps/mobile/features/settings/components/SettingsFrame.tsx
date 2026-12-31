import type { ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { useRelayTheme } from "@/theme";

/** The Settings screen frame: Lagoon canvas, a large title and one scrolling column. */
export function SettingsFrame({ children }: { children: ReactNode }) {
  const theme = useRelayTheme();
  const { bento, sizes, spacing } = theme.relay;
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            gap: spacing.md,
            maxWidth: sizes.contentMaxWidth,
            paddingBottom: spacing.xxl,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          },
        ]}
      >
        <AppText
          accessibilityRole="header"
          style={{ color: bento.ink, paddingBottom: spacing.xs }}
          variant="display"
        >
          Settings
        </AppText>
        {children}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { alignSelf: "center", width: "100%" },
  root: { flex: 1 },
});
