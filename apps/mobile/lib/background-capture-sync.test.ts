import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  defineTask: vi.fn(),
  getItem: vi.fn(),
  getStatusAsync: vi.fn(),
  isTaskRegisteredAsync: vi.fn(),
  logMobileError: vi.fn(),
  registerTaskAsync: vi.fn(),
  setItem: vi.fn(),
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
  defineTask: dependencies.defineTask,
  isTaskRegisteredAsync: dependencies.isTaskRegisteredAsync,
}));

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/features/silence/api/silenceResolution", () => ({
  resolvePendingSilencesForTenant: vi.fn(),
}));
vi.mock("./auth-configuration", () => ({ createConfiguredClient: vi.fn() }));
vi.mock("./demo/mode", () => ({ demoModeEnabled: () => false }));
vi.mock("./device-capture-sync", () => ({ syncDeviceCaptures: vi.fn() }));
vi.mock("./observability", () => ({ logMobileError: dependencies.logMobileError }));

import {
  BACKGROUND_CAPTURE_SYNC_TASK,
  backgroundSyncSupported,
  restoreBackgroundSyncRegistration,
  setBackgroundSyncEnabled,
  syncBackgroundTaskRegistration,
} from "./background-capture-sync";

const originalLocalOnly = process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;

describe("background capture sync registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.getItem.mockResolvedValue(null);
    dependencies.getStatusAsync.mockResolvedValue(2);
    dependencies.isTaskRegisteredAsync.mockResolvedValue(false);
    delete process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
  });

  afterEach(() => {
    if (originalLocalOnly === undefined) {
      delete process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
    } else {
      process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = originalLocalOnly;
    }
  });

  it("never registers the task in a local-only build", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";

    expect(backgroundSyncSupported()).toBe(false);
    await setBackgroundSyncEnabled(true);
    await syncBackgroundTaskRegistration(true);
    await restoreBackgroundSyncRegistration();

    expect(dependencies.registerTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.getStatusAsync).not.toHaveBeenCalled();
    expect(dependencies.unregisterTaskAsync).not.toHaveBeenCalled();
  });

  it("unregisters an existing task on local-only launch even when the saved setting is on", async () => {
    process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
    dependencies.getItem.mockResolvedValue("enabled");
    dependencies.isTaskRegisteredAsync.mockResolvedValue(true);

    await restoreBackgroundSyncRegistration();

    expect(dependencies.unregisterTaskAsync).toHaveBeenCalledOnce();
    expect(dependencies.unregisterTaskAsync).toHaveBeenCalledWith(BACKGROUND_CAPTURE_SYNC_TASK);
    expect(dependencies.registerTaskAsync).not.toHaveBeenCalled();
    expect(dependencies.getStatusAsync).not.toHaveBeenCalled();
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
