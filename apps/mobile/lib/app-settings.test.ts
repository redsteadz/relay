import { beforeEach, describe, expect, it, vi } from "vitest";

const reactNative = vi.hoisted(() => ({
  openSettings: vi.fn<() => Promise<void>>(),
}));
vi.mock("react-native", () => ({
  Linking: { openSettings: reactNative.openSettings },
}));

const logMobileError = vi.hoisted(() => vi.fn());
vi.mock("./observability", () => ({ logMobileError }));

const { openAppInfoSettings } = await import("./app-settings");

beforeEach(() => {
  vi.clearAllMocks();
  reactNative.openSettings.mockResolvedValue(undefined);
});

describe("opening Relay's App info page", () => {
  it("opens Android's settings for Relay through Linking.openSettings", async () => {
    await openAppInfoSettings();
    expect(reactNative.openSettings).toHaveBeenCalledOnce();
    expect(logMobileError).not.toHaveBeenCalled();
  });

  it("logs a failure and resolves when Android settings cannot be opened", async () => {
    const failure = new Error("no activity");
    reactNative.openSettings.mockRejectedValueOnce(failure);
    await expect(openAppInfoSettings()).resolves.toBeUndefined();
    expect(logMobileError).toHaveBeenCalledWith("ui.app_settings_open_failed", failure, {
      code: "APP_SETTINGS_OPEN_FAILED",
      integration: "react-native-linking",
      operation: "openSettings",
    });
  });
});
