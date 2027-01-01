import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

/** Three placeholder rows shown while categories first load from the phone. */
export function BentoCategoryLoadingRows({ label = "Loading categories" }: { label?: string }) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  return (
    <View
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      accessibilityRole="progressbar"
      style={{ gap: spacing.sm }}
    >
      {[0, 1, 2].map((index) => (
        <View
          key={index}
          style={[
            styles.skeleton,
            {
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.xl,
              height: spacing.xxxl,
              opacity: index === 2 ? 0.62 : 0.9,
              paddingHorizontal: spacing.md,
              width: index === 2 ? "74%" : "100%",
            },
          ]}
        >
          <View
            style={{
              backgroundColor: bento.surface,
              borderRadius: radii.md,
              height: spacing.xl,
              opacity: 0.7,
              width: spacing.xl,
            }}
          />
        </View>
      ))}
    </View>
  );
}

type BentoCategorySectionLabelProps = {
  label: string;
  trailing?: string | undefined;
};

/** One section heading with its count on the right. */
export function BentoCategorySectionLabel({ label, trailing }: BentoCategorySectionLabelProps) {
  const theme = useRelayTheme();
  const { bento, spacing } = theme.relay;
  return (
    <View style={[styles.sectionLabel, { gap: spacing.sm }]}>
      <AppText
        accessibilityRole="header"
        style={{ color: bento.muted, flexShrink: 1, fontFamily: fontFamilies.bodyStrong }}
        variant="caption"
      >
        {label}
      </AppText>
      {trailing === undefined ? null : (
        <AppText style={{ color: bento.muted }} variant="caption">
          {trailing}
        </AppText>
      )}
    </View>
  );
}

/** The info note card at the foot of Manage categories. */
export function BentoCategoryNote({ text }: { text: string }) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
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

/** A centred empty or error state on a Lagoon surface card. */
export function BentoCategoryStateCard({ children }: { children: ReactNode }) {
  const theme = useRelayTheme();
  const { bento, borders, radii } = theme.relay;
  return (
    <View
      style={[
        styles.stateCard,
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
  note: { alignItems: "flex-start", flexDirection: "row", width: "100%" },
  noteText: { flex: 1, minWidth: 0 },
  sectionLabel: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    width: "100%",
  },
  skeleton: { justifyContent: "center", width: "100%" },
  stateCard: { overflow: "hidden", width: "100%" },
});
