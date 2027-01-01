import type { ReactNode } from "react";
import { Modal, Pressable, StyleSheet, View } from "react-native";

import { AppText, KeyboardAwareView } from "@/components/ui";
import { useRelayTheme } from "@/theme";

type SettingsDialogProps = {
  actions: ReactNode;
  children?: ReactNode;
  dismissable?: boolean;
  onDismiss: () => void;
  title: string;
  visible: boolean;
};

/** A Lagoon dialog centred over a scrim, for confirmations that need typing or a careful read. */
export function SettingsDialog({
  actions,
  children,
  dismissable = true,
  onDismiss,
  title,
  visible,
}: SettingsDialogProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  return (
    <Modal
      animationType="fade"
      onRequestClose={() => {
        if (dismissable) onDismiss();
      }}
      transparent
      visible={visible}
    >
      <KeyboardAwareView style={[styles.backdrop, { backgroundColor: bento.scrim }]}>
        <Pressable
          accessibilityLabel="Close dialog"
          accessibilityRole="button"
          disabled={!dismissable}
          onPress={onDismiss}
          style={StyleSheet.absoluteFill}
        />
        <View style={[styles.center, { padding: spacing.lg }]}>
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
                maxWidth: sizes.dialogMaxWidth,
                padding: spacing.lg,
              },
            ]}
          >
            <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="messageTitle">
              {title}
            </AppText>
            {children}
            <View style={[styles.actions, { gap: spacing.sm }]}>{actions}</View>
          </View>
        </View>
      </KeyboardAwareView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end" },
  backdrop: { flex: 1 },
  card: { width: "100%" },
  center: { alignItems: "center", flex: 1, justifyContent: "center" },
});
