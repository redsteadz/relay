import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme } from "@/theme";

/** Placeholder rule cards while the first read from the phone is in flight. */
export function BentoRuleLoadingRows() {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  return (
    <View
      accessibilityLabel="Loading rules"
      accessibilityLiveRegion="polite"
      accessibilityRole="progressbar"
      style={{ gap: spacing.sm }}
    >
      {[0, 1, 2].map((index) => (
        <View
          key={index}
          style={{
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.xl,
            borderWidth: theme.relay.borders.hairline,
            gap: spacing.sm,
            opacity: index === 2 ? 0.7 : 1,
            padding: spacing.md,
          }}
        >
          <View style={[styles.row, { gap: spacing.sm }]}>
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.xs,
                height: spacing.md,
                width: "38%",
              }}
            />
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.pill,
                height: spacing.md,
                width: spacing.xl,
              }}
            />
          </View>
          <View
            style={{
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.xs,
              height: spacing.md,
              width: "92%",
            }}
          />
          <View
            style={{
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.xs,
              height: spacing.sm,
              width: "62%",
            }}
          />
        </View>
      ))}
    </View>
  );
}

/** A centred empty or failed state on a Lagoon surface card. */
export function BentoRuleStateCard({ children }: { children: ReactNode }) {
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

/** The short evaluation note behind the Rules header info button. */
export function BentoRuleNote({ text }: { text: string }) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[
        styles.note,
        {
          backgroundColor: bento.surfaceSoft,
          borderRadius: radii.lg,
          gap: spacing.sm,
          padding: spacing.md,
        },
      ]}
    >
      <Icon color={bento.ink} size={scale(sizes.icon.sm)} source="information-outline" />
      <AppText style={[styles.noteText, { color: bento.ink }]} variant="caption">
        {text}
      </AppText>
    </View>
  );
}

/** A failed refresh that keeps the rules already read on screen. */
export function BentoRuleErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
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

const styles = StyleSheet.create({
  card: { overflow: "hidden", width: "100%" },
  note: { alignItems: "flex-start", flexDirection: "row", width: "100%" },
  noteText: { flex: 1, minWidth: 0 },
  retry: { alignItems: "flex-start" },
  row: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
});
