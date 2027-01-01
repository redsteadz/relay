/**
 * The demo build's on-phone Activity history.
 *
 * Synthetic and deterministic, like the demo archive: model calls with the rule each belongs to,
 * saved rule versions, and quiet verdicts, all dated around now so Today and Yesterday both have
 * rows in the preview. No real account ledger is involved; the local Activity screen reads these
 * through the same presentation functions production uses.
 */

import {
  SEMANTIC_DISCLOSURE_PURPOSE,
  type FilterRuleVersion,
  type NotificationSilenceOutcome,
} from "@relay/contracts";

import type { StoredDeviceDisclosure } from "@/lib/local-store";

import { DEMO_USER_ID } from "./account";

const RECEIPTS_SERIES = "20000000-0000-4000-8000-000000000001";
const TRAVEL_SERIES = "20000000-0000-4000-8000-000000000002";
const SCHOOL_SERIES = "20000000-0000-4000-8000-000000000003";
const RECEIPTS_V1 = "20000000-0000-4000-8000-000000000101";
const RECEIPTS_V2 = "20000000-0000-4000-8000-000000000102";
const TRAVEL_V1 = "20000000-0000-4000-8000-000000000201";
const SCHOOL_V1 = "20000000-0000-4000-8000-000000000301";

function at(dayOffset: number, hours: number, minutes: number): string {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + dayOffset,
    hours,
    minutes,
  ).toISOString();
}

function rule(
  overrides: Partial<FilterRuleVersion> & {
    id: string;
    intent: string;
    name: string;
    version: number;
  },
): FilterRuleVersion {
  return {
    createdAt: at(-1, 9, 0),
    enabled: true,
    plan: {
      compilerVersion: 1,
      intent: overrides.intent,
      schemaVersion: 1,
    },
    seriesId: RECEIPTS_SERIES,
    userId: DEMO_USER_ID,
    ...overrides,
  };
}

function disclosure(
  overrides: Partial<StoredDeviceDisclosure> & { id: string; ruleId: string; createdAt: string },
): StoredDeviceDisclosure {
  return {
    created_at: overrides.createdAt,
    decision: "match",
    disclosed: 1,
    disclosed_fields: '["sender","subject","body"]',
    endpoint_host: "openrouter.ai",
    failure_reason: null,
    filter_rule_id: overrides.ruleId,
    model: "jev-latest",
    provider: "openai",
    purpose: SEMANTIC_DISCLOSURE_PURPOSE,
    redactions: "[]",
    source_item_id: "20000000-0000-4000-8000-000000009001",
    ...overrides,
  };
}

function quiet(
  decision: NotificationSilenceOutcome["decision"],
  overrides: Partial<NotificationSilenceOutcome> = {},
): NotificationSilenceOutcome {
  return {
    applicationId: "com.google.android.apps.messaging",
    decidedAt: at(0, 11, 20),
    decision,
    envelopeId: "20000000-0000-4000-8000-000000000e01",
    filterRuleId: TRAVEL_V1,
    subject: "A notification",
    ...overrides,
  };
}

export function demoLocalActivity(): {
  disclosures: StoredDeviceDisclosure[];
  outcomes: NotificationSilenceOutcome[];
  revisions: FilterRuleVersion[];
} {
  const receipts = {
    intent: "receipts from my bank",
    name: "Receipts",
    seriesId: RECEIPTS_SERIES,
  };
  return {
    disclosures: [
      disclosure({
        createdAt: at(0, 12, 35),
        decision: "match",
        id: "20000000-0000-4000-8000-000000000d01",
        ruleId: RECEIPTS_V2,
      }),
      disclosure({
        createdAt: at(0, 12, 12),
        decision: "undecided",
        id: "20000000-0000-4000-8000-000000000d02",
        ruleId: SCHOOL_V1,
      }),
      disclosure({
        createdAt: at(0, 11, 54),
        decision: "undecided",
        failure_reason: "bad-key",
        id: "20000000-0000-4000-8000-000000000d03",
        ruleId: TRAVEL_V1,
      }),
    ],
    outcomes: [
      quiet("snoozed", {
        decidedAt: at(0, 11, 32),
        envelopeId: "20000000-0000-4000-8000-000000000e01",
        filterRuleId: TRAVEL_V1,
        subject: "Your parcel is out for delivery",
      }),
      quiet("dismissed", {
        applicationId: "com.ubercab.eats",
        decidedAt: at(0, 10, 45),
        envelopeId: "20000000-0000-4000-8000-000000000e02",
        filterRuleId: RECEIPTS_V2,
        subject: "50% off your next order",
      }),
    ],
    revisions: [
      rule({ ...receipts, createdAt: at(-1, 9, 0), id: RECEIPTS_V1, version: 1 }),
      rule({
        ...receipts,
        createdAt: at(-1, 16, 30),
        id: RECEIPTS_V2,
        plan: {
          compilerVersion: 1,
          deterministic: { field: "source.kind", operator: "equals", value: "sms" },
          intent: receipts.intent,
          schemaVersion: 1,
          semantic: {
            allowedFields: ["sender", "subject", "body"],
            minimumConfidence: 0.8,
            question: "Does this item satisfy: receipts from my bank",
          },
        },
        version: 2,
      }),
      rule({
        createdAt: at(-1, 18, 0),
        enabled: false,
        id: TRAVEL_V1,
        intent: "travel refunds that sound urgent",
        name: "Travel refunds",
        seriesId: TRAVEL_SERIES,
        version: 1,
      }),
      rule({
        createdAt: at(-1, 18, 20),
        id: SCHOOL_V1,
        intent: "notices from school",
        name: "School notices",
        seriesId: SCHOOL_SERIES,
        version: 1,
      }),
    ],
  };
}
