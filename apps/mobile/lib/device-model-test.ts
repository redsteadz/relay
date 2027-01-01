/**
 * The "test this model" call.
 *
 * Sends one synthetic decision request using the configured protocol and validates the reply with
 * the same parsers a real filing pass uses. Nothing from a capture is involved, so the result says
 * only whether this endpoint, model, key and kind work together.
 *
 * The failures are kept apart because they need different fixes: a rejected key, an account with
 * no credit, the wrong address or model, a rate limit and a timeout are not one "unavailable"
 * state to a reader. The response body is never returned or logged; only the HTTP status and the
 * fixed category leave this module.
 */

import {
  deviceSemanticConfigSchema,
  type DeviceSemanticConfig,
  type FilterPlan,
  type SemanticDisclosure,
} from "@relay/contracts";
import {
  MAX_SEMANTIC_RESPONSE_BYTES,
  minimizeSemanticDisclosure,
  parseSemanticBaseUrl,
  parseSemanticEvaluation,
  parseSystemOneEvaluation,
  semanticEvaluationRequestBody,
  systemOneRequestBody,
} from "@relay/domain";

import { ModelDeadline } from "./model-deadline";

const TEST_CLAUSE: NonNullable<FilterPlan["semantic"]> = {
  allowedFields: ["subject"],
  minimumConfidence: 0.8,
  question: "Does this test message say Relay?",
};

const TEST_ITEM = { subject: "Relay connection test" };

const TEST_DISCLOSURE: SemanticDisclosure = minimizeSemanticDisclosure(TEST_CLAUSE, TEST_ITEM);

export const DEVICE_MODEL_TEST_TIMEOUT_MS = 8_000;

export type DeviceModelTestFailure =
  | "bad-key"
  | "forbidden"
  | "invalid-config"
  | "invalid-response"
  | "no-credit"
  | "rate-limited"
  | "rejected"
  | "timed-out"
  | "unreachable"
  | "wrong-address-or-model";

export type DeviceModelTestResult =
  | { durationMs: number; status: "ready" }
  | {
      durationMs: number;
      httpStatusCode?: number;
      reason: DeviceModelTestFailure;
      status: "failed";
    };

function failure(
  startedAt: number,
  reason: DeviceModelTestFailure,
  httpStatusCode?: number,
): DeviceModelTestResult {
  return {
    durationMs: Date.now() - startedAt,
    ...(httpStatusCode === undefined ? {} : { httpStatusCode }),
    reason,
    status: "failed",
  };
}

function httpFailure(status: number): DeviceModelTestFailure {
  if (status === 401) return "bad-key";
  // 403 is not the same as a rejected key: the key may be valid but not allowed to use this model,
  // or the provider or a proxy may be blocking the request.
  if (status === 403) return "forbidden";
  if (status === 402) return "no-credit";
  if (status === 429) return "rate-limited";
  if (status === 400 || status === 404 || status === 405 || status === 422) {
    return "wrong-address-or-model";
  }
  return "rejected";
}

/**
 * Tests one configured model without touching the local store or a real capture.
 *
 * `fetcher` and `timeoutMs` are injectable so the whole result space is testable without a network.
 */
export async function testDeviceSemanticModel(
  config: unknown,
  options: {
    fetcher?: (input: string, init?: RequestInit) => Promise<Response>;
    timeoutMs?: number;
  } = {},
): Promise<DeviceModelTestResult> {
  const startedAt = Date.now();
  const parsedConfig = deviceSemanticConfigSchema.safeParse(config);
  if (!parsedConfig.success) return failure(startedAt, "invalid-config");
  const settings: DeviceSemanticConfig = parsedConfig.data;

  const endpoint = parseSemanticBaseUrl(settings.baseUrl, { allowLocalNetwork: true });
  if (endpoint === undefined) return failure(startedAt, "invalid-config");

  const body =
    settings.protocol === "system-one"
      ? systemOneRequestBody(TEST_CLAUSE, TEST_DISCLOSURE, { model: settings.model })
      : semanticEvaluationRequestBody(TEST_CLAUSE, TEST_DISCLOSURE, {
          model: settings.model,
          responseFormat: settings.responseFormat,
        });
  const route = settings.protocol === "system-one" ? "/systemone" : "/chat/completions";

  const fetcher = options.fetcher ?? fetch;
  const deadline = new ModelDeadline(options.timeoutMs ?? DEVICE_MODEL_TEST_TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    const head = await deadline.race(() =>
      fetcher(`${endpoint.baseUrl}${route}`, {
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          ...(settings.apiKey === undefined ? {} : { authorization: `Bearer ${settings.apiKey}` }),
        },
        method: "POST",
        signal: deadline.signal,
      }),
    );
    if (head.kind !== "ok") {
      const timedOut = head.kind === "aborted" || deadline.aborted;
      return failure(startedAt, timedOut ? "timed-out" : "unreachable");
    }
    response = head.value;
    deadline.watchBody(response);

    if (!response.ok) {
      deadline.cancel(response);
      // The status already answers the test; a failed cleanup changes nothing.
      return failure(startedAt, httpFailure(response.status), response.status);
    }

    const reply = await deadline.race(() => response.text());
    if (reply.kind !== "ok") {
      const timedOut = reply.kind === "aborted" || deadline.aborted;
      return failure(startedAt, timedOut ? "timed-out" : "unreachable", response.status);
    }
    text = reply.value;
  } finally {
    deadline.dispose();
  }
  if (text.length > MAX_SEMANTIC_RESPONSE_BYTES) {
    return failure(startedAt, "invalid-response", response.status);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    return failure(startedAt, "invalid-response", response.status);
  }

  const valid =
    settings.protocol === "system-one"
      ? parseSystemOneEvaluation(payload).status === "ok"
      : parseSemanticEvaluation(payload).status === "ok";
  return valid
    ? { durationMs: Date.now() - startedAt, status: "ready" }
    : failure(startedAt, "invalid-response", response.status);
}

export function deviceModelTestFailureExplanation(reason: DeviceModelTestFailure): string {
  switch (reason) {
    case "bad-key":
      return "The endpoint rejected the key. Check the key saved for this model.";
    case "forbidden":
      return "The provider refused access (403). The key may not be allowed to use this model, or the request may be blocked.";
    case "invalid-config":
      return "That address, model or key cannot be used. Check each field.";
    case "invalid-response":
      return "The endpoint answered, but not with a valid decision. Check the model and the kind of model selected.";
    case "no-credit":
      return "The provider says this account has no credit.";
    case "rate-limited":
      return "The provider is rate-limiting requests. Wait a moment and try again.";
    case "rejected":
      return "The endpoint refused the test request.";
    case "timed-out":
      return "The model did not answer in time.";
    case "unreachable":
      return "Relay could not reach that address. Check it and this phone's network.";
    case "wrong-address-or-model":
      return "The address or model name is wrong for this kind of model.";
  }
}
