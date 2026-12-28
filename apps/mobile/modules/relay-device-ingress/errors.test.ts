import { AppError } from "@relay/observability";
import { describe, expect, it } from "vitest";

import { DEVICE_STORAGE_FULL_CODE, isStorageFullError } from "./errors";

describe("isStorageFullError", () => {
  it("recognises the typed wrapper error and the native code", () => {
    expect(
      isStorageFullError(
        new AppError("Phone storage is full", {
          category: "database",
          code: DEVICE_STORAGE_FULL_CODE,
          integration: "relay-device-ingress",
          operation: "prepareNotificationCaptureState",
          retryable: true,
        }),
      ),
    ).toBe(true);
    expect(isStorageFullError({ code: "ERR_STORAGE_FULL" })).toBe(true);
  });

  it("does not treat other failures as full storage", () => {
    expect(
      isStorageFullError(
        new AppError("Other", {
          category: "database",
          code: "OTHER_FAILURE",
          integration: "relay-device-ingress",
          operation: "prepareNotificationCaptureState",
          retryable: false,
        }),
      ),
    ).toBe(false);
    expect(isStorageFullError(new Error("synthetic"))).toBe(false);
    expect(isStorageFullError(undefined)).toBe(false);
  });
});
