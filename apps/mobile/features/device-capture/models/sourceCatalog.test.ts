import { describe, expect, it } from "vitest";

import { notificationDisclosure, smsDisclosure } from "./sourceCatalog";

describe("local-only data disclosure", () => {
  it("says notifications stay on the phone and only rules send fields to a model", () => {
    const text = notificationDisclosure(true);
    expect(text).toContain("Messages stay on this phone");
    expect(text).toContain("An AI model sees only what a rule you write sends it");
    expect(text).toContain(
      "Relay tries to remove phone numbers, card numbers, email addresses and similar details first.",
    );
    expect(text).not.toContain("seven days");
    expect(text).not.toContain("server");
    expect(text).not.toContain("diagnostic queue");
    expect(text).not.toContain("uploads them to your Relay account");
  });

  it("says SMS stay on the phone and only rules send fields to a model", () => {
    const text = smsDisclosure(true);
    expect(text).toContain("Messages stay on this phone");
    expect(text).toContain("An AI model sees only what a rule you write sends it");
    expect(text).toContain(
      "Relay tries to remove phone numbers, card numbers, email addresses and similar details first.",
    );
    expect(text).not.toContain("seven days");
    expect(text).not.toContain("server");
    expect(text).not.toContain("diagnostic queue");
    expect(text).not.toContain("uploads them to your Relay account");
  });

  it("keeps the account-backed disclosure for hosted capture", () => {
    expect(notificationDisclosure(false)).toContain("uploads them to your Relay account");
    expect(notificationDisclosure(false)).toContain("deleted after seven days");
    expect(smsDisclosure(false)).toContain("deleted from raw server storage after seven days");
  });
});
