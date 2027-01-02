import type { PropsWithChildren } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme } from "@/theme";

type OnboardingDialogProps = PropsWithChildren<{
  actionLabel: string;
  icon: string;
  onAction: () => void;
  onDismiss: () => void;
  title: string;
  visible: boolean;
}>;

/** A Lagoon dialog for the introduction, scrolling its body so small screens keep the action. */
export function OnboardingDialog({
  actionLabel,
  children,
  icon,
  onAction,
  onDismiss,
  title,
  visible,
}: OnboardingDialogProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <Modal animationType="fade" onRequestClose={onDismiss} transparent visible={visible}>
      <View style={[styles.backdrop, { backgroundColor: bento.scrim, padding: spacing.lg }]}>
        <Pressable
          accessibilityLabel="Close dialog"
          accessibilityRole="button"
          onPress={onDismiss}
          style={StyleSheet.absoluteFill}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.card,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderRadius: radii.xl,
              borderWidth: borders.hairline,
              gap: spacing.md,
              maxHeight: "85%",
              maxWidth: sizes.dialogMaxWidth,
              padding: spacing.lg,
            },
          ]}
        >
          <View style={[styles.header, { gap: spacing.md }]}>
            <View
              style={[
                styles.icon,
                {
                  backgroundColor: bento.sky,
                  borderRadius: radii.lg,
                  height: scale(sizes.tile),
                  width: scale(sizes.tile),
                },
              ]}
            >
              <Icon color={bento.skyInk} size={scale(sizes.icon.md)} source={icon} />
            </View>
            <AppText
              accessibilityRole="header"
              style={{ color: bento.ink, flex: 1, minWidth: 0 }}
              variant="messageTitle"
            >
              {title}
            </AppText>
          </View>
          <ScrollView contentContainerStyle={{ paddingVertical: spacing.xs }} style={styles.body}>
            {children}
          </ScrollView>
          <View style={[styles.actions, { gap: spacing.sm }]}>
            <BentoButton label={actionLabel} onPress={onAction} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end" },
  backdrop: { alignItems: "center", flex: 1, justifyContent: "center" },
  body: { flexShrink: 1 },
  card: { width: "100%" },
  header: { alignItems: "center", flexDirection: "row" },
  icon: { alignItems: "center", flexShrink: 0, justifyContent: "center" },
});
