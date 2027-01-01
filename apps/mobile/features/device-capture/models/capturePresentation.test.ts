import { describe, expect, it } from "vitest";

import type { DeviceCapabilities } from "@/modules/relay-device-ingress";

import {
  captureSwitchCopy,
  notificationControlIntent,
  notificationStatus,
  savedNotificationAppsNotice,
  smsControlIntent,
  smsStatus,
} from "./capturePresentation";

const base: DeviceCapabilities = {
  buildVariant: "development",
  notificationAllowedPackages: ["com.example.app"],
  notificationCapturePaused: true,
  notificationListener: false,
  notificationSilenceKillSwitch: true,
  notificationSilenceMode: "off",
  notificationSilenceRevision: 0,
  notificationSilenceRuleCount: 0,
  platform: "android",
  smsAllowedSenders: ["+15551234567"],
  smsAvailable: true,
  smsCapturePaused: true,
  smsPermissionGranted: false,
  smsQueuedCount: 0,
};

describe("source presentation", () => {
  it("maps permission and pause controls from native capability state", () => {
    expect(notificationControlIntent(base)).toBe("authorize");
    expect(notificationStatus(base).label).toBe("No access");
    expect(notificationControlIntent({ ...base, notificationListener: true })).toBe("resume");
    expect(
      notificationControlIntent({
        ...base,
        notificationCapturePaused: false,
        notificationListener: true,
      }),
    ).toBe("pause");
    expect(smsControlIntent(base)).toBe("authorize");
    expect(smsControlIntent({ ...base, smsPermissionGranted: true })).toBe("resume");
    expect(
      smsControlIntent({
        ...base,
        smsCapturePaused: false,
        smsPermissionGranted: true,
      }),
    ).toBe("pause");
  });

  it("says No access on the switch, not Paused, when Android has not granted access", () => {
    for (const source of ["notifications", "sms"] as const) {
      const intent =
        source === "notifications" ? notificationControlIntent(base) : smsControlIntent(base);
      expect(captureSwitchCopy(source, intent).label).toBe("No access");
    }
    // The switch and the status label above it describe one state, so they must agree.
    expect(captureSwitchCopy("notifications", notificationControlIntent(base)).label).toBe(
      notificationStatus(base).label,
    );
    expect(captureSwitchCopy("sms", smsControlIntent(base)).label).toBe(smsStatus(base).label);
  });

  it("keeps Paused for a pause the reader chose, and claims nothing before the first read", () => {
    const granted = { ...base, notificationListener: true, smsPermissionGranted: true };
    expect(captureSwitchCopy("notifications", notificationControlIntent(granted)).label).toBe(
      "Paused",
    );
    expect(captureSwitchCopy("sms", smsControlIntent(granted)).label).toBe("Paused");
    expect(
      captureSwitchCopy(
        "notifications",
        notificationControlIntent({ ...granted, notificationCapturePaused: false }),
      ).label,
    ).toBe("Capturing");
    expect(captureSwitchCopy("notifications", undefined)).toEqual({ label: "Checking access" });
  });

  it("preserves the required unsupported SMS label", () => {
    expect(smsStatus({ ...base, smsAvailable: false }).label).toBe("NOT IN THIS BUILD");
  });
});

describe("saved notification apps notice", () => {
  const granted = { ...base, notificationListener: true };

  it("says saving is still paused after Save apps while the Paused switch and its consent remain", () => {
    const notice = savedNotificationAppsNotice(true, granted);
    expect(notice).toContain("Apps saved.");
    expect(notice).toContain("Saving is still paused.");
    expect(notice).toContain("switch");
    expect(notice).toContain("consent");
    // The control the notice points at is the Paused switch, and turning it on opens consent.
    const intent = notificationControlIntent(granted);
    expect(intent).toBe("resume");
    expect(notificationStatus(granted).label).toBe("Paused");
    expect(captureSwitchCopy("notifications", intent)).toMatchObject({
      hint: "Opens the consent notice before capture resumes",
      label: "Paused",
    });
  });

  it("stays quiet until Manage apps has just saved and capabilities have arrived", () => {
    expect(savedNotificationAppsNotice(false, granted)).toBeUndefined();
    expect(savedNotificationAppsNotice(true, undefined)).toBeUndefined();
  });

  it("does not claim saving is paused when capture is active or has no Android access", () => {
    expect(
      savedNotificationAppsNotice(true, { ...granted, notificationCapturePaused: false }),
    ).toBeUndefined();
    expect(savedNotificationAppsNotice(true, base)).toBeUndefined();
    expect(
      savedNotificationAppsNotice(true, { ...granted, notificationAllowedPackages: [] }),
    ).toBeUndefined();
  });
});
