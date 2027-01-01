/**
 * Turns an application back on because a rule saved with it names it.
 *
 * Every app is on by default and only apps turned off are stored (ADR-0027). A rule cannot account
 * for an app the person turned off, so saving an enabled rule that positively names one removes it
 * from the disabled list. A global pause stays paused: this turns the app on, it does not resume
 * capture. When no named app is turned off this makes no native call, so an ordinary save writes
 * nothing.
 */

import { nextNotificationDisabledPackages } from "@/lib/notification-capture";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

export async function enableNamedApplications(
  tenantId: string | undefined,
  applicationIds: readonly string[],
): Promise<void> {
  if (tenantId === undefined || applicationIds.length === 0) return;
  const capabilities = await RelayDeviceIngress.getCapabilities();
  const next = nextNotificationDisabledPackages(
    capabilities.notificationDisabledPackages,
    applicationIds,
  );
  if (next === undefined) return;
  await RelayDeviceIngress.configureNotificationCapture(
    tenantId,
    next,
    capabilities.notificationCapturePaused,
  );
}
