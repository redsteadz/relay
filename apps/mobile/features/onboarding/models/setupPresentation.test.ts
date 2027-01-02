import { describe, expect, it } from "vitest";

import type { DeviceCapabilities } from "@/modules/relay-device-ingress";

import {
  backgroundPermission,
  continueLabel,
  notificationPermission,
  setupComplete,
  visibleRows,
  type BackgroundPermissionInput,
} from "./setupPresentation";

function capabilities(overrides: Partial<DeviceCapabilities> = {}): DeviceCapabilities {
  return {
    buildVariant: "development",
    notificationDisabledPackages: [],
    notificationCapturePaused: true,
    notificationListener: false,
    notificationSilenceKillSwitch: false,
    notificationSilenceMode: "off",
    notificationSilenceRevision: 0,
    notificationSilenceRuleCount: 0,
    platform: "android",
    smsAllowedSenders: [],
    smsAvailable: false,
    smsCapturePaused: true,
    smsPermissionGranted: false,
    smsQueuedCount: 0,
    ...overrides,
  };
}

function battery(overrides: Partial<BackgroundPermissionInput> = {}): BackgroundPermissionInput {
  return { available: true, checking: false, enabled: false, ...overrides };
}

describe("notification permission", () => {
  it("waits on the first capability read", () => {
    expect(notificationPermission(undefined, false).state).toBe("checking");
  });

  it("still offers the control when the read failed", () => {
    expect(notificationPermission(undefined, true).state).toBe("needed");
  });

  it("asks until Android grants listener access", () => {
    expect(notificationPermission(capabilities(), false).state).toBe("needed");
    expect(notificationPermission(capabilities({ notificationListener: true }), false).state).toBe(
      "granted",
    );
  });

  it("is unavailable off Android", () => {
    expect(notificationPermission(capabilities({ platform: "ios" }), false).state).toBe(
      "unavailable",
    );
  });

  it("does not ask for an app list", () => {
    // ADR-0027: every app is on by default. An empty turned-off list is the normal starting state.
    const granted = notificationPermission(
      capabilities({ notificationDisabledPackages: [], notificationListener: true }),
      false,
    );
    expect(setupComplete(granted)).toBe(true);
  });
});

describe("run in background permission", () => {
  it("reports each battery-exemption state", () => {
    expect(backgroundPermission(battery({ available: false })).state).toBe("unavailable");
    expect(backgroundPermission(battery({ checking: true })).state).toBe("checking");
    expect(backgroundPermission(battery()).state).toBe("needed");
    expect(backgroundPermission(battery({ enabled: true })).state).toBe("granted");
  });

  it("has a title and no helper paragraph", () => {
    const row = backgroundPermission(battery());
    expect(row.title).toBe("Run in background");
    expect(row.detail).toBe("");
  });

  it("hides the step on a device that cannot grant it", () => {
    const rows = visibleRows([
      notificationPermission(capabilities({ notificationListener: true }), false),
      backgroundPermission(battery({ available: false })),
    ]);
    expect(rows.map((row) => row.id)).toEqual(["notifications"]);
  });
});

describe("setup completion", () => {
  it("is gated on notification access only", () => {
    const notifications = notificationPermission(capabilities(), false);
    expect(setupComplete(notifications)).toBe(false);
    expect(continueLabel(notifications)).toBe("Waiting for notification access");
  });

  it("allows declining the background exemption", () => {
    const notifications = notificationPermission(
      capabilities({ notificationListener: true }),
      false,
    );
    const background = backgroundPermission(battery({ enabled: false }));
    expect(setupComplete(notifications)).toBe(true);
    expect(background.state).toBe("needed");
  });

  it("lets a device that cannot capture continue", () => {
    const notifications = notificationPermission(capabilities({ platform: "web" }), false);
    expect(setupComplete(notifications)).toBe(true);
    expect(continueLabel(notifications)).toBe("Continue");
  });

  it("says it is checking before the first read lands", () => {
    expect(continueLabel(notificationPermission(undefined, false))).toBe("Checking access");
  });
});
