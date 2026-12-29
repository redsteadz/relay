import { describe, expect, it } from "vitest";

import {
  canEnterApp,
  canEnterSignIn,
  localDevelopmentAccessEnabled,
  localDiagnosticsDisabled,
  localOnlyBuildEnabled,
  localOnlyOpensOnInbox,
  notificationCaptureMode,
  notificationCaptureTenantId,
} from "./development-access";

describe("debug-only local access", () => {
  it("keeps sign-in reachable while local development access opens the app shell", () => {
    expect(canEnterApp(false, true)).toBe(true);
    expect(canEnterSignIn(false)).toBe(true);
    expect(canEnterSignIn(true)).toBe(false);
  });

  it("enters the app and assigns a stable synthetic Android capture tenant in development", () => {
    const localAccess = localDevelopmentAccessEnabled(true, "development");
    expect(canEnterApp(false, localAccess)).toBe(true);
    expect(notificationCaptureTenantId(undefined, localAccess, "android")).toBe(
      "relay-synthetic-local-development-notification-capture",
    );
  });

  it("does not bypass authentication in development-profile release builds", () => {
    const localAccess = localDevelopmentAccessEnabled(false, "development");
    expect(canEnterApp(false, localAccess)).toBe(false);
    expect(notificationCaptureTenantId(undefined, localAccess, "android")).toBeUndefined();
  });

  it("uses the same local diagnostic tenant in sideload debug builds", () => {
    const localAccess = localDevelopmentAccessEnabled(true, "sideload");
    expect(canEnterApp(false, localAccess)).toBe(true);
    expect(notificationCaptureTenantId(undefined, localAccess, "android")).toBe(
      "relay-synthetic-local-development-notification-capture",
    );
  });

  it("does not bypass authentication in sideload release builds", () => {
    const localAccess = localDevelopmentAccessEnabled(false, "sideload");
    expect(canEnterApp(false, localAccess)).toBe(false);
    expect(notificationCaptureTenantId(undefined, localAccess, "android")).toBeUndefined();
  });

  it("keeps a debug diagnostic build on the authenticated release path", () => {
    const localAccess = localDevelopmentAccessEnabled(true, "sideload", true);
    expect(localAccess).toBe(false);
    expect(canEnterApp(false, localAccess)).toBe(false);
    expect(notificationCaptureTenantId(undefined, localAccess, "android")).toBeUndefined();
  });

  it("never prepares the synthetic tenant for a signed-in diagnostic build", () => {
    const localAccess = localDevelopmentAccessEnabled(true, "sideload", true);
    const mode = notificationCaptureMode("208455fe-user", localAccess, "android");
    expect(mode.developmentLocal).toBe(false);
    expect(mode.tenantId).toBe("208455fe-user");
  });

  it("disables local diagnostics only for the explicit build flag", () => {
    const original = process.env.EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS;
    try {
      process.env.EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS = "disabled";
      expect(localDiagnosticsDisabled()).toBe(true);
      delete process.env.EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS;
      expect(localDiagnosticsDisabled()).toBe(false);
    } finally {
      if (original === undefined) delete process.env.EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS;
      else process.env.EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS = original;
    }
  });

  it("does not expose the synthetic capture tenant on unsupported platforms", () => {
    expect(notificationCaptureTenantId(undefined, true, "ios")).toBeUndefined();
    expect(notificationCaptureTenantId(undefined, true, "web")).toBeUndefined();
  });

  it("preserves authenticated access and tenant identity in every build", () => {
    const tenantId = "638ce145-a77d-4c32-b798-cb398e881fc9";
    expect(canEnterApp(true, false)).toBe(true);
    expect(notificationCaptureTenantId(tenantId, false, "android")).toBe(tenantId);
    expect(notificationCaptureTenantId(tenantId, true, "android")).toBe(tenantId);
  });

  it("preserves synthetic state only for unauthenticated Android local development", () => {
    expect(notificationCaptureMode(undefined, true, "android")).toEqual({
      cleanupTenantId: undefined,
      developmentLocal: true,
      stateKey: "development-local",
      tenantId: "relay-synthetic-local-development-notification-capture",
    });
  });

  it.each([
    { authenticatedTenantId: undefined, localAccess: false },
    {
      authenticatedTenantId: "638ce145-a77d-4c32-b798-cb398e881fc9",
      localAccess: false,
    },
    {
      authenticatedTenantId: "638ce145-a77d-4c32-b798-cb398e881fc9",
      localAccess: true,
    },
  ])(
    "cleans synthetic Android state outside unauthenticated local development: %o",
    ({ authenticatedTenantId, localAccess }) => {
      const mode = notificationCaptureMode(authenticatedTenantId, localAccess, "android");
      expect(mode.cleanupTenantId).toBe("relay-synthetic-local-development-notification-capture");
      expect(mode.developmentLocal).toBe(false);
    },
  );

  it("uses a new state key and fresh authenticated tenant after local sign-in", () => {
    const local = notificationCaptureMode(undefined, true, "android");
    const authenticated = notificationCaptureMode(
      "638ce145-a77d-4c32-b798-cb398e881fc9",
      true,
      "android",
    );

    expect(authenticated.stateKey).not.toBe(local.stateKey);
    expect(authenticated.tenantId).toBe("638ce145-a77d-4c32-b798-cb398e881fc9");
    expect(authenticated.cleanupTenantId).toBe(
      "relay-synthetic-local-development-notification-capture",
    );
  });

  it("does not expose synthetic cleanup identity to unsupported native adapters", () => {
    expect(notificationCaptureMode(undefined, false, "ios").cleanupTenantId).toBeUndefined();
    expect(notificationCaptureMode(undefined, false, "web").cleanupTenantId).toBeUndefined();
  });
});

describe("local-only release builds", () => {
  it("opens the app without an account and captures under the synthetic tenant", () => {
    const localAccess = localDevelopmentAccessEnabled(false, "sideload", false, true);
    expect(localAccess).toBe(true);
    expect(canEnterApp(false, localAccess)).toBe(true);
    expect(notificationCaptureMode(undefined, localAccess, "android")).toEqual({
      cleanupTenantId: undefined,
      developmentLocal: true,
      stateKey: "development-local",
      tenantId: "relay-synthetic-local-development-notification-capture",
    });
  });

  it("keeps release builds authenticated when the flag is off", () => {
    expect(localDevelopmentAccessEnabled(false, "sideload", false, false)).toBe(false);
    expect(localDevelopmentAccessEnabled(false, "development", false, false)).toBe(false);
    expect(canEnterApp(false, localDevelopmentAccessEnabled(false, "sideload"))).toBe(false);
  });

  it("keeps diagnostics-disabled builds on the authenticated path even with the flag on", () => {
    const localAccess = localDevelopmentAccessEnabled(false, "sideload", true, true);
    expect(localAccess).toBe(false);
    expect(canEnterApp(false, localAccess)).toBe(false);
    expect(notificationCaptureTenantId(undefined, localAccess, "android")).toBeUndefined();
  });

  it("opens on Inbox instead of Today only in local-only builds", () => {
    expect(localOnlyOpensOnInbox(true, "/")).toBe(true);
    expect(localOnlyOpensOnInbox(true, "/inbox")).toBe(false);
    expect(localOnlyOpensOnInbox(false, "/")).toBe(false);
  });

  it("reads only the exact enabled build value", () => {
    const original = process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
    try {
      delete process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
      expect(localOnlyBuildEnabled()).toBe(false);
      process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "enabled";
      expect(localOnlyBuildEnabled()).toBe(true);
      process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = "true";
      expect(localOnlyBuildEnabled()).toBe(false);
    } finally {
      if (original === undefined) delete process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY;
      else process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY = original;
    }
  });
});
