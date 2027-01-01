import { describe, expect, it, vi } from "vitest";

import type { LocalStore, LocalStoreTransaction } from "./database";
import { LOCAL_STORE_BUSY_TIMEOUT_MS, withExclusiveTransaction } from "./transaction";

describe("withExclusiveTransaction", () => {
  it("sets the busy timeout on the transaction connection before the first write", async () => {
    const calls: string[] = [];
    const transaction: LocalStoreTransaction = {
      execAsync: vi.fn((source: string) => {
        calls.push(`exec:${source}`);
        return Promise.resolve();
      }),
      runAsync: vi.fn((source: string) => {
        calls.push(`run:${source}`);
        return Promise.resolve(undefined);
      }),
    };
    const withExclusiveTransactionAsync = vi.fn(
      async (task: (txn: LocalStoreTransaction) => Promise<void>) => {
        calls.push("begin");
        await task(transaction);
      },
    );
    const database = {
      execAsync: vi.fn(() => Promise.resolve()),
      getAllAsync: vi.fn(() => Promise.resolve([])),
      getFirstAsync: vi.fn(() => Promise.resolve(null)),
      runAsync: vi.fn(() => Promise.resolve()),
      withExclusiveTransactionAsync,
    } as LocalStore;

    await withExclusiveTransaction(database, async (txn) => {
      await txn.runAsync("INSERT INTO categories (id) VALUES (?)", ["category-id"]);
    });

    expect(calls).toEqual([
      "begin",
      `exec:PRAGMA busy_timeout = ${LOCAL_STORE_BUSY_TIMEOUT_MS}`,
      "run:INSERT INTO categories (id) VALUES (?)",
    ]);
    expect(withExclusiveTransactionAsync).toHaveBeenCalledOnce();
  });
});
