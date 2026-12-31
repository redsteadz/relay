import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  demo: {
    openSourceApp: vi.fn(),
    resolveSourceApp: vi.fn(),
  },
  demoEnabled: { value: false },
  logMobileError: vi.fn(),
  nativeOpenSourceApp: vi.fn(),
  nativeResolveSourceApp: vi.fn(),
  platform: { OS: "android" },
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { relayBuildVariant: "sideload" } } },
}));
vi.mock("react-native", () => ({
  PermissionsAndroid: {},
  Platform: dependencies.platform,
}));
vi.mock("./src/RelayDeviceIngressModule", () => ({
  default: {
    openSourceApp: dependencies.nativeOpenSourceApp,
    resolveSourceApp: dependencies.nativeResolveSourceApp,
  },
}));
vi.mock("../../lib/demo/device-ingress", () => ({
  demoDeviceIngress: dependencies.demo,
}));
vi.mock("../../lib/demo/mode", () => ({
  demoModeEnabled: () => dependencies.demoEnabled.value,
}));
vi.mock("../../lib/notification-capture", () => ({
  normalizeNotificationAppChoices: (choices: unknown[]) => choices,
}));
vi.mock("../../lib/observability", () => ({
  logMobileError: dependencies.logMobileError,
}));

import RelayDeviceIngress from "./index";

describe("source app launch bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.platform.OS = "android";
    dependencies.demoEnabled.value = false;
  });

  afterEach(() => {
    dependencies.platform.OS = "ios";
  });

  it("resolves and opens the notification app through the native module", async () => {
    dependencies.nativeResolveSourceApp.mockResolvedValue({
      status: "available",
      packageName: "com.example.chat",
    });
    dependencies.nativeOpenSourceApp.mockResolvedValue({
      status: "opened",
      packageName: "com.example.chat",
    });

    const target = { sourceKind: "notification", applicationId: "com.example.chat" };
    expect(await RelayDeviceIngress.resolveSourceApp(target)).toEqual({
      status: "available",
      packageName: "com.example.chat",
    });
    expect(await RelayDeviceIngress.openSourceApp(target)).toEqual({
      status: "opened",
      packageName: "com.example.chat",
    });
    expect(dependencies.nativeResolveSourceApp).toHaveBeenCalledWith(
      "notification",
      "com.example.chat",
    );
    expect(dependencies.nativeOpenSourceApp).toHaveBeenCalledWith(
      "notification",
      "com.example.chat",
    );
  });

  it("passes an absent application id as null for texts and returns native refusals", async () => {
    dependencies.nativeResolveSourceApp.mockResolvedValue({
      status: "unavailable",
      reason: "missing-app",
    });
    dependencies.nativeOpenSourceApp.mockResolvedValue({
      status: "unavailable",
      reason: "no-launch-screen",
    });

    expect(await RelayDeviceIngress.resolveSourceApp({ sourceKind: "sms" })).toEqual({
      status: "unavailable",
      reason: "missing-app",
    });
    expect(
      await RelayDeviceIngress.openSourceApp({ sourceKind: "notification", applicationId: null }),
    ).toEqual({ status: "unavailable", reason: "no-launch-screen" });
    expect(dependencies.nativeResolveSourceApp).toHaveBeenCalledWith("sms", null);
    expect(dependencies.nativeOpenSourceApp).toHaveBeenCalledWith("notification", null);
  });

  it("reports unsupported-platform off Android without calling native code", async () => {
    dependencies.platform.OS = "ios";

    expect(await RelayDeviceIngress.resolveSourceApp({ sourceKind: "notification" })).toEqual({
      status: "unavailable",
      reason: "unsupported-platform",
    });
    expect(await RelayDeviceIngress.openSourceApp({ sourceKind: "notification" })).toEqual({
      status: "unavailable",
      reason: "unsupported-platform",
    });
    expect(dependencies.nativeResolveSourceApp).not.toHaveBeenCalled();
    expect(dependencies.nativeOpenSourceApp).not.toHaveBeenCalled();
  });

  it("logs unexpected native failures and returns a launch-failed result", async () => {
    dependencies.nativeResolveSourceApp.mockRejectedValue(new Error("synthetic resolve failure"));
    dependencies.nativeOpenSourceApp.mockRejectedValue(new Error("synthetic open failure"));
    const target = { sourceKind: "notification", applicationId: "com.example.chat" };

    expect(await RelayDeviceIngress.resolveSourceApp(target)).toEqual({
      status: "unavailable",
      reason: "launch-failed",
    });
    expect(await RelayDeviceIngress.openSourceApp(target)).toEqual({
      status: "unavailable",
      reason: "launch-failed",
    });
    expect(dependencies.logMobileError).toHaveBeenCalledTimes(2);
    expect(dependencies.logMobileError).toHaveBeenCalledWith(
      "device.resolve_source_app_failed",
      expect.any(Error),
      expect.objectContaining({ operation: "resolveSourceApp" }),
    );
    expect(dependencies.logMobileError).toHaveBeenCalledWith(
      "device.open_source_app_failed",
      expect.any(Error),
      expect.objectContaining({ operation: "openSourceApp" }),
    );
  });

  it("delegates to the demo stand-in when demo mode is on", async () => {
    dependencies.demoEnabled.value = true;
    dependencies.demo.resolveSourceApp.mockResolvedValue({
      status: "available",
      packageName: "com.example.demo",
    });
    dependencies.demo.openSourceApp.mockResolvedValue({
      status: "opened",
      packageName: "com.example.demo",
    });
    const target = { sourceKind: "notification", applicationId: "com.example.demo" };

    expect(await RelayDeviceIngress.resolveSourceApp(target)).toEqual({
      status: "available",
      packageName: "com.example.demo",
    });
    expect(await RelayDeviceIngress.openSourceApp(target)).toEqual({
      status: "opened",
      packageName: "com.example.demo",
    });
    expect(dependencies.nativeResolveSourceApp).not.toHaveBeenCalled();
    expect(dependencies.nativeOpenSourceApp).not.toHaveBeenCalled();
  });
});
