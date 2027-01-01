import { describe, expect, it } from "vitest";

import { modelTestOutcome } from "./modelTestPresentation";

describe("the result of testing a model", () => {
  it("says the model answered when it is ready", () => {
    expect(modelTestOutcome({ durationMs: 12, status: "ready" })).toStrictEqual({
      message: "Works. The model answered.",
      tone: "success",
    });
  });

  it("uses the failure's own explanation rather than one generic error", () => {
    expect(
      modelTestOutcome({
        durationMs: 12,
        httpStatusCode: 401,
        reason: "bad-key",
        status: "failed",
      }),
    ).toMatchObject({ tone: "error" });
    expect(
      modelTestOutcome({
        durationMs: 12,
        httpStatusCode: 402,
        reason: "no-credit",
        status: "failed",
      }).message,
    ).toContain("no credit");
    expect(
      modelTestOutcome({ durationMs: 12, reason: "timed-out", status: "failed" }).message,
    ).toContain("did not answer in time");
  });
});
