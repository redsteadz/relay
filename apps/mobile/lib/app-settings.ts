import { Linking } from "react-native";

import { logMobileError } from "./observability";

/**
 * Opens Android's App info page for Relay, where the battery exemption and other system grants can
 * be changed. A failure is logged once and leaves the screen as it was.
 *
 * "Run in background" is owned by Android, so the Settings switch cannot turn the exemption off
 * itself: turning it off sends the person here to change it.
 */
export async function openAppInfoSettings(): Promise<void> {
  try {
    await Linking.openSettings();
  } catch (error: unknown) {
    logMobileError("ui.app_settings_open_failed", error, {
      code: "APP_SETTINGS_OPEN_FAILED",
      integration: "react-native-linking",
      operation: "openSettings",
    });
  }
}
