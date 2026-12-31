import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clearCaptureQueue: vi.fn(),
  clearDeviceModel: vi.fn(),
  clearLocalStore: vi.fn(),
  demoClearArchive: vi.fn(),
  demoMode: false,
  notifyArchiveChanged: vi.fn(),
  prepare: vi.fn(),
}));

vi.mock("@/modules/relay-device-ingress", () => ({
  default: {
    clearCaptureQueue: mocks.clearCaptureQueue,
    prepareNotificationCaptureState: mocks.prepare,
  },
}));
vi.mock("@/lib/local-store", () => ({
  clearLocalStoreForTenant: mocks.clearLocalStore,
}));
vi.mock("@/lib/device-semantic-config", () => ({
  clearDeviceSemanticConfig: mocks.clearDeviceModel,
}));
vi.mock("@/lib/archive-change-signal", () => ({
  notifyArchiveChanged: mocks.notifyArchiveChanged,
}));
vi.mock("@/lib/demo/mode", () => ({ demoModeEnabled: () => mocks.demoMode }));
vi.mock("@/lib/demo/archive", () => ({ demoClearArchive: mocks.demoClearArchive }));

import { deleteAllLocalData } from "./deleteLocalData";

describe("deleteAllLocalData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.demoMode = false;
    vi.spyOn(Date, "now").mockReturnValue(1_000);
  });

  it("clears the archive, local store, device model and prepares capture again", async () => {
    await deleteAllLocalData({ cleanupTenantId: "cleanup", tenantId: "tenant" });

    expect(mocks.clearCaptureQueue).toHaveBeenCalledWith("tenant");
    expect(mocks.clearLocalStore).toHaveBeenCalledWith("tenant");
    expect(mocks.clearDeviceModel).toHaveBeenCalledWith("tenant");
    expect(mocks.prepare).toHaveBeenCalledWith("tenant", "cleanup", 1_000);
    expect(mocks.notifyArchiveChanged).toHaveBeenCalledWith("all");
    expect(mocks.demoClearArchive).not.toHaveBeenCalled();
  });

  it("also empties the synthetic demo archive", async () => {
    mocks.demoMode = true;

    await deleteAllLocalData({ cleanupTenantId: undefined, tenantId: "tenant" });

    expect(mocks.demoClearArchive).toHaveBeenCalledOnce();
    expect(mocks.notifyArchiveChanged).toHaveBeenCalledWith("all");
  });
});
