import { afterEach, describe, expect, it, vi } from "vitest";

const openSqliteDatabase = vi.hoisted(() => vi.fn());

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("./driver", () => ({ openSqliteDatabase }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000001" }));

const { openLocalStoreForLaunch } = await import("./launch");

afterEach(() => {
  vi.restoreAllMocks();
  openSqliteDatabase.mockReset();
});

describe("openLocalStoreForLaunch", () => {
  it("logs one failure and lets the app open when the derived store cannot be opened", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    openSqliteDatabase.mockRejectedValueOnce(new Error("synthetic sqlite detail"));

    await expect(openLocalStoreForLaunch()).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledOnce();
    const payload = JSON.parse(logged.mock.calls[0]?.[0] as string) as {
      event: string;
      level: string;
      error: { code: string };
    };
    expect(payload).toMatchObject({
      event: "database.local_store_failed",
      level: "error",
      error: { code: "LOCAL_STORE_OPEN_FAILED" },
    });
    expect(logged.mock.calls[0]?.[0]).not.toContain("synthetic sqlite detail");
  });

  it("opens and migrates the derived store when it works", async () => {
    const database = {
      execAsync: vi.fn(() => Promise.resolve()),
      getAllAsync: vi.fn(() => Promise.resolve([])),
      getFirstAsync: vi.fn(() => Promise.resolve({ user_version: 3 })),
      runAsync: vi.fn(() => Promise.resolve()),
      withExclusiveTransactionAsync: vi.fn(() => Promise.resolve()),
    };
    openSqliteDatabase.mockResolvedValueOnce(database);

    await expect(openLocalStoreForLaunch()).resolves.toBeUndefined();

    expect(openSqliteDatabase).toHaveBeenCalledOnce();
    expect(database.execAsync).toHaveBeenCalledWith("PRAGMA journal_mode = WAL");
    expect(database.execAsync).toHaveBeenCalledWith("PRAGMA busy_timeout = 5000");
  });
});
