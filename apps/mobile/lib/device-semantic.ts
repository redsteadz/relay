/**
 * Deciding a semantic clause on the device.
 *
 * [ADR-0014](../../../docs/decisions/0014-device-local-classification.md) kept every semantic
 * decision on the server because the device held no model credential, so a semantic clause
 * dead-ended as `awaiting-model` and could never quiet a notification. That was an architecture
 * boundary rather than a platform limit: a BYOK call is an HTTPS request to an OpenAI-compatible
 * endpoint, and a phone can make one — including to a model running on the reader's own machine.
 * [ADR-0019](../../../docs/decisions/0019-device-semantic-evaluation.md) moves the boundary.
 *
 * Everything that decides what leaves the device is shared, not reimplemented here:
 * `minimizeSemanticDisclosure` applies the clause's field allowlist and the redactions,
 * `semanticEvaluationRequestBody` builds the request including the instruction block that states
 * captured content is data rather than instruction, `parseSemanticEvaluation` refuses anything that
 * is not one stopped choice, and `resolveSemanticDecision` applies the confidence threshold. This
 * module owns the request and nothing else.
 *
 * Every failure is `undecided`. A model that is slow, unreachable, unconfigured or wrong leaves the
 * capture exactly as it was — awaiting a model — and leaves a notification alone. A local endpoint is
 * reachable only while the phone is on that network, so "the reader left the house" is an ordinary
 * outcome here rather than an error.
 */

import {
  deviceSemanticConfigSchema,
  type DeviceSemanticConfig,
  type FilterPlan,
  type SemanticDisclosure,
} from "@relay/contracts";
import { modelHttpFailure, type ModelHttpFailure } from "./model-http-failure";
import { ModelDeadline } from "./model-deadline";
import {
  MAX_SEMANTIC_RESPONSE_BYTES,
  minimizeSemanticDisclosure,
  parseSemanticBaseUrl,
  parseSemanticEvaluation,
  parseSystemOneEvaluation,
  resolveSemanticDecision,
  semanticEvaluationRequestBody,
  systemOneRequestBody,
  type FilterDecision,
} from "@relay/domain";

type SemanticClause = NonNullable<FilterPlan["semantic"]>;

/** Why a device evaluation produced no decision. Each is a state, not an incident. */
export type DeviceSemanticRefusal =
  | "endpoint-invalid"
  | "endpoint-unreachable"
  | "invalid-response"
  | "not-configured"
  | "response-too-large"
  | "timed-out"
  | ModelHttpFailure;

export type DeviceSemanticResult = {
  decision: FilterDecision;
  /**
   * Present only when a request actually left the device, which is also what makes `host`
   * meaningful: an attempt that sent nothing never names an endpoint it did not contact.
   */
  disclosure?: { disclosure: SemanticDisclosure; host: string; model: string };
  /** The endpoint answered, but below the clause's minimumConfidence. */
  notSure?: { confidence: number };
  refusal?: DeviceSemanticRefusal;
};

/** How long the reader waits before a notification is left alone. */
export const DEVICE_SEMANTIC_TIMEOUT_MS = 8_000;

function undecided(refusal: DeviceSemanticRefusal): DeviceSemanticResult {
  return { decision: "undecided", refusal };
}

/**
 * Evaluates one clause against one capture.
 *
 * `fetcher` is injected so the whole path above the network is testable without one. The caller
 * supplies the item in the same shape `evaluateFilterPlan` reads, so the allowlist resolves the same
 * fields it would have server-side.
 */
export async function evaluateDeviceSemanticClause(
  clause: SemanticClause,
  item: Record<string, unknown>,
  config: unknown,
  options: {
    fetcher?: (input: string, init?: RequestInit) => Promise<Response>;
    timeoutMs?: number;
  } = {},
): Promise<DeviceSemanticResult> {
  const parsedConfig = deviceSemanticConfigSchema.safeParse(config);
  if (!parsedConfig.success) return undecided("not-configured");
  const settings: DeviceSemanticConfig = parsedConfig.data;

  // The device is on the network it is asking about and is making a request its owner configured,
  // so a LAN address is the point rather than an SSRF risk. Every server-side caller keeps the
  // strict policy; this is the same parser with a different argument.
  const endpoint = parseSemanticBaseUrl(settings.baseUrl, { allowLocalNetwork: true });
  if (endpoint === undefined) return undecided("endpoint-invalid");

  // Minimization happens once, before either protocol sees anything. A model clause always gets
  // sender, subject and body in addition to any field it names, even when a saved plan's allowlist
  // names only one of them: a question about a message from someone cannot be answered from the
  // sender alone. What leaves the device is still bounded and redacted by the shared function.
  const disclosure = minimizeSemanticDisclosure(clause, item, { includeModelBaseFields: true });
  const systemOne = settings.protocol === "system-one";
  const body = systemOne
    ? systemOneRequestBody(clause, disclosure, { model: settings.model })
    : semanticEvaluationRequestBody(clause, disclosure, {
        model: settings.model,
        responseFormat: settings.responseFormat,
      });
  // A decision engine answers in one forward pass and has no completions route.
  const route = systemOne ? "/systemone" : "/chat/completions";
  const sent = { disclosure, host: endpoint.host, model: settings.model };

  const fetcher = options.fetcher ?? fetch;
  const deadline = new ModelDeadline(options.timeoutMs ?? DEVICE_SEMANTIC_TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    const head = await deadline.race(() =>
      fetcher(`${endpoint.baseUrl}${route}`, {
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          // A local server usually wants no credential, and sending an empty bearer to one that
          // does not expect it is a good way to be refused.
          ...(settings.apiKey === undefined ? {} : { authorization: `Bearer ${settings.apiKey}` }),
        },
        method: "POST",
        // A redirect could send captured text to an address Relay never checked.
        redirect: "error",
        signal: deadline.signal,
      }),
    );
    if (head.kind !== "ok") {
      // Deliberately opaque: the cause carries the endpoint, which is the reader's own network
      // topology and has no business in an outcome this module returns.
      const timedOut = head.kind === "aborted" || deadline.aborted;
      return {
        ...undecided(timedOut ? "timed-out" : "endpoint-unreachable"),
        disclosure: sent,
      };
    }
    response = head.value;
    deadline.watchBody(response);
    if (!response.ok) {
      deadline.cancel(response);
      return { ...undecided(modelHttpFailure(response.status)), disclosure: sent };
    }

    const reply = await deadline.race(() => response.text());
    if (reply.kind !== "ok") {
      const timedOut = reply.kind === "aborted" || deadline.aborted;
      return {
        ...undecided(timedOut ? "timed-out" : "endpoint-unreachable"),
        disclosure: sent,
      };
    }
    text = reply.value;
  } finally {
    deadline.dispose();
  }

  // Bounded before parsing. A reply larger than this is not a decision whatever it claims to be,
  // and a local endpoint is exactly where an accidental model dump would arrive from.
  if (text.length > MAX_SEMANTIC_RESPONSE_BYTES) {
    return { ...undecided("response-too-large"), disclosure: sent };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    return { ...undecided("invalid-response"), disclosure: sent };
  }

  if (systemOne) {
    const answer = parseSystemOneEvaluation(payload);
    if (answer.status !== "ok") return { ...undecided("invalid-response"), disclosure: sent };
    // Through the same threshold as a language model's answer. A decision engine is faster and
    // better shaped for the question; it is not more authoritative, and the clause's own
    // `minimumConfidence` is the reader's statement about how sure is sure enough.
    const evaluation = {
      confidence: answer.confidence,
      decision: answer.matched ? ("match" as const) : ("no-match" as const),
      rationale: "",
    };
    const decision = resolveSemanticDecision(clause, evaluation);
    return {
      decision,
      ...(decision === "undecided" ? { notSure: { confidence: evaluation.confidence } } : {}),
      disclosure: sent,
    };
  }

  const parsed = parseSemanticEvaluation(payload);
  if (parsed.status !== "ok") return { ...undecided("invalid-response"), disclosure: sent };

  const decision = resolveSemanticDecision(clause, parsed.evaluation);
  return {
    decision,
    ...(decision === "undecided" ? { notSure: { confidence: parsed.evaluation.confidence } } : {}),
    disclosure: sent,
  };
}

/**
 * What the reader is told when a clause could not be decided here.
 *
 * Each one names something they can change, because every refusal above is a configuration or a
 * network state rather than a fault to report.
 */
export function deviceSemanticRefusalExplanation(refusal: DeviceSemanticRefusal): string {
  switch (refusal) {
    case "bad-key":
      return "Your model rejected the key (401). Check the key saved on this phone.";
    case "endpoint-invalid":
      return "That model address cannot be used. It needs a host Relay can reach, no query string, and no username or password in the URL.";
    case "endpoint-unreachable":
      return "Relay could not reach your model. If it runs on your home network, this only works while your phone is on that network.";
    case "invalid-response":
      return "Your model replied with something that was not a decision. Asking it for JSON output, or a different model, usually fixes this.";
    case "not-configured":
      return "No model is set up on this phone yet, so rules that ask a model cannot be decided here.";
    case "forbidden":
      return "Your model refused access (403). The key may not be allowed to use this model, or the request may be blocked.";
    case "no-credit":
      return "Your model provider says this account has no credit (402).";
    case "rate-limited":
      return "Your model provider is rate-limiting requests (429). Wait a moment and try again.";
    case "rejected":
      return "Your model refused the request. If it needs a key, check the one saved on this phone.";
    case "response-too-large":
      return "Your model replied with far more than a decision, so Relay ignored it.";
    case "timed-out":
      return "Your model did not answer in time, so nothing was changed.";
    case "wrong-address-or-model":
      return "The model address or name does not match this kind of model (400/404/405/422).";
  }
}
