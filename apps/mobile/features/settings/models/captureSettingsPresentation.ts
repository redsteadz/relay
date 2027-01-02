/**
 * What the capture settings show, decided away from the components that render them.
 *
 * The rows here read Android's real state and say it plainly. "Off" means Relay has no notification
 * access, "Paused" means access is granted but saving is paused (and tapping opens the consent that
 * resumes it), and "On" means notifications are being saved. Nothing here decides whether a
 * permission is granted; the rows only map what the device reports.
 */

import { normalizeNotificationAppChoices } from "@/lib/notification-capture";
import type { DeviceCapabilities, SelectableNotificationApp } from "@/modules/relay-device-ingress";

export type CaptureTagTone = "butter" | "coral" | "mint" | "neutral";

export type NotificationAccessStatus = {
  /** What tapping the row does. `none` while the first read is still in flight. */
  action: "none" | "open-settings" | "resume";
  label: string;
  state: "checking" | "unavailable" | "off" | "paused" | "on" | "unknown";
  tone: CaptureTagTone;
};

export function notificationAccessStatus(
  capabilities: DeviceCapabilities | undefined,
  readFailed: boolean,
): NotificationAccessStatus {
  if (capabilities === undefined) {
    return readFailed
      ? { action: "open-settings", label: "Couldn't check", state: "unknown", tone: "coral" }
      : { action: "none", label: "Checking", state: "checking", tone: "neutral" };
  }
  if (capabilities.platform !== "android") {
    return { action: "none", label: "Unavailable", state: "unavailable", tone: "neutral" };
  }
  if (!capabilities.notificationListener) {
    return { action: "open-settings", label: "Off", state: "off", tone: "coral" };
  }
  if (capabilities.notificationCapturePaused) {
    return { action: "resume", label: "Paused", state: "paused", tone: "butter" };
  }
  return { action: "open-settings", label: "On", state: "on", tone: "mint" };
}

/** The count under the Apps row and Apps screen: how many launchable apps are on, and off. */
export function notificationAppsCountLabel(
  totalApps: number | undefined,
  disabledCount: number,
  failed = false,
): string {
  if (failed) return "Could not check apps";
  if (totalApps === undefined) return "Checking...";
  const off = Math.max(disabledCount, 0);
  const on = Math.max(totalApps - off, 0);
  return off > 0 ? `${String(on)} on, ${String(off)} off` : `${String(on)} on`;
}

/**
 * Every app worth listing: the phone's launchable apps plus any saved turned-off package that is
 * no longer installed, so a saved choice never silently disappears from the screen that made it.
 */
export function notificationAppChoices(
  installed: readonly SelectableNotificationApp[],
  disabled: readonly string[],
): SelectableNotificationApp[] {
  const installedPackages = new Set(installed.map((app) => app.packageName));
  return normalizeNotificationAppChoices([
    ...installed,
    ...disabled
      .filter((packageName) => !installedPackages.has(packageName))
      .map((packageName) => ({ label: packageName, packageName })),
  ]);
}

export type BatterySwitchIntent = "request-exemption" | "open-app-info";

/**
 * The Run in background switch is owned by Android, so turning it on asks for the exemption and
 * turning it off opens Relay's App info page, where the exemption can actually be withdrawn.
 */
export function batterySwitchIntent(next: boolean): BatterySwitchIntent {
  return next ? "request-exemption" : "open-app-info";
}

/** The turned-off list after one app is turned on or off. */
export function setAppCaptureEnabled(
  disabled: readonly string[],
  packageName: string,
  enabled: boolean,
): string[] {
  const next = new Set(disabled);
  if (enabled) next.delete(packageName);
  else next.add(packageName);
  return [...next]
    .filter((name) => name.length > 0)
    .sort((left, right) => left.localeCompare(right));
}

/**
 * The Texts row only appears once SMS capture has been used on this phone.
 *
 * It is not a way to start using texts: SMS capture needs a selected contact before it can read
 * anything, so a row here would only be a dead switch for someone who never chose a contact.
 */
export function textsRowVisible(capabilities: DeviceCapabilities | undefined): boolean {
  if (capabilities === undefined || !capabilities.smsAvailable) return false;
  return capabilities.smsPermissionGranted || capabilities.smsAllowedSenders.length > 0;
}

export function textsCaptureOn(capabilities: DeviceCapabilities | undefined): boolean {
  return capabilities?.smsPermissionGranted === true && !capabilities.smsCapturePaused;
}
