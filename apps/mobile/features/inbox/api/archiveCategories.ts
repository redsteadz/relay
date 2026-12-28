import { AppError } from "@relay/observability";

import { DEMO_ARCHIVE_CATEGORIES } from "@/lib/demo/archive";
import { demoModeEnabled } from "@/lib/demo/mode";
import { localStoreSupported, openLocalStore } from "@/lib/local-store";
import { logMobileError } from "@/lib/observability";

import type { BentoCategoryOption } from "../models/archiveInboxPresentation";

type CategoryRow = { id: string; name: string; slug: string };

/**
 * The categories the local archive can name, read from every profile on the phone.
 *
 * Categories live in `relay-local.db` alongside derived rows. The archive read joins one onto each
 * message; this answers the filter sheet and the Categories list even when the currently loaded
 * page has no message in a category yet. A missing table or unreadable store is not an error the
 * inbox should fail over, so it is logged once here and answered with an empty list.
 */
export async function listArchiveCategories(): Promise<BentoCategoryOption[]> {
  if (demoModeEnabled()) return [...DEMO_ARCHIVE_CATEGORIES];
  if (!localStoreSupported()) return [];
  try {
    const database = await openLocalStore();
    const rows = await database.getAllAsync<CategoryRow>(
      "SELECT id, name, slug FROM categories ORDER BY name COLLATE NOCASE",
      [],
    );
    const seen = new Set<string>();
    const categories: BentoCategoryOption[] = [];
    for (const row of rows) {
      if (row.id.length === 0 || seen.has(row.id)) continue;
      seen.add(row.id);
      categories.push({ id: row.id, name: row.name, slug: row.slug });
    }
    return categories;
  } catch (error: unknown) {
    const normalized =
      error instanceof AppError
        ? error
        : new AppError("Archive categories read failed", {
            category: "database",
            cause: error,
            code: "ARCHIVE_CATEGORIES_READ_FAILED",
            integration: "expo-sqlite",
            operation: "listArchiveCategories",
            retryable: false,
          });
    logMobileError("database.archive_categories_read_failed", normalized, {
      code: normalized.code,
      integration: "expo-sqlite",
      operation: "listArchiveCategories",
    });
    return [];
  }
}
