import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { useBatteryOptimizationExemption } from "@/features/device-capture/hooks/useBatteryOptimizationExemption";
import { useDeviceCaptureCapabilities } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { notificationDisclosure } from "@/features/device-capture/models/sourceCatalog";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress from "@/modules/relay-device-ingress";
import { useRelayTheme } from "@/theme";

import {
  backgroundPermission,
  continueLabel,
  notificationPermission,
  setupComplete,
  visibleRows,
  type PermissionId,
} from "../models/setupPresentation";
import { OnboardingDialog } from "./OnboardingDialog";
import { OnboardingNotice } from "./OnboardingNotice";
import { PermissionCard } from "./PermissionCard";

/**
 * Permissions, first and together.
 *
 * Relay used to ask for nothing here and leave every grant to be discovered later under Sources.
 * Now the system access Relay needs is the first thing set up, on one screen, one row each. Android
 * owns the actual grant, so returning from its settings refreshes the rows on their own.
 *
 * Continuing waits on notification access, the one permission without which Relay reads nothing.
 * Running in the background asks for Android's battery exemption and never gates setup: declining
 * loses nothing but possible speed on an idle phone. Skipping stays available as well, because a
 * setup that cannot be left is a wall.
 */
export function SetupStep({ onFinish }: { onFinish: () => void }) {
  const theme = useRelayTheme();
  const { bento, layout, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const capture = useDeviceCaptureCapabilities();
  const battery = useBatteryOptimizationExemption();
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const [disclosureVisible, setDisclosureVisible] = useState(false);

  const notifications = notificationPermission(capture.capabilities, capture.error !== undefined);
  const rows = visibleRows([
    notifications,
    backgroundPermission({
      available: battery.available,
      checking: battery.checking,
      enabled: battery.enabled,
    }),
  ]);
  const complete = setupComplete(notifications);

  async function allowNotifications() {
    setOpening(true);
    setOpenFailed(false);
    try {
      await RelayDeviceIngress.openNotificationAccessSettings();
    } catch (error: unknown) {
      logMobileError("capture.notification_access_open_failed", error, {
        code: "NOTIFICATION_ACCESS_OPEN_FAILED",
        integration: "relay-device-ingress",
        operation: "openNotificationAccessSettings",
      });
      setOpenFailed(true);
    } finally {
      setOpening(false);
    }
  }

  const allow: Record<PermissionId, () => void> = {
    background: () => void battery.openPrompt(),
    notifications: () => void allowNotifications(),
  };
  const busy: Record<PermissionId, boolean> = { background: battery.busy, notifications: opening };

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: bento.canvas }]}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          { gap: spacing.lg, padding: layout.compactGutter, paddingTop: spacing.xxl },
        ]}
      >
        <View style={{ gap: spacing.sm }}>
          <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="display">
            Set up Relay
          </AppText>
          <AppText style={{ color: bento.muted }}>Allow these and Relay starts sorting.</AppText>
        </View>

        {rows.map((row) => (
          <PermissionCard busy={busy[row.id]} key={row.id} onAllow={allow[row.id]} row={row} />
        ))}

        {notifications.state === "unavailable" ? (
          <AppText style={{ color: bento.muted }} variant="caption">
            Capture needs an Android phone. You can still sign in and look around.
          </AppText>
        ) : null}

        {capture.error === undefined ? null : <OnboardingNotice>{capture.error}</OnboardingNotice>}
        {openFailed || battery.problem === "prompt" ? (
          <OnboardingNotice>
            Could not open Android settings. Try again, or allow Relay in your phone&apos;s
            settings.
          </OnboardingNotice>
        ) : null}
      </ScrollView>

      <View
        style={[
          styles.foot,
          { gap: spacing.md, padding: layout.compactGutter, paddingBottom: spacing.xl },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          hitSlop={spacing.sm}
          onPress={() => setDisclosureVisible(true)}
          style={({ pressed }) => [
            styles.centered,
            {
              justifyContent: "center",
              minHeight: scale(sizes.compactTouchTarget),
              opacity: pressed ? theme.relay.interaction.pressedOpacity : 1,
            },
          ]}
        >
          <AppText style={{ color: bento.blue }} variant="caption">
            How Relay handles your data
          </AppText>
        </Pressable>

        <BentoButton
          disabled={!complete}
          fullWidth
          label={continueLabel(notifications)}
          large
          onPress={onFinish}
        />

        {complete ? null : (
          <Pressable
            accessibilityRole="button"
            hitSlop={spacing.sm}
            onPress={onFinish}
            style={({ pressed }) => [
              styles.centered,
              {
                justifyContent: "center",
                minHeight: scale(sizes.compactTouchTarget),
                opacity: pressed ? theme.relay.interaction.pressedOpacity : 1,
              },
            ]}
          >
            <AppText style={{ color: bento.muted }} variant="caption">
              Skip for now
            </AppText>
          </Pressable>
        )}
      </View>

      <OnboardingDialog
        actionLabel="Done"
        icon="shield-check-outline"
        onAction={() => setDisclosureVisible(false)}
        onDismiss={() => setDisclosureVisible(false)}
        title="Your data"
        visible={disclosureVisible}
      >
        <AppText style={{ color: bento.ink }}>
          {notificationDisclosure(capture.mode.developmentLocal)}
        </AppText>
      </OnboardingDialog>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  centered: { alignItems: "center", width: "100%" },
  content: { width: "100%" },
  foot: { width: "100%" },
  safeArea: { flex: 1 },
});
