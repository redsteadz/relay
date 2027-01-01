import { SEMANTIC_DISCLOSURE_PURPOSE } from "@relay/contracts";

import { deviceSemanticRefusalExplanation } from "@/lib/device-semantic";
import type { StoredDeviceDisclosure } from "@/lib/local-store";
import { logMobileError } from "@/lib/observability";

import { formatPrivacyDate } from "./privacyPresentation";

const REFUSALS = new Set([
  "bad-key",
  "endpoint-invalid",
  "endpoint-unreachable",
  "forbidden",
  "invalid-response",
  "no-credit",
  "not-configured",
  "rate-limited",
  "rejected",
  "response-too-large",
  "timed-out",
  "wrong-address-or-model",
] as const);

type Refusal = Parameters<typeof deviceSemanticRefusalExplanation>[0];

export type DeviceDisclosureView = {
  createdAtLabel: string;
  decisionLabel: string;
  failureMessage: string | undefined;
  fields: string[];
  hostLabel: string;
  id: string;
  model: string;
  purpose: string;
  redactionLabels: string[];
  sent: boolean;
};

function parseStringList(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch (error: unknown) {
    logMobileError("privacy.device_disclosure_fields_unreadable", error, {
      code: "DEVICE_DISCLOSURE_FIELDS_UNREADABLE",
      integration: "expo-sqlite",
      operation: "parseDisclosedFields",
    });
    return [];
  }
}

function parseRedactions(value: string): { count: number; field: string; kind: string }[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const entries: { count: number; field: string; kind: string }[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (
        typeof record.count === "number" &&
        typeof record.field === "string" &&
        typeof record.kind === "string"
      ) {
        entries.push({ count: record.count, field: record.field, kind: record.kind });
      }
    }
    return entries;
  } catch (error: unknown) {
    logMobileError("privacy.device_disclosure_redactions_unreadable", error, {
      code: "DEVICE_DISCLOSURE_REDACTIONS_UNREADABLE",
      integration: "expo-sqlite",
      operation: "parseRedactions",
    });
    return [];
  }
}

export function deviceSemanticFailureMessage(reason: string | null): string | undefined {
  if (reason === null) return undefined;
  if (!REFUSALS.has(reason as Refusal)) return "The model did not answer.";
  return deviceSemanticRefusalExplanation(reason as Refusal);
}

function decisionLabel(decision: string, failureReason: string | null): string {
  if (decision === "match") return "Match";
  if (decision === "no-match") return "No match";
  return failureReason === null ? "Undecided" : "Not decided";
}

/**
 * One device disclosure as the history screen shows it.
 *
 * Every sentence comes from stored metadata: field names, redaction counts, the host and the fixed
 * refusal type. Nothing here reads a capture or a prompt, because the store keeps neither.
 */
export function deviceDisclosureView(row: StoredDeviceDisclosure): DeviceDisclosureView {
  const sent = row.disclosed === 1;
  return {
    createdAtLabel: formatPrivacyDate(row.created_at),
    decisionLabel: decisionLabel(row.decision, row.failure_reason),
    failureMessage: deviceSemanticFailureMessage(row.failure_reason),
    fields: parseStringList(row.disclosed_fields),
    hostLabel:
      row.endpoint_host === null ? "Nothing left this phone" : `Sent to ${row.endpoint_host}`,
    id: row.id,
    model: row.model === "" ? "No model named" : row.model,
    purpose:
      row.purpose === SEMANTIC_DISCLOSURE_PURPOSE ? "Rule checked by your model" : row.purpose,
    redactionLabels: parseRedactions(row.redactions).map(
      (entry) =>
        `${entry.count.toString()} ${entry.kind.replaceAll("-", " ")} removed from ${entry.field}`,
    ),
    sent,
  };
}
