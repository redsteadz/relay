import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import { syncLocalSortingTaskRegistration } from "@/lib/background-capture-sync";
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
 * leave messages behind. The capture archive, queue, retained text and quiet ledger are wiped across
 * all profiles, along with every row in the local store and each profile's model credential. The
 * apps a person turned off and any capture pause are kept, so deleting data does not restart
 * capture for every app; capture state is prepared again afterwards for the current profile.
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
  await syncLocalSortingTaskRegistration();
  notifyArchiveChanged("all");
}
