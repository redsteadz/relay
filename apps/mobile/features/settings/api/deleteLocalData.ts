import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import { demoClearArchive } from "@/lib/demo/archive";
import { demoModeEnabled } from "@/lib/demo/mode";
import { clearDeviceSemanticConfig } from "@/lib/device-semantic-config";
import { clearLocalStoreForTenant } from "@/lib/local-store";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

export type DeleteLocalDataOptions = {
  cleanupTenantId: string | undefined;
  tenantId: string;
};

/**
 * Removes everything Relay saved on this phone for the current tenant.
 *
 * The capture archive, queue, content, settings and local derived store are cleared, along with
 * the device model credential. Capture state is prepared again afterwards so the app can accept a
 * new capture once the person turns a source back on; nothing is re-enabled by this call.
 */
export async function deleteAllLocalData({
  cleanupTenantId,
  tenantId,
}: DeleteLocalDataOptions): Promise<void> {
  await RelayDeviceIngress.clearCaptureQueue(tenantId);
  if (demoModeEnabled()) demoClearArchive();
  await clearLocalStoreForTenant(tenantId);
  await clearDeviceSemanticConfig(tenantId);
  await RelayDeviceIngress.prepareNotificationCaptureState(
    tenantId,
    cleanupTenantId,
    Math.max(Date.now(), 1),
  );
  notifyArchiveChanged("all");
}
