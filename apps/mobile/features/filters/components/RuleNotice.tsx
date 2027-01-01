import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { fontFamilies, useRelayTheme } from "@/theme";

type RuleNoticeProps = {
  message: string;
  title?: string | undefined;
  tone?: "butter" | "coral" | "mint";
};

/** A short Lagoon notice for save failures, model failures and status. */
export function RuleNotice({ message, title, tone = "coral" }: RuleNoticeProps) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  const background = tone === "coral" ? bento.coral : tone === "mint" ? bento.mint : bento.butter;
  const ink = tone === "coral" ? bento.coralInk : tone === "mint" ? bento.mintInk : bento.butterInk;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        backgroundColor: background,
        borderRadius: radii.lg,
        gap: spacing.xxs,
        padding: spacing.sm + spacing.xxs,
      }}
    >
      {title === undefined ? null : (
        <AppText style={{ color: ink, fontFamily: fontFamilies.bodyStrong }} variant="caption">
          {title}
        </AppText>
      )}
      <AppText style={{ color: ink }} variant="caption">
        {message}
      </AppText>
    </View>
  );
}

/** A failed refresh that keeps the already-loaded rules visible above it. */
export function RuleErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        backgroundColor: bento.coral,
        borderRadius: radii.lg,
        gap: spacing.sm,
        padding: spacing.md,
      }}
    >
      <AppText style={{ color: bento.coralInk }} variant="body">
        {message}
      </AppText>
      <View style={styles.retry}>
        <BentoButton label="Try again" onPress={onRetry} tone="ghost" />
      </View>
    </View>
  );
}

/** A Lagoon surface card that holds a centred empty or failed state. */
export function RuleStateCard({ children }: { children: ReactNode }) {
  const theme = useRelayTheme();
  const { bento, borders, radii } = theme.relay;
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
        },
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { overflow: "hidden", width: "100%" },
  retry: { alignItems: "flex-start" },
});
