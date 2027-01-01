import { describe, expect, it } from "vitest";

import { canConfirmDeleteAll, formatStorageBytes, relayUsageLine } from "./settingsPresentation";

describe("settings storage copy", () => {
  it("formats bytes in the largest unit that reads as a whole number", () => {
    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(512)).toBe("512 B");
    expect(formatStorageBytes(420 * 1024 * 1024)).toBe("420 MB");
    expect(formatStorageBytes(8 * 1024 * 1024 * 1024)).toBe("8 GB");
    expect(formatStorageBytes(1.4 * 1024 * 1024 * 1024)).toBe("1.4 GB");
    expect(formatStorageBytes(Number.NaN)).toBe("0 B");
  });

  it("says how much Relay uses, or that nothing is saved yet", () => {
    expect(relayUsageLine(0)).toBe("Nothing saved by Relay yet");
    expect(relayUsageLine(420 * 1024 * 1024)).toBe("420 MB used by Relay");
  });

  it("unlocks deletion only for the typed DELETE phrase", () => {
    expect(canConfirmDeleteAll("")).toBe(false);
    expect(canConfirmDeleteAll("delete")).toBe(false);
    expect(canConfirmDeleteAll("DELETE")).toBe(true);
    expect(canConfirmDeleteAll("  DELETE  ")).toBe(true);
  });
});
