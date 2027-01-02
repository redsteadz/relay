import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  defineTask: vi.fn(),
  deriveArchivedCaptures: vi.fn(),
  getItem: vi.fn(),
  getStatusAsync: vi.fn(),
  hasLocalSortingWork: vi.fn(),
  isTaskRegisteredAsync: vi.fn(),
  logMobileError: vi.fn(),
  openLocalStore: vi.fn(),
  registerTaskAsync: vi.fn(),
  runLocalFilingPass: vi.fn(),
  setItem: vi.fn(),
  task: undefined as (() => Promise<number>) | undefined,
  taskName: undefined as string | undefined,
  unregisterTaskAsync: vi.fn(),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: dependencies.getItem,
    setItem: dependencies.setItem,
  },
}));

vi.mock("expo-background-task", () => ({
  BackgroundTaskResult: { Failed: 2, Success: 1 },
  BackgroundTaskStatus: { Available: 2, Restricted: 1 },
  getStatusAsync: dependencies.getStatusAsync,
  registerTaskAsync: dependencies.registerTaskAsync,
  unregisterTaskAsync: dependencies.unregisterTaskAsync,
}));

vi.mock("expo-task-manager", () => ({
  defineTask: (name: string, task: () => Promise<number>) => {
    dependencies.defineTask(name, task);
    dependencies.taskName = name;
    dependencies.task = task;
  },
  isTaskRegisteredAsync: dependencies.isTaskRegisteredAsync,
}));

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/features/silence/api/silenceResolution", () => ({
  resolvePendingSilencesForTenant: vi.fn(),
}));
vi.mock("./auth-configuration", () => ({ createConfiguredClient: vi.fn() }));
vi.mock("./demo/mode", () => ({ demoModeEnabled: () => false }));
vi.mock("./device-capture-sync", () => ({ syncDeviceCaptures: vi.fn() }));
vi.mock("./device-derivation", () => ({
  deriveArchivedCaptures: dependencies.deriveArchivedCaptures,
}));
vi.mock("./local-filing", () => ({ runLocalFilingPass: dependencies.runLocalFilingPass }));
vi.mock("./local-store", () => ({
  hasLocalSortingWork: dependencies.hasLocalSortingWork,
  openLocalStore: dependencies.openLocalStore,
}));
vi.mock("./observability", () => ({ logMobileError: dependencies.logMobileError }));

import {
  BACKGROUND_CAPTURE_SYNC_TASK,
  backgroundSyncSupported,
  restoreBackgroundSyncRegistration,
  runBackgroundCaptureSync,
  setBackgroundSyncEnabled,
  syncBackgroundTaskRegistration,
  syncLocalSortingTaskRegistration,
} from "./background-capture-sync";

const originalLocalOnly = process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;

describe("background capture sync registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.getItem.mockResolvedValue(null);
    dependencies.getStatusAsync.mockResolvedValue(2);
    dependencies.isTaskRegisteredAsync.mockResolvedValue(false);
    dependencies.openLocalStore.mockResolvedValue({});
    dependencies.hasLocalSortingWork.mockResolvedValue(false);
    dependencies.deriveArchivedCaptures.mockResolvedValue({
      derived: 0,
      notDerivable: 0,
      skipped: 0,
    });
    dependencies.runLocalFilingPass.mockResolvedValue({ changed: 0, failed: 0, profiles: 0 });
    dependencies.registerTaskAsync.mockResolvedValue(undefined);
    dependencies.unregisterTaskAsync.mockResolvedValue(undefined);
    delete process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
  });

  afterEach(() => {
    if (originalLocalOnly === undefined) {
      delete process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
    } else {
      process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = originalLocalOnly;
    }
  });

  it("defines the task and reports background delivery unsupported in local-only", () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";

    expect(dependencies.taskName).toBe(BACKGROUND_CAPTURE_SYNC_TASK);
    expect(backgroundSyncSupported()).toBe(false);
  });

  it("registers local sorting in local-only when a rule or pending work exists", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    dependencies.hasLocalSortingWork.mockResolvedValue(true);

    await syncLocalSortingTaskRegistration();

    expect(dependencies.openLocalStore).toHaveBeenCalledOnce();
    expect(dependencies.hasLocalSortingWork).toHaveBeenCalledWith(
      {},
      "relay-synthetic-local-development-notification-capture",
    );
    expect(dependencies.getStatusAsync).toHaveBeenCalledOnce();
    expect(dependencies.registerTaskAsync).toHaveBeenCalledWith(BACKGROUND_CAPTURE_SYNC_TASK, {
      minimumInterval: 15,
    });
    expect(dependencies.unregisterTaskAsync).not.toHaveBeenCalled();
  });

  it("leaves an already registered local task alone and does not register one with no work", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    dependencies.hasLocalSortingWork.mockResolvedValue(true);
    dependencies.isTaskRegisteredAsync.mockResolvedValue(true);
    await syncLocalSortingTaskRegistration();
    expect(dependencies.registerTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.unregisterTaskAsync).not.toHaveBeenCalled();

    vi.clearAllMocks();
    dependencies.isTaskRegisteredAsync.mockResolvedValue(true);
    dependencies.hasLocalSortingWork.mockResolvedValue(false);
    await restoreBackgroundSyncRegistration();
    expect(dependencies.unregisterTaskAsync).toHaveBeenCalledWith(BACKGROUND_CAPTURE_SYNC_TASK);
    expect(dependencies.registerTaskAsync).not.toHaveBeenCalled();
  });

  it("unregisters an existing local-only task on launch when no rule or pending work remains", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    dependencies.isTaskRegisteredAsync.mockResolvedValue(true);
    dependencies.hasLocalSortingWork.mockResolvedValue(false);

    await restoreBackgroundSyncRegistration();

    expect(dependencies.unregisterTaskAsync).toHaveBeenCalledOnce();
    expect(dependencies.unregisterTaskAsync).toHaveBeenCalledWith(BACKGROUND_CAPTURE_SYNC_TASK);
    expect(dependencies.registerTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.getStatusAsync).not.toHaveBeenCalled();
  });

  it("logs restricted local background work instead of throwing", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    dependencies.hasLocalSortingWork.mockResolvedValue(true);
    dependencies.getStatusAsync.mockResolvedValue(1);

    await expect(syncLocalSortingTaskRegistration()).resolves.toBeUndefined();

    expect(dependencies.registerTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.logMobileError).toHaveBeenCalledWith(
      "background.local_sorting_restricted",
      expect.any(Error),
      expect.objectContaining({ code: "LOCAL_SORTING_RESTRICTED" }),
    );
  });

  it("logs a registration failure and never throws it", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    dependencies.hasLocalSortingWork.mockResolvedValue(true);
    const failure = new Error("work manager unavailable");
    dependencies.registerTaskAsync.mockRejectedValue(failure);

    await expect(syncLocalSortingTaskRegistration()).resolves.toBeUndefined();

    expect(dependencies.logMobileError).toHaveBeenCalledWith(
      "background.local_sorting_registration_failed",
      failure,
      expect.objectContaining({ code: "LOCAL_SORTING_REGISTRATION_FAILED" }),
    );
  });

  it("leaves the task registration alone when the local work query fails", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    const failure = new Error("database busy");
    dependencies.hasLocalSortingWork.mockRejectedValue(failure);

    await syncLocalSortingTaskRegistration();

    expect(dependencies.isTaskRegisteredAsync).not.toHaveBeenCalled();
    expect(dependencies.registerTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.unregisterTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.logMobileError).toHaveBeenCalledWith(
      "background.local_sorting_work_query_failed",
      failure,
      expect.objectContaining({ code: "LOCAL_SORTING_WORK_QUERY_FAILED" }),
    );
  });

  it("routes local-only syncBackgroundTaskRegistration and setBackgroundSyncEnabled through local work", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    dependencies.hasLocalSortingWork.mockResolvedValue(true);

    await syncBackgroundTaskRegistration(true);
    dependencies.isTaskRegisteredAsync.mockResolvedValue(true);
    await setBackgroundSyncEnabled(false);

    expect(dependencies.registerTaskAsync).toHaveBeenCalledOnce();
    expect(dependencies.unregisterTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.setItem).toHaveBeenCalledWith(
      "relay.background-capture-sync.enabled",
      "disabled",
    );
  });

  it("runs derive and local filing in the headless task for local-only and returns Success", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    const order: string[] = [];
    dependencies.deriveArchivedCaptures.mockImplementation(() => {
      order.push("derive");
      return Promise.resolve({ derived: 1, notDerivable: 0, skipped: 0 });
    });
    dependencies.runLocalFilingPass.mockImplementation(() => {
      order.push("file");
      return Promise.resolve({ changed: 1, failed: 0, profiles: 1 });
    });

    await expect(runBackgroundCaptureSync()).resolves.toBe("sorted");
    expect(order).toEqual(["derive", "file"]);
    expect(dependencies.deriveArchivedCaptures).toHaveBeenCalledWith({
      stopAtFirstUnchangedPage: true,
    });

    const result = await dependencies.task?.();
    expect(result).toBe(1);
    expect(dependencies.taskName).toBe(BACKGROUND_CAPTURE_SYNC_TASK);
  });

  it("fails the headless task and logs when the local passes throw", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    const failure = new Error("derivation exploded");
    dependencies.deriveArchivedCaptures.mockRejectedValue(failure);

    await expect(dependencies.task?.()).resolves.toBe(2);
    expect(dependencies.runLocalFilingPass).not.toHaveBeenCalled();
    expect(dependencies.logMobileError).toHaveBeenCalledWith(
      "background.capture_sync_failed",
      failure,
      expect.objectContaining({ code: "BACKGROUND_CAPTURE_SYNC_FAILED" }),
    );
  });

  it("keeps hosted registration behavior", async () => {
    await setBackgroundSyncEnabled(true);

    expect(dependencies.getStatusAsync).toHaveBeenCalledOnce();
    expect(dependencies.registerTaskAsync).toHaveBeenCalledWith(BACKGROUND_CAPTURE_SYNC_TASK, {
      minimumInterval: 15,
    });
    expect(dependencies.setItem).toHaveBeenCalledWith(
      "relay.background-capture-sync.enabled",
      "enabled",
    );

    vi.clearAllMocks();
    dependencies.getItem.mockResolvedValue(null);
    dependencies.isTaskRegisteredAsync.mockResolvedValue(true);
    await restoreBackgroundSyncRegistration();
    expect(dependencies.unregisterTaskAsync).toHaveBeenCalledWith(BACKGROUND_CAPTURE_SYNC_TASK);

    vi.clearAllMocks();
    dependencies.getStatusAsync.mockResolvedValue(2);
    dependencies.getItem.mockResolvedValue("enabled");
    dependencies.isTaskRegisteredAsync.mockResolvedValue(false);
    await restoreBackgroundSyncRegistration();
    expect(dependencies.registerTaskAsync).toHaveBeenCalledWith(BACKGROUND_CAPTURE_SYNC_TASK, {
      minimumInterval: 15,
    });
  });
});
