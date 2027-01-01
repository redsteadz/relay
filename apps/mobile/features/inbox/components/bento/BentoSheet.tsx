import type { ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useRelayTheme } from "@/theme";

type BentoSheetProps = {
  accessibilityLabel: string;
  children: ReactNode;
  dismissable?: boolean;
  onDismiss: () => void;
  visible: boolean;
};

/** The Lagoon bottom sheet: a scrim, a rounded top edge, and a keyboard-aware container. */
export function BentoSheet({
  accessibilityLabel,
  children,
  dismissable = true,
  onDismiss,
  visible,
}: BentoSheetProps) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const insets = useSafeAreaInsets();
  return (
    <Modal
      animationType="slide"
      onRequestClose={() => {
        if (dismissable) onDismiss();
      }}
      statusBarTranslucent
      transparent
      visible={visible}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.backdrop}
      >
        <Pressable
          accessibilityLabel="Close"
          accessibilityRole="button"
          disabled={!dismissable}
          onPress={onDismiss}
          style={[StyleSheet.absoluteFill, { backgroundColor: bento.scrim }]}
        />
        <View
          accessibilityLabel={accessibilityLabel}
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: bento.canvas,
              borderTopLeftRadius: radii.xl + spacing.xxs,
              borderTopRightRadius: radii.xl + spacing.xxs,
              gap: spacing.sm,
              paddingBottom: Math.max(spacing.xl, insets.bottom + spacing.md),
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.sm,
            },
          ]}
        >
          <View
            style={[
              styles.grab,
              {
                backgroundColor: bento.line,
                borderRadius: radii.pill,
                height: spacing.xs,
                marginBottom: spacing.xxs,
                width: sizes.bentoTile,
              },
            ]}
          />
          {children}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end" },
  grab: { alignSelf: "center" },
  sheet: { maxHeight: "92%", width: "100%" },
});
