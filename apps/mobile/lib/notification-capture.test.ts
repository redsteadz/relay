import { describe, expect, it } from "vitest";

import {
  filterNotificationAppChoices,
  isValidNotificationDisabledPackages,
  normalizeNotificationAppChoices,
  toggleNotificationAppSelection,
} from "./notification-capture";

describe("notification capture app list", () => {
  it("accepts an empty disabled list and rejects invalid package names", () => {
    expect(isValidNotificationDisabledPackages([])).toBe(true);
    expect(isValidNotificationDisabledPackages(["Example Bank"])).toBe(false);
    expect(isValidNotificationDisabledPackages(["com.example.bank"])).toBe(true);
    expect(isValidNotificationDisabledPackages(["com.example.bank", "Example Bank"])).toBe(false);
  });

  it("deduplicates app choices by exact package and sorts by label then package", () => {
    expect(
      normalizeNotificationAppChoices([
        { label: "  Zebra  ", packageName: "com.example.zebra" },
        { label: "Alpha", packageName: "com.example.two" },
        { label: "Alpha", packageName: "com.example.one" },
        { label: "Duplicate", packageName: "com.example.zebra" },
      ]),
    ).toEqual([
      { label: "Alpha", packageName: "com.example.one" },
      { label: "Alpha", packageName: "com.example.two" },
      { label: "Zebra", packageName: "com.example.zebra" },
    ]);
  });

  it("searches app labels and package names without changing package identity", () => {
    const apps = [
      { label: "Example Bank", packageName: "com.example.bank" },
      { label: "Messages", packageName: "com.android.messages" },
    ];

    expect(filterNotificationAppChoices(apps, "BANK")).toEqual([apps[0]]);
    expect(filterNotificationAppChoices(apps, "android.message")).toEqual([apps[1]]);
    expect(
      toggleNotificationAppSelection(
        ["com.example.bank", "com.example.bank.beta"],
        "com.example.bank.beta",
      ),
    ).toEqual(["com.example.bank"]);
    expect(toggleNotificationAppSelection(["com.example.bank"], "com.example.chat")).toEqual([
      "com.example.bank",
      "com.example.chat",
    ]);
  });
});
