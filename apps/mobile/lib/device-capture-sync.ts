import type { Session } from "@supabase/supabase-js";

import RelayDeviceIngress from "../modules/relay-device-ingress";
import { syncQueuedCaptures } from "./capture-sync";
import { demoModeEnabled } from "./demo/mode";
import { localOnlyBuildEnabled } from "./development-access";
import { deriveArchivedCaptures } from "./device-derivation";
import { registerInstallation } from "./device";

/**
 * The capture pass for local mode, where no account exists.
 *
 * Text messages arrive in the phone's provider rather than a notification Relay is bound to, so a
 * message that lands while Relay is stopped waits in the SMS inbox until something asks to read
 * it. Opening the app and returning to it are those moments. The provider and its consent settings
 * are checked natively, so an unconfigured or paused SMS source is a no-op.
 */
export async function syncLocalDeviceCaptures(tenantId: string): Promise<void> {
  try {
    await RelayDeviceIngress.syncSmsInbox(tenantId);
  } finally {
    // Sorting does not depend on the SMS read, and a failed read must not hide notifications that
    // are already queued on the phone.
    await deriveArchivedCaptures();
  }
}

/** Reads enabled sources, derives what is queued, then uploads a single encrypted queue snapshot. */
export async function syncDeviceCaptures(session: Session): Promise<void> {
  // Nothing is queued in demo mode: a generated capture is derived on the device and lands in the
  // local store directly, so there is no envelope to register a device for or upload.
  if (demoModeEnabled()) return;
  // A local-only build has no server to register with or upload to. Derivation runs on its own
  // signed-out path in the root layout, and this guard keeps `/api/ingest` unreachable even if a
  // session were somehow passed in.
  if (localOnlyBuildEnabled()) return;
  const capabilities = await RelayDeviceIngress.getCapabilities();
  const notificationActive =
    capabilities.notificationListener && !capabilities.notificationCapturePaused;
  const smsActive =
    capabilities.smsAvailable &&
    capabilities.smsPermissionGranted &&
    !capabilities.smsCapturePaused;
  if (!notificationActive && !smsActive) return;

  if (smsActive) await RelayDeviceIngress.syncSmsInbox(session.user.id);

  // Before registration and upload, both of which need the network. The archive keeps every capture
  // even after its queue row is acknowledged, and derivation reads it across every profile, so an
  // offline phone or a signed-out session still learns what arrived.
  await deriveArchivedCaptures();

  const device = await registerInstallation(session.user.id, session.access_token);
  await syncQueuedCaptures(session.user.id, device.id, session.access_token);
}
