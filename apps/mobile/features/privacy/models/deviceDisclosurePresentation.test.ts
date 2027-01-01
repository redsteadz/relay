import { describe, expect, it, vi } from "vitest";

import type { StoredDeviceDisclosure } from "@/lib/local-store";
import * as observability from "@/lib/observability";

import { deviceDisclosureView } from "./deviceDisclosurePresentation";

function row(overrides: Partial<StoredDeviceDisclosure> = {}): StoredDeviceDisclosure {
  return {
    created_at: "2027-01-01T10:00:00.000Z",
    decision: "match",
    disclosed: 1,
    disclosed_fields: '["subject","sender"]',
    endpoint_host: "openrouter.ai",
    failure_reason: null,
    filter_rule_id: "rule-1",
    id: "d1",
    model: "jev-latest",
    provider: "openai",
    purpose: "filter-semantic-clause",
    redactions: '[{"count":1,"field":"sender","kind":"email-address"}]',
    source_item_id: "item-1",
    ...overrides,
  };
}

describe("one device disclosure", () => {
  it("names the host, model, fields and redactions", () => {
    const view = deviceDisclosureView(row());
    expect(view.hostLabel).toBe("Sent to openrouter.ai");
    expect(view.model).toBe("jev-latest");
    expect(view.fields).toStrictEqual(["subject", "sender"]);
    expect(view.redactionLabels).toStrictEqual(["1 email address removed from sender"]);
    expect(view.decisionLabel).toBe("Match");
    expect(view.failureMessage).toBeUndefined();
    expect(view.purpose).toBe("Rule checked by your model");
  });

  it("says nothing left the phone when a request was refused before sending", () => {
    const view = deviceDisclosureView(
      row({
        decision: "undecided",
        disclosed: 0,
        disclosed_fields: "[]",
        endpoint_host: null,
        failure_reason: "not-configured",
        model: "",
        redactions: "[]",
      }),
    );
    expect(view.sent).toBe(false);
    expect(view.hostLabel).toBe("Nothing left this phone");
    expect(view.model).toBe("No model named");
    expect(view.decisionLabel).toBe("Not decided");
    expect(view.failureMessage).toContain("No model is set up");
  });

  it("explains a rejected request and an unreadable failure type", () => {
    expect(
      deviceDisclosureView(row({ decision: "undecided", failure_reason: "rejected" }))
        .failureMessage,
    ).toContain("refused the request");
    expect(
      deviceDisclosureView(row({ decision: "undecided", failure_reason: "bad-key" }))
        .failureMessage,
    ).toContain("rejected the key");
    expect(
      deviceDisclosureView(row({ decision: "undecided", failure_reason: "forbidden" }))
        .failureMessage,
    ).toContain("403");
    expect(
      deviceDisclosureView(row({ decision: "undecided", failure_reason: "unknown-future" }))
        .failureMessage,
    ).toBe("The model did not answer.");
  });

  it("survives malformed stored JSON without throwing and logs the parse failure", () => {
    const log = vi.spyOn(observability, "logMobileError").mockImplementation(() => undefined);
    const view = deviceDisclosureView(
      row({ disclosed_fields: "not json", redactions: "not json either" }),
    );
    expect(view.fields).toStrictEqual([]);
    expect(view.redactionLabels).toStrictEqual([]);
    expect(log).toHaveBeenCalledWith(
      "privacy.device_disclosure_fields_unreadable",
      expect.anything(),
      expect.objectContaining({ code: "DEVICE_DISCLOSURE_FIELDS_UNREADABLE" }),
    );
    expect(log).toHaveBeenCalledWith(
      "privacy.device_disclosure_redactions_unreadable",
      expect.anything(),
      expect.objectContaining({ code: "DEVICE_DISCLOSURE_REDACTIONS_UNREADABLE" }),
    );
    log.mockRestore();
  });
});
