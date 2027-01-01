import {
  deviceModelTestFailureExplanation,
  type DeviceModelTestResult,
} from "@/lib/device-model-test";

/**
 * What a reader sees after pressing Test.
 *
 * Success says only that the endpoint, model and kind answered a decision request; it does not
 * promise a rule will file anything. Failure names the one thing to change using the failure's own
 * explanation, so a rejected key, an empty account and a wrong address do not share one message.
 */
export function modelTestOutcome(result: DeviceModelTestResult): {
  message: string;
  tone: "error" | "success";
} {
  if (result.status === "ready") {
    return { message: "Works. The model answered.", tone: "success" };
  }
  return { message: deviceModelTestFailureExplanation(result.reason), tone: "error" };
}

/** What the dialog says while the request is in flight. */
export const MODEL_TESTING_MESSAGE = "Testing the model...";

/** A test that threw instead of returning a classified failure still needs a plain sentence. */
export const MODEL_TEST_UNEXPECTED_MESSAGE = "The model test could not run. Check each field.";
