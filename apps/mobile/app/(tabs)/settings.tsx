import Constants from "expo-constants";

import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { SettingsAccountCard } from "@/features/settings/components/SettingsAccountCard";
import { SettingsAppearanceCard } from "@/features/settings/components/SettingsAppearanceCard";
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
 * Settings in Lagoon: Appearance, Model on this phone, and Storage & data.
 *
 * Nothing here asks for a sign-in in a local-only or local development build. Hosted builds keep an
 * Account card at the bottom until sign-in and server code are removed.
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
  return (
    <SettingsFrame>
      <SettingsAppearanceCard />
      <SettingsModelCard tenantId={mode.tenantId} />
      <SettingsStorageCard cleanupTenantId={mode.cleanupTenantId} tenantId={mode.tenantId} />
      {showAccount ? <SettingsAccountCard /> : null}
    </SettingsFrame>
  );
}
