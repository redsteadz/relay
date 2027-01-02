import { describe, expect, it } from "vitest";

import type { DeviceCapabilities, SelectableNotificationApp } from "@/modules/relay-device-ingress";

import {
  batterySwitchIntent,
  notificationAccessStatus,
  notificationAppChoices,
  notificationAppsCountLabel,
  setAppCaptureEnabled,
  textsCaptureOn,
  textsRowVisible,
} from "./captureSettingsPresentation";

function capabilities(overrides: Partial<DeviceCapabilities> = {}): DeviceCapabilities {
  return {
    buildVariant: "development",
    notificationDisabledPackages: [],
    notificationCapturePaused: false,
    notificationListener: true,
    notificationSilenceKillSwitch: false,
    notificationSilenceMode: "off",
    notificationSilenceRevision: 0,
    notificationSilenceRuleCount: 0,
    platform: "android",
    smsAllowedSenders: [],
    smsAvailable: true,
    smsCapturePaused: false,
    smsPermissionGranted: false,
    smsQueuedCount: 0,
    ...overrides,
  };
}

describe("notification access row", () => {
  it("checks before the first read and when the read fails", () => {
    const checking = notificationAccessStatus(undefined, false);
    expect(checking.label).toBe("Checking");
    expect(checking.action).toBe("none");
    expect(notificationAccessStatus(undefined, true)).toMatchObject({
      action: "open-settings",
      label: "Couldn't check",
      tone: "coral",
    });
  });

  it("shows the real Android state", () => {
    expect(notificationAccessStatus(capabilities({ notificationListener: false }), false)).toEqual({
      action: "open-settings",
      label: "Off",
      state: "off",
      tone: "coral",
    });
    expect(
      notificationAccessStatus(
        capabilities({ notificationCapturePaused: true, notificationListener: true }),
        false,
      ),
    ).toEqual({ action: "resume", label: "Paused", state: "paused", tone: "butter" });
    expect(notificationAccessStatus(capabilities(), false)).toEqual({
      action: "open-settings",
      label: "On",
      state: "on",
      tone: "mint",
    });
  });

  it("is unavailable off Android", () => {
    expect(notificationAccessStatus(capabilities({ platform: "ios" }), false).state).toBe(
      "unavailable",
    );
  });
});

describe("run in background switch", () => {
  it("asks Android when turned on and opens Relay's App info page when turned off", () => {
    expect(batterySwitchIntent(true)).toBe("request-exemption");
    expect(batterySwitchIntent(false)).toBe("open-app-info");
  });
});

describe("apps count", () => {
  it("reads on and off counts the way the row states them", () => {
    expect(notificationAppsCountLabel(38, 0)).toBe("38 on");
    expect(notificationAppsCountLabel(38, 1)).toBe("37 on, 1 off");
  });

  it("has checking and failed states", () => {
    expect(notificationAppsCountLabel(undefined, 0)).toBe("Checking...");
    expect(notificationAppsCountLabel(undefined, 0, true)).toBe("Could not check apps");
  });
});

describe("app choices", () => {
  const installed: SelectableNotificationApp[] = [
    { label: "Amazon", packageName: "com.amazon" },
    { label: "Slack", packageName: "com.Slack" },
  ];

  it("keeps a saved turned-off app that is no longer installed", () => {
    const choices = notificationAppChoices(installed, ["com.gone.app"]);
    expect(choices.map((app) => app.packageName)).toEqual([
      "com.amazon",
      "com.gone.app",
      "com.Slack",
    ]);
  });

  it("adds and removes turned-off packages without mutating the saved list", () => {
    const saved = ["com.Slack"];
    expect(setAppCaptureEnabled(saved, "com.amazon", false)).toEqual(["com.amazon", "com.Slack"]);
    expect(setAppCaptureEnabled(saved, "com.Slack", true)).toEqual([]);
    expect(saved).toEqual(["com.Slack"]);
  });
});

describe("texts row", () => {
  it("appears only once texts capture has been used", () => {
    expect(textsRowVisible(undefined)).toBe(false);
    expect(textsRowVisible(capabilities({ smsAvailable: false }))).toBe(false);
    expect(
      textsRowVisible(capabilities({ smsAllowedSenders: [], smsPermissionGranted: false })),
    ).toBe(false);
    expect(textsRowVisible(capabilities({ smsPermissionGranted: true }))).toBe(true);
    expect(textsRowVisible(capabilities({ smsAllowedSenders: ["+923001234567"] }))).toBe(true);
  });

  it("reports whether capture is on", () => {
    expect(textsCaptureOn(capabilities({ smsPermissionGranted: true }))).toBe(true);
    expect(
      textsCaptureOn(capabilities({ smsCapturePaused: true, smsPermissionGranted: true })),
    ).toBe(false);
    expect(textsCaptureOn(capabilities())).toBe(false);
  });
});
