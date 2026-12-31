import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import { demoClearArchive } from "@/lib/demo/archive";
import { demoModeEnabled } from "@/lib/demo/mode";
import { clearDeviceSemanticConfig } from "@/lib/device-semantic-config";
import { clearAllLocalStore } from "@/lib/local-store";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

export type DeleteLocalDataOptions = {
  cleanupTenantId: string | undefined;
  tenantId: string;
};

/**
 * Removes everything Relay saved on this phone for every profile.
 *
 * The Inbox shows every profile that has used this phone, so deleting only the current one would
 * leave messages behind. The capture archive, queue, retained text, quiet ledger and capture
 * settings are wiped across all profiles, along with every row in the local store and each
 * profile's model credential. Capture state is prepared again afterwards so the app can accept a new
 * capture once the person turns a source back on; nothing is re-enabled by this call.
 */
export async function deleteAllLocalData({
  cleanupTenantId,
  tenantId,
}: DeleteLocalDataOptions): Promise<void> {
  const archiveProfiles = await RelayDeviceIngress.clearAllCaptureData();
  const storeProfiles = await clearAllLocalStore();
  if (demoModeEnabled()) demoClearArchive();
  const profiles = new Set<string>(
    [tenantId, ...archiveProfiles, ...storeProfiles].filter((id) => id.length > 0),
  );
  if (cleanupTenantId !== undefined && cleanupTenantId.length > 0) profiles.add(cleanupTenantId);
  for (const profileId of profiles) await clearDeviceSemanticConfig(profileId);
  await RelayDeviceIngress.prepareNotificationCaptureState(
    tenantId,
    cleanupTenantId,
    Math.max(Date.now(), 1),
  );
  notifyArchiveChanged("all");
}
