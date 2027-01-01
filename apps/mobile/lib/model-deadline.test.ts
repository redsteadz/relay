import { beforeEach, describe, expect, it, vi } from "vitest";

const logMobileError = vi.fn();
vi.mock("./observability", () => ({ logMobileError }));

const { ModelDeadline } = await import("./model-deadline");

beforeEach(() => {
  logMobileError.mockClear();
});

describe("cancelling a response body after a deadline", () => {
  it("reports a rejected cancel instead of swallowing it", async () => {
    const deadline = new ModelDeadline(1000);
    const response = {
      body: {
        cancel: () => Promise.reject(new Error("body locked")),
      },
    } as unknown as Response;
    deadline.cancel(response);
    await Promise.resolve();
    await Promise.resolve();
    expect(logMobileError).toHaveBeenCalledWith(
      "model.response_body_cancel_failed",
      expect.any(Error),
      {
        code: "MODEL_BODY_CANCEL_FAILED",
        integration: "device-semantic",
        operation: "cancelResponseBody",
      },
    );
    deadline.dispose();
  });

  it("reports a synchronous cancel failure instead of swallowing it", () => {
    const deadline = new ModelDeadline(1000);
    const response = {
      body: {
        cancel: () => {
          throw new Error("body locked");
        },
      },
    } as unknown as Response;
    deadline.cancel(response);
    expect(logMobileError).toHaveBeenCalledWith(
      "model.response_body_cancel_failed",
      expect.any(Error),
      {
        code: "MODEL_BODY_CANCEL_FAILED",
        integration: "device-semantic",
        operation: "cancelResponseBody",
      },
    );
    deadline.dispose();
  });

  it("does not log a normal missing body", () => {
    const deadline = new ModelDeadline(1000);
    deadline.cancel({ body: null } as unknown as Response);
    expect(logMobileError).not.toHaveBeenCalled();
    deadline.dispose();
  });
});
