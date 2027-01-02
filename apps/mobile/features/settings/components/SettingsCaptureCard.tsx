import { useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Platform, View } from "react-native";

import { useBatteryOptimizationExemption } from "@/features/device-capture/hooks/useBatteryOptimizationExemption";
import { useNotificationCaptureController } from "@/features/device-capture/hooks/useNotificationCaptureController";
import { useSelectableNotificationApps } from "@/features/device-capture/hooks/useSelectableNotificationApps";
import { useSmsCaptureController } from "@/features/device-capture/hooks/useSmsCaptureController";
import {
  notificationDisclosure,
  smsDisclosure,
} from "@/features/device-capture/models/sourceCatalog";
import { SourceConsentDialog } from "@/features/device-capture/components/source/SourceConsentDialog";
import { openAppInfoSettings } from "@/lib/app-settings";
import { demoModeEnabled } from "@/lib/demo/mode";
import { useRelayTheme } from "@/theme";

import {
  batterySwitchIntent,
  notificationAccessStatus,
  notificationAppChoices,
  notificationAppsCountLabel,
  textsCaptureOn,
  textsRowVisible,
} from "../models/captureSettingsPresentation";
import {
  SettingsCard,
  SettingsDivider,
  SettingsNotice,
  SettingsPressRow,
  SettingsSwitchRow,
} from "./SettingsRows";

function controllerMessage(
  message: string | undefined,
): { message: string; tone: "error" | "success" } | undefined {
  if (message === undefined) return undefined;
  const saved =
    message.startsWith("Notification capture ") ||
    (message.startsWith("SMS capture ") &&
      (message.includes("paused") || message.includes("enabled")));
  return { message, tone: saved ? "success" : "error" };
}

/**
 * The capture rows in Settings: notification access, running in the background, apps and texts.
 *
 * Each row reports Android's real state and opens the one Android or Relay screen that can change
 * it. Nothing here is a setting Relay keeps for itself; the device and the listener configuration
 * are the source of truth, so every row refreshes when the screen gains focus and when the app
 * returns from a system screen.
 */
export function SettingsCaptureCard() {
  const router = useRouter();
  const theme = useRelayTheme();
  const { spacing } = theme.relay;
  const notification = useNotificationCaptureController();
  const sms = useSmsCaptureController();
  const battery = useBatteryOptimizationExemption();
  const capabilities = notification.capabilities;
  const androidRuntime =
    capabilities === undefined
      ? Platform.OS === "android" || demoModeEnabled()
      : capabilities.platform === "android";
  const appList = useSelectableNotificationApps(androidRuntime);
  const [appsRequested, setAppsRequested] = useState(false);

  useEffect(() => {
    if (appList.loading) setAppsRequested(true);
  }, [appList.loading]);

  const disabledCount = capabilities?.notificationDisabledPackages.length ?? 0;
  const choices = useMemo(
    () => notificationAppChoices(appList.apps, capabilities?.notificationDisabledPackages ?? []),
    [appList.apps, capabilities?.notificationDisabledPackages],
  );
  const appsFailed = appList.error !== undefined;
  const appsLoading =
    appList.loading ||
    (capabilities !== undefined && !appsFailed && !appsRequested && appList.apps.length === 0);
  const appsSubtitle = notificationAppsCountLabel(
    capabilities === undefined || appsLoading ? undefined : choices.length,
    disabledCount,
    appsFailed,
  );
  const access = notificationAccessStatus(capabilities, notification.error !== undefined);
  const showTexts = textsRowVisible(sms.capabilities);
  const textsOn = textsCaptureOn(sms.capabilities);

  const notice = controllerMessage(notification.message);
  const smsNotice = controllerMessage(sms.message);

  function openNotificationSettings() {
    if (access.action === "open-settings") notification.openSystemSettings();
    else if (access.action === "resume") notification.openConsent();
  }

  return (
    <View style={{ gap: spacing.sm, width: "100%" }}>
      <SettingsCard>
        <SettingsPressRow
          accessibilityHint={
            access.action === "resume"
              ? "Opens the consent step to resume saving notifications"
              : access.action === "open-settings"
                ? "Opens Android notification access settings"
                : undefined
          }
          accessibilityLabel={`Notification access, ${access.label}`}
          disabled={access.action === "none"}
          icon="bell-outline"
          onPress={openNotificationSettings}
          tag={{ label: access.label, tone: access.tone }}
          title="Notification access"
        />
        {battery.available ? (
          <>
            <SettingsDivider />
            <SettingsSwitchRow
              accessibilityLabel={`Run in background, ${battery.enabled ? "on" : "off"}`}
              busy={battery.busy}
              disabled={battery.checking}
              icon="lightning-bolt-outline"
              onValueChange={(next) => {
                if (batterySwitchIntent(next) === "request-exemption") {
                  void battery.openPrompt();
                } else if (Platform.OS === "android") {
                  void openAppInfoSettings();
                } else {
                  void battery.refresh();
                }
              }}
              subtitle={battery.problem === "read" ? "Could not check" : undefined}
              title="Run in background"
              value={battery.enabled}
            />
          </>
        ) : null}
        <SettingsDivider />
        <SettingsPressRow
          accessibilityLabel={`Apps, ${appsSubtitle}`}
          accessibilityHint="Opens the list of apps Relay saves notifications from"
          disabled={capabilities === undefined || capabilities.platform !== "android"}
          icon="view-grid-outline"
          onPress={() => router.push("/settings/apps")}
          subtitle={appsSubtitle}
          title="Apps"
        />
        {showTexts ? (
          <>
            <SettingsDivider />
            <SettingsSwitchRow
              accessibilityLabel={`Texts, ${textsOn ? "on" : "off"}`}
              busy={sms.busy}
              disabled={sms.capabilities === undefined}
              icon="message-text-outline"
              onValueChange={(next) => {
                if (next) sms.openConsent();
                else void sms.pause();
              }}
              title="Texts"
              value={textsOn}
            />
          </>
        ) : null}
      </SettingsCard>

      {notice === undefined ? null : <SettingsNotice message={notice.message} tone={notice.tone} />}
      {battery.problem === "prompt" ? (
        <SettingsNotice message="Could not open Android settings. Try again." />
      ) : null}
      {smsNotice === undefined ? null : (
        <SettingsNotice message={smsNotice.message} tone={smsNotice.tone} />
      )}

      <SourceConsentDialog
        actionLabel={
          notification.intent === "authorize" ? "Open Android settings" : "Resume capture"
        }
        disclosure={notificationDisclosure(notification.mode.developmentLocal)}
        loading={notification.busy}
        onCancel={notification.closeConsent}
        onConfirm={() => void notification.confirmConsent()}
        sourceName="Android notifications"
        visible={notification.consentVisible}
      />
      <SourceConsentDialog
        actionLabel={sms.intent === "authorize" ? "Grant access and sync" : "Resume and sync"}
        disclosure={smsDisclosure(sms.mode.developmentLocal)}
        loading={sms.busy}
        onCancel={sms.closeConsent}
        onConfirm={() => void sms.confirmConsent()}
        sourceName="Android SMS"
        visible={sms.consentVisible}
      />
    </View>
  );
}
