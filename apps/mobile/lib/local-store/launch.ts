import { localStoreSupported, openLocalStore } from "./database";

/**
 * Opens and migrates the derived store at launch without letting a failure close the app.
 *
 * The permanent archive lives in its own database, so this secondary store must not block the
 * phone from opening. `openLocalStore` already emits one structured log for the failure; derived
 * features retry on first use and surface their own errors. (Step 1 slice 1 review.)
 */
export async function openLocalStoreForLaunch(): Promise<void> {
  if (!localStoreSupported()) return;
  try {
    await openLocalStore();
  } catch {
    // The failure is already logged once by openLocalStore; launch continues.
  }
}
