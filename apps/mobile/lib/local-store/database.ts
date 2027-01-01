/**
 * Opening, migrating, pruning and clearing the device's derived store.
 *
 * Reads and writes of individual rows are not here. This module owns the database's lifecycle so the
 * feature modules that query it never have to decide whether it is open or how far it is migrated.
 *
 * Android is the only platform that captures, so it is the only platform with anything to derive.
 * `expo-sqlite` does have a web implementation, but opening a store on web would create a second,
 * emptier source of truth for a build that cannot capture, so the store reports itself unavailable
 * there instead -- the same shape as `requireOptionalNativeModule` returning null for the ingress
 * module.
 */

import { AppError } from "@relay/observability";
import type { SQLiteDatabase } from "expo-sqlite";
import { Platform } from "react-native";

import { logMobileError } from "../observability";

import { demoModeEnabled } from "../demo/mode";

import { ensureBuiltInCategories } from "./categories";
import { LOCAL_STORE_DATABASE_NAME, LOCAL_STORE_MIGRATIONS, LOCAL_STORE_TABLES } from "./schema";
import { openSqliteDatabase } from "./driver";
import { LOCAL_STORE_BUSY_TIMEOUT_MS, withExclusiveTransaction } from "./transaction";
import type { PruneBounds } from "./retention";

/**
 * The slice of `expo-sqlite` this store uses.
 *
 * Declared structurally rather than aliasing `SQLiteDatabase` so the statements themselves can be
 * executed against any SQLite in a test. The assertion below keeps the two from drifting: if
 * `expo-sqlite` changes one of these signatures, this file stops compiling rather than the store
 * failing on a device.
 */
export type LocalStoreTransaction = {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params: SqlParameter[]): Promise<unknown>;
};

export type LocalStore = {
  execAsync(source: string): Promise<void>;
  getAllAsync<Row>(source: string, params: SqlParameter[]): Promise<Row[]>;
  getFirstAsync<Row>(source: string, params: SqlParameter[]): Promise<Row | null>;
  runAsync(source: string, params: SqlParameter[]): Promise<unknown>;
  withExclusiveTransactionAsync(task: (txn: LocalStoreTransaction) => Promise<void>): Promise<void>;
};

/** What a statement may be bound to. Blobs are deliberately absent: this store holds no ciphertext. */
export type SqlParameter = number | string | null;

// A compile-time check that the real database still satisfies the narrowed contract.
const _satisfiesLocalStore = (database: SQLiteDatabase): LocalStore => database;
void _satisfiesLocalStore;

export function localStoreSupported(): boolean {
  return Platform.OS !== "web";
}

function localStoreError(cause: unknown, operation: string, code: string): AppError {
  const normalized = new AppError("Local store operation failed", {
    category: "database",
    cause,
    code,
    integration: "expo-sqlite",
    operation,
    retryable: false,
  });
  logMobileError("database.local_store_failed", normalized, {
    code: normalized.code,
    integration: "expo-sqlite",
    operation,
  });
  return normalized;
}

/**
 * Applies every migration the database has not yet run, each in its own transaction.
 *
 * `user_version` is read and written inside the same exclusive transaction as the statements it
 * describes, so a process killed mid-migration resumes at the step it had actually completed rather
 * than at the one it had started.
 */
export async function migrateLocalStore(database: LocalStore): Promise<number> {
  const row = await database.getFirstAsync<{ user_version: number }>("PRAGMA user_version", []);
  let version = row?.user_version ?? 0;

  for (let index = version; index < LOCAL_STORE_MIGRATIONS.length; index += 1) {
    const statements = LOCAL_STORE_MIGRATIONS[index] ?? [];
    const next = index + 1;
    await withExclusiveTransaction(database, async (transaction) => {
      for (const statement of statements) await transaction.execAsync(statement);
      // PRAGMA does not accept a bound parameter, and `next` is a loop index over a module constant.
      await transaction.execAsync(`PRAGMA user_version = ${next}`);
    });
    version = next;
  }

  return version;
}

let opening: Promise<LocalStore> | undefined;

/**
 * The store, opened once per process and migrated before first use.
 *
 * A failed open clears the memo so a later attempt can retry rather than resolving the same
 * rejection for the lifetime of the app.
 */
export function openLocalStore(): Promise<LocalStore> {
  if (!localStoreSupported()) {
    return Promise.reject(
      localStoreError(undefined, "openLocalStore", "LOCAL_STORE_UNSUPPORTED_PLATFORM"),
    );
  }
  opening ??= (async () => {
    const database = await openSqliteDatabase(LOCAL_STORE_DATABASE_NAME);
    // Write-ahead logging so a capture arriving while the inbox reads does not block on it, and
    // foreign-key enforcement left off deliberately: retention deletes a capture's children
    // explicitly so the order is visible here rather than implied by the schema. The busy timeout
    // is hardening for the main connection; each exclusive transaction sets its own in
    // `withExclusiveTransaction`.
    await database.execAsync("PRAGMA journal_mode = WAL");
    await database.execAsync(`PRAGMA busy_timeout = ${LOCAL_STORE_BUSY_TIMEOUT_MS}`);
    await migrateLocalStore(database);
    return database;
  })().catch((error: unknown) => {
    opening = undefined;
    throw localStoreError(error, "openLocalStore", "LOCAL_STORE_OPEN_FAILED");
  });
  return opening;
}

/**
 * Retention is disabled in step 1: only an explicit action by the person deletes local rows.
 *
 * Kept as a no-op so callers and the durability tests can assert that age and count no longer
 * remove anything while the reading slices move to the permanent archive.
 */
export function pruneLocalStore(
  database: LocalStore,
  tenantId: string,
  now = Date.now(),
  bounds: PruneBounds = {},
): Promise<number> {
  void database;
  void tenantId;
  void now;
  void bounds;
  return Promise.resolve(0);
}

/**
 * Removes everything this store holds for one tenant.
 *
 * Only called by an explicit account deletion. Signing out and switching accounts never call this:
 * derived rows stay on the phone alongside the permanent archive.
 *
 * Rows are deleted per tenant rather than the file being dropped, because one file serves every
 * tenant that has signed in on this device, exactly as `relay-capture.db` does.
 */
export async function clearLocalStoreTenant(database: LocalStore, tenantId: string): Promise<void> {
  try {
    await withExclusiveTransaction(database, async (transaction) => {
      for (const table of LOCAL_STORE_TABLES) {
        await transaction.runAsync(`DELETE FROM ${table} WHERE tenant_id = ?`, [tenantId]);
      }
    });
  } catch (error: unknown) {
    throw localStoreError(error, "clearLocalStoreTenant", "LOCAL_STORE_CLEAR_FAILED");
  }
}

/**
 * Opens the store if this platform has one and clears the tenant. Used only by explicit deletion.
 *
 * The ten built-in categories are added again in the same action, so Delete all data leaves a
 * usable phone rather than an empty category list until something happens to read categories.
 * A failure to seed is already logged and does not undo the successful clear; the next category
 * read or launch retries the seed.
 */
export async function clearLocalStoreForTenant(tenantId: string): Promise<void> {
  if (!localStoreSupported()) return;
  const database = await openLocalStore();
  await clearLocalStoreTenant(database, tenantId);
  if (demoModeEnabled()) return;
  try {
    await ensureBuiltInCategories(database, tenantId);
  } catch {
    // ensureBuiltInCategories logs its own terminal failure.
  }
}

/**
 * Removes every profile from this store and returns the profile ids it held.
 *
 * Delete all data must clear every profile the Inbox shows, not only the one signed in now, so this
 * empties every table in one transaction instead of filtering by tenant. The ids are returned so
 * callers can clear per-profile secrets stored outside SQLite too.
 */
export async function clearAllLocalStoreTenants(database: LocalStore): Promise<string[]> {
  try {
    const tenantIds = new Set<string>();
    for (const table of LOCAL_STORE_TABLES) {
      const rows = await database.getAllAsync<{ tenant_id: string | null }>(
        `SELECT DISTINCT tenant_id FROM ${table}`,
        [],
      );
      for (const row of rows) {
        if (typeof row.tenant_id === "string" && row.tenant_id.length > 0) {
          tenantIds.add(row.tenant_id);
        }
      }
    }
    await withExclusiveTransaction(database, async (transaction) => {
      for (const table of LOCAL_STORE_TABLES) {
        await transaction.runAsync(`DELETE FROM ${table}`, []);
      }
    });
    return [...tenantIds].sort();
  } catch (error: unknown) {
    throw localStoreError(error, "clearAllLocalStoreTenants", "LOCAL_STORE_CLEAR_ALL_FAILED");
  }
}

/**
 * Opens the store, clears every profile, and adds the built-in categories back for each profile it
 * held. Returns [] on platforms without a local store.
 *
 * Delete all data leaves each profile usable with its ten built-ins, not an empty category list,
 * and a failure to seed one profile does not undo the clear or stop the others. The seeding happens
 * here rather than in `clearAllLocalStoreTenants`, whose callers (and durability tests) expect the
 * table wipe itself to leave every table empty.
 */
export async function clearAllLocalStore(): Promise<string[]> {
  if (!localStoreSupported()) return [];
  const database = await openLocalStore();
  const tenantIds = await clearAllLocalStoreTenants(database);
  if (demoModeEnabled()) return tenantIds;
  for (const tenantId of tenantIds) {
    try {
      await ensureBuiltInCategories(database, tenantId);
    } catch {
      // ensureBuiltInCategories logs its own terminal failure; the next launch or read retries.
    }
  }
  return tenantIds;
}
