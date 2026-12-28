import { Linking } from "react-native";

import { logMobileError } from "./observability";

/**
 * Opens the device's settings for Relay, where storage use can be checked and freed.
 *
 * Shared by the inbox's storage banners and the startup storage-full state so both controls lead to
 * the same place. A failure is logged once here and leaves the screen as it was.
 */
export function openStorageSettings(): void {
  void Linking.openSettings().catch((error: unknown) => {
    logMobileError("ui.storage_settings_open_failed", error, {
      code: "STORAGE_SETTINGS_OPEN_FAILED",
      integration: "react-native-linking",
      operation: "openSettings",
    });
  });
}
