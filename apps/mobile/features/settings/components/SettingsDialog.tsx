import type { ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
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
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={[styles.backdrop, { backgroundColor: bento.scrim, padding: spacing.lg }]}
      >
        <Pressable
          accessibilityLabel="Close dialog"
          accessibilityRole="button"
          disabled={!dismissable}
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
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end" },
  backdrop: { alignItems: "center", flex: 1, justifyContent: "center" },
  card: { width: "100%" },
});
