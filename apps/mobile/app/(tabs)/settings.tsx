import Constants from "expo-constants";
import { Platform } from "react-native";

import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { SettingsAccountCard } from "@/features/settings/components/SettingsAccountCard";
import { SettingsAppearanceCard } from "@/features/settings/components/SettingsAppearanceCard";
import { SettingsCaptureCard } from "@/features/settings/components/SettingsCaptureCard";
import { SettingsFrame } from "@/features/settings/components/SettingsFrame";
import { SettingsModelCard } from "@/features/settings/components/SettingsModelCard";
import { SettingsStorageCard } from "@/features/settings/components/SettingsStorageCard";
import { demoModeEnabled } from "@/lib/demo/mode";
import {
  localDevelopmentAccessEnabled,
  localDiagnosticsDisabled,
  localOnlyBuildEnabled,
} from "@/lib/development-access";

/**
 * Settings in Lagoon: capture access and background running, Appearance, Model on this phone, and
 * Storage & data.
 *
 * Capture rows appear only on Android (and in the demo build that stands in for it), because every
 * one of them opens an Android control or reports an Android grant. Nothing here asks for a sign-in
 * in a local-only or local development build. Hosted builds keep an Account card at the bottom until
 * sign-in and server code are removed.
 */
export default function SettingsScreen() {
  const mode = useDeviceCaptureMode();
  const localDevelopmentAccess = localDevelopmentAccessEnabled(
    __DEV__,
    Constants.expoConfig?.extra?.relayBuildVariant,
    localDiagnosticsDisabled(),
    localOnlyBuildEnabled(),
  );
  const showAccount = !localDevelopmentAccess && !demoModeEnabled();
  const captureSettings = Platform.OS === "android" || demoModeEnabled();
  return (
    <SettingsFrame>
      {captureSettings ? <SettingsCaptureCard /> : null}
      <SettingsAppearanceCard />
      <SettingsModelCard tenantId={mode.tenantId} />
      <SettingsStorageCard cleanupTenantId={mode.cleanupTenantId} tenantId={mode.tenantId} />
      {showAccount ? <SettingsAccountCard /> : null}
    </SettingsFrame>
  );
}
