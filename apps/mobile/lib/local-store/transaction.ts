/**
 * Exclusive transactions on the local store with the busy timeout applied to their connection.
 *
 * Kept in its own module so callers and tests can import it without pulling in the Expo driver.
 */

import type { LocalStore, LocalStoreTransaction } from "./database";

/**
 * How long a statement waits for a lock held by another connection.
 *
 * Android already opens every SQLite connection with a 2.5 s busy timeout; this raises it for the
 * local store as hardening against lock contention. It is not the fix for an archive read failure
 * whose cause is still unknown.
 */
export const LOCAL_STORE_BUSY_TIMEOUT_MS = 5000;

/**
 * Runs one exclusive transaction with the busy timeout applied to its own connection.
 *
 * `expo-sqlite` opens a new connection for every exclusive transaction, so a timeout set when the
 * store opens belongs only to the main connection. Setting it inside the transaction covers the
 * connection before the first write, in one place for every caller.
 */
export async function withExclusiveTransaction(
  database: LocalStore,
  task: (transaction: LocalStoreTransaction) => Promise<void>,
): Promise<void> {
  await database.withExclusiveTransactionAsync(async (transaction) => {
    await transaction.execAsync(`PRAGMA busy_timeout = ${LOCAL_STORE_BUSY_TIMEOUT_MS}`);
    await task(transaction);
  });
}
