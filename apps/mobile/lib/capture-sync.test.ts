import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getReadyCaptures = vi.hoisted(() => vi.fn());
const acknowledgeCapture = vi.hoisted(() => vi.fn());
const failCapture = vi.hoisted(() => vi.fn());

vi.mock("../modules/relay-device-ingress", () => ({
  default: { acknowledgeCapture, failCapture, getReadyCaptures },
}));

import { syncQueuedCaptures } from "./capture-sync";

const tenantId = "relay-synthetic-local-development-notification-capture";

describe("syncQueuedCaptures", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getReadyCaptures.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("never posts to /api/ingest in a local-only build", async () => {
    vi.stubEnv("EXPO_PUBLIC_RELAY_LOCAL_ONLY", "enabled");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      syncQueuedCaptures(tenantId, "synthetic-device", "synthetic-token"),
    ).resolves.toEqual({ acknowledged: 0, failed: 0, pending: 0 });

    expect(getReadyCaptures).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drains the queue when the flag is off", async () => {
    vi.stubEnv("EXPO_PUBLIC_RELAY_LOCAL_ONLY", "disabled");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await syncQueuedCaptures(tenantId, "synthetic-device", "synthetic-token");

    expect(getReadyCaptures).toHaveBeenCalledWith(tenantId, expect.any(Number));
  });
});
