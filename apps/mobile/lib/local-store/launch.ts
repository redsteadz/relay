import { demoModeEnabled } from "../demo/mode";

import { ensureBuiltInCategories } from "./categories";
import { localStoreSupported, openLocalStore } from "./database";

/**
 * Opens and migrates the derived store at launch without letting a failure close the app.
 *
 * The permanent archive lives in its own database, so this secondary store must not block the
 * phone from opening. It also seeds the ten built-in categories for the active profile and every
 * profile with derived rows, so a fresh install and Delete all data both show categories before
 * anything opens a category screen. `openLocalStore` and category seeding log their own failures;
 * launch continues and the lazy category reads retry. (Step 1 slice 1 review.)
 */
export async function openLocalStoreForLaunch(tenantId?: string): Promise<void> {
  if (!localStoreSupported()) return;
  try {
    const database = await openLocalStore();
    // A demo build carries the same application id as a real one and must not touch the real
    // install's categories; its data comes from the demo store instead.
    if (!demoModeEnabled()) {
      const profiles = new Set<string>();
      if (tenantId !== undefined && tenantId.length > 0) profiles.add(tenantId);
      try {
        const rows = await database.getAllAsync<{ profile_id: string }>(
          "SELECT DISTINCT tenant_id AS profile_id FROM source_items",
          [],
        );
        for (const row of rows) profiles.add(row.profile_id);
      } catch {
        // A missing or unreadable derived table is retried through the normal read paths.
      }
      for (const profileId of profiles) {
        try {
          await ensureBuiltInCategories(database, profileId);
        } catch {
          // Already logged; another profile and lazy category reads still continue.
        }
      }
    }
  } catch {
    // The failure is already logged once by openLocalStore; launch continues.
  }
}
