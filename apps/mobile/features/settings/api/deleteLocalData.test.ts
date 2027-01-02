import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clearAllCaptureData: vi.fn(),
  clearAllLocalStore: vi.fn(),
  clearDeviceModel: vi.fn(),
  demoClearArchive: vi.fn(),
  demoMode: false,
  notifyArchiveChanged: vi.fn(),
  prepare: vi.fn(),
  syncLocalSortingTaskRegistration: vi.fn(),
}));

vi.mock("@/modules/relay-device-ingress", () => ({
  default: {
    clearAllCaptureData: mocks.clearAllCaptureData,
    prepareNotificationCaptureState: mocks.prepare,
  },
}));
vi.mock("@/lib/local-store", () => ({
  clearAllLocalStore: mocks.clearAllLocalStore,
}));
vi.mock("@/lib/device-semantic-config", () => ({
  clearDeviceSemanticConfig: mocks.clearDeviceModel,
}));
vi.mock("@/lib/background-capture-sync", () => ({
  syncLocalSortingTaskRegistration: mocks.syncLocalSortingTaskRegistration,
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
    mocks.clearAllCaptureData.mockResolvedValue([]);
    mocks.clearAllLocalStore.mockResolvedValue([]);
    mocks.demoMode = false;
    vi.spyOn(Date, "now").mockReturnValue(1_000);
  });

  it("clears every profile on the phone, not only the current one", async () => {
    mocks.clearAllCaptureData.mockResolvedValue(["profile-a", "profile-b"]);
    mocks.clearAllLocalStore.mockResolvedValue(["profile-a", "profile-c"]);

    await deleteAllLocalData({ cleanupTenantId: "cleanup", tenantId: "tenant" });

    expect(mocks.clearAllCaptureData).toHaveBeenCalledOnce();
    expect(mocks.clearAllLocalStore).toHaveBeenCalledOnce();
    const modelClears = (mocks.clearDeviceModel.mock.calls as [string][])
      .map(([profileId]) => profileId)
      .sort();
    expect(modelClears).toEqual(["cleanup", "profile-a", "profile-b", "profile-c", "tenant"]);
    expect(mocks.prepare).toHaveBeenCalledWith("tenant", "cleanup", 1_000);
    expect(mocks.syncLocalSortingTaskRegistration).toHaveBeenCalledOnce();
    expect(mocks.notifyArchiveChanged).toHaveBeenCalledWith("all");
    expect(mocks.demoClearArchive).not.toHaveBeenCalled();
  });

  it("also empties the synthetic demo archive and capture store", async () => {
    mocks.demoMode = true;
    mocks.clearAllCaptureData.mockResolvedValue(["demo-profile"]);

    await deleteAllLocalData({ cleanupTenantId: undefined, tenantId: "tenant" });

    expect(mocks.clearAllCaptureData).toHaveBeenCalledOnce();
    expect(mocks.clearDeviceModel).toHaveBeenCalledWith("demo-profile");
    expect(mocks.demoClearArchive).toHaveBeenCalledOnce();
    expect(mocks.notifyArchiveChanged).toHaveBeenCalledWith("all");
  });
});
