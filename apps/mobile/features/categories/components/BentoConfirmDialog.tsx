import { Modal, Pressable, StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { useRelayTheme } from "@/theme";

type BentoConfirmDialogProps = {
  cancelLabel?: string;
  confirmLabel: string;
  destructive?: boolean;
  detail: string;
  errorMessage?: string | undefined;
  loading?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  title: string;
  visible: boolean;
};

/** A Lagoon confirmation dialog centred over a scrim. Cancel is quiet; Delete is coral. */
export function BentoConfirmDialog({
  cancelLabel = "Cancel",
  confirmLabel,
  destructive = false,
  detail,
  errorMessage,
  loading = false,
  onCancel,
  onConfirm,
  title,
  visible,
}: BentoConfirmDialogProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  return (
    <Modal
      animationType="fade"
      onRequestClose={() => {
        if (!loading) onCancel();
      }}
      transparent
      visible={visible}
    >
      <View style={[styles.backdrop, { backgroundColor: bento.scrim, padding: spacing.lg }]}>
        <Pressable
          accessibilityLabel="Close dialog"
          accessibilityRole="button"
          disabled={loading}
          onPress={onCancel}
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
          <AppText style={{ color: bento.muted }} variant="body">
            {detail}
          </AppText>
          {errorMessage === undefined ? null : (
            <AppText
              accessibilityLiveRegion="assertive"
              style={{ color: theme.relay.colors.danger }}
              variant="caption"
            >
              {errorMessage}
            </AppText>
          )}
          <View style={[styles.actions, { gap: spacing.sm }]}>
            <BentoButton disabled={loading} label={cancelLabel} onPress={onCancel} tone="ghost" />
            <BentoButton
              label={confirmLabel}
              loading={loading}
              onPress={onConfirm}
              tone={destructive ? "coral" : "primary"}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end" },
  backdrop: { alignItems: "center", flex: 1, justifyContent: "center" },
  card: { width: "100%" },
});
