/**
 * Filing captures on the phone.
 *
 * The same `classifyCapture` decision the device already makes, now written into this device's own
 * `classifications` table instead of sent to the server. After derivation has put a capture in the
 * local store, every profile's active local rules are evaluated against its captures; a changed
 * decision supersedes the current row, and a capture nothing claims any more is withdrawn.
 *
 * A rule carrying a semantic clause is reported as pending by phase one and resolved through the
 * reader's own configured endpoint (ADR-0019), with the disclosure recorded in the same pass. No
 * session and no Relay API call is involved.
 *
 * The pass is advisory: it reports what it changed and never throws into the capture path, because
 * a capture that stays unfiled is filed on the next pass. Bounded by the rules the reader has; the
 * archive read only decrypts envelopes when a local rule actually references the body.
 */

import { ingressEnvelopeSchema } from "@relay/contracts";
import { referencedFilterFields, type ClassifiableRule, type FilterDecision } from "@relay/domain";

import {
  classificationPass,
  classifiableRules,
  type ClassifiableCapture,
} from "@/features/inbox/models/deviceClassification";

import RelayDeviceIngress from "../modules/relay-device-ingress";
import { notifyArchiveChanged } from "./archive-change-signal";
import { readDeviceSemanticConfig } from "./device-semantic-config";
import { demoModeEnabled } from "./demo/mode";
import { resolveAwaitingModel } from "./device-semantic-filing";
import { ensureBuiltInCategories } from "./local-store/categories";
import {
  recordLocalClassifications,
  type LocalClassificationWrite,
} from "./local-store/classifications";
import { localStoreSupported, openLocalStore, type LocalStore } from "./local-store/database";
import { listLocalFilterRevisions } from "./local-store/filterRules";
import { logMobileError, runInBackground } from "./observability";

export type LocalFilingPassResult = {
  changed: number;
  failed: number;
  /** Profiles that had at least one capture to consider. */
  profiles: number;
};

const EMPTY_RESULT: LocalFilingPassResult = { changed: 0, failed: 0, profiles: 0 };
const ENVELOPE_BATCH = 100;

type CaptureRow = {
  application_id: string | null;
  archive_id: string;
  class_method: string | null;
  class_origin: string | null;
  class_rule_id: string | null;
  id: string;
  occurred_at: string;
  sender: string | null;
  source: string;
  subject: string | null;
};

type FactRow = { kind: string; source_item_id: string; value: string | null };

function factValueMap(rows: readonly FactRow[]): Map<string, Record<string, string>> {
  const result = new Map<string, Record<string, string>>();
  for (const row of rows) {
    if (row.value === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      continue;
    }
    if (typeof parsed !== "string" && typeof parsed !== "number" && typeof parsed !== "boolean") {
      continue;
    }
    const values = result.get(row.source_item_id) ?? {};
    values[row.kind] = String(parsed);
    result.set(row.source_item_id, values);
  }
  return result;
}

type CaptureContent = { body: string | undefined; subject: string | undefined };

async function envelopeContent(
  profileId: string,
  rows: readonly CaptureRow[],
): Promise<Map<string, CaptureContent>> {
  const result = new Map<string, CaptureContent>();
  for (let start = 0; start < rows.length; start += ENVELOPE_BATCH) {
    const chunk = rows.slice(start, start + ENVELOPE_BATCH);
    let items;
    try {
      items = await RelayDeviceIngress.getArchiveEnvelopes(
        chunk.map((row) => ({ id: row.archive_id, profileId })),
      );
    } catch (error: unknown) {
      // Body-using rules simply treat the body as unavailable for this pass; the next pass retries.
      logMobileError("background.local_filing_envelope_read_failed", error, {
        code: "LOCAL_FILING_ENVELOPE_READ_FAILED",
        integration: "relay-device-ingress",
        operation: "getArchiveEnvelopes",
      });
      continue;
    }
    for (const item of items) {
      if (item.envelopeJson === undefined) continue;
      try {
        const envelope = ingressEnvelopeSchema.parse(JSON.parse(item.envelopeJson));
        result.set(item.id, { body: envelope.body, subject: envelope.subject });
      } catch {
        // A malformed archived envelope cannot answer a body rule; local metadata still classifies.
      }
    }
  }
  return result;
}

function rulesNeedBody(rules: readonly ClassifiableRule[]): boolean {
  return rules.some((rule) => referencedFilterFields(rule.plan).has("body"));
}

async function capturesForProfile(
  database: LocalStore,
  profileId: string,
  rules: readonly ClassifiableRule[],
): Promise<ClassifiableCapture[]> {
  const rows = await database.getAllAsync<CaptureRow>(
    `SELECT si.id,
            COALESCE(si.archive_id, si.id) AS archive_id,
            si.source,
            si.application_id,
            si.sender,
            si.subject,
            si.occurred_at,
            c.origin AS class_origin,
            c.filter_rule_id AS class_rule_id,
            c.method AS class_method
       FROM source_items si
       LEFT JOIN classifications c
         ON c.tenant_id = si.tenant_id
        AND c.source_item_id = si.id
        AND c.superseded_at IS NULL
      WHERE si.tenant_id = ?
      ORDER BY si.created_at ASC, si.id ASC`,
    [profileId],
  );
  if (rows.length === 0) return [];

  const facts = await database.getAllAsync<FactRow>(
    `SELECT source_item_id, kind, value
       FROM source_facts
      WHERE tenant_id = ? AND certainty = 'certain' AND value IS NOT NULL`,
    [profileId],
  );
  const contentByArchive: Map<string, CaptureContent> = rulesNeedBody(rules)
    ? await envelopeContent(profileId, rows)
    : new Map<string, CaptureContent>();
  const factsBySource = factValueMap(facts);

  return rows.map((row) => {
    const existing =
      row.class_origin === null
        ? undefined
        : {
            confidence: undefined,
            filterRuleId: row.class_rule_id ?? undefined,
            method: row.class_method ?? "deterministic",
            name: undefined,
            origin: row.class_origin === "server" ? ("server" as const) : ("device" as const),
            rationale: undefined,
          };
    const content = contentByArchive.get(row.archive_id);
    return {
      category: existing,
      content,
      factValues: factsBySource.get(row.id) ?? {},
      source: {
        applicationId: row.application_id ?? undefined,
        kind: row.source,
        occurredAt: row.occurred_at,
        sender: row.sender ?? undefined,
        subject: row.subject ?? undefined,
        threadId: undefined,
      },
      sourceItemId: row.id,
    };
  });
}

async function fileProfile(
  database: LocalStore,
  profileId: string,
  now: () => string,
): Promise<{ changed: number; failed: number }> {
  await ensureBuiltInCategories(database, profileId);
  const revisions = await listLocalFilterRevisions(database, profileId);
  const rules = classifiableRules(revisions);
  const captures = await capturesForProfile(database, profileId, rules);
  if (captures.length === 0) return { changed: 0, failed: 0 };

  const first = classificationPass(captures, rules);
  let writes = first.writes;
  let withdrawals = first.withdrawals;
  let semanticDecisions: ReadonlyMap<string, ReadonlyMap<string, FilterDecision>> | undefined;
  let semanticModel: string | undefined;

  if (first.pending.length > 0) {
    const config = await readDeviceSemanticConfig(profileId);
    if (config !== undefined) {
      try {
        const resolved = await resolveAwaitingModel(first.pending, rules, {
          config,
          database,
          tenantId: profileId,
        });
        if (resolved.evaluated > 0) {
          semanticDecisions = resolved.decisions;
          semanticModel = config.model;
          const full = classificationPass(captures, rules, resolved.decisions);
          writes = full.writes;
          withdrawals = full.withdrawals;
        }
      } catch (error: unknown) {
        logMobileError("background.local_filing_semantic_failed", error, {
          code: "LOCAL_FILING_SEMANTIC_FAILED",
          integration: "device-semantic",
          operation: "resolveAwaitingModel",
        });
      }
    }
  }

  if (writes.length === 0 && withdrawals.length === 0) return { changed: 0, failed: 0 };

  const localWrites: LocalClassificationWrite[] = writes.map((write) => {
    const semantic =
      semanticDecisions?.get(write.sourceItemId)?.get(write.filterRuleId) === "match";
    return {
      categoryId: write.categoryId,
      filterRuleId: write.filterRuleId,
      ...(semantic
        ? {
            method: "semantic" as const,
            ...(semanticModel === undefined ? {} : { model: semanticModel }),
          }
        : { method: "deterministic" as const }),
      rationale: write.rationale,
      sourceItemId: write.sourceItemId,
    };
  });

  return recordLocalClassifications(
    database,
    profileId,
    localWrites,
    withdrawals.map((withdrawal) => ({ sourceItemId: withdrawal.sourceItemId })),
    now,
  );
}

async function runPass(): Promise<LocalFilingPassResult> {
  if (demoModeEnabled() || !localStoreSupported()) return EMPTY_RESULT;
  try {
    const database = await openLocalStore();
    const profiles = await database.getAllAsync<{ profile_id: string }>(
      "SELECT DISTINCT tenant_id AS profile_id FROM source_items ORDER BY tenant_id ASC",
      [],
    );
    const result: LocalFilingPassResult = { ...EMPTY_RESULT };
    for (const profile of profiles) {
      result.profiles += 1;
      try {
        const filed = await fileProfile(database, profile.profile_id, () =>
          new Date().toISOString(),
        );
        result.changed += filed.changed;
        result.failed += filed.failed;
      } catch (error: unknown) {
        logMobileError("background.local_filing_profile_failed", error, {
          code: "LOCAL_FILING_PROFILE_FAILED",
          integration: "expo-sqlite",
          operation: "fileProfile",
        });
      }
    }
    return result;
  } catch (error: unknown) {
    logMobileError("background.local_filing_failed", error, {
      code: "LOCAL_FILING_PASS_FAILED",
      integration: "expo-sqlite",
      operation: "runLocalFilingPass",
    });
    return EMPTY_RESULT;
  }
}

let runningPass: Promise<LocalFilingPassResult> | undefined;
let rerunRequested = false;

/**
 * Files every capture in every profile on the phone that has local rules.
 *
 * Concurrent callers share one in-flight pass rather than filing the same rows twice; a caller that
 * arrives while one is running marks a follow-up pass so captures derived or rules saved during the
 * first pass are not missed. The archive change signal is sent only when something changed, so an
 * idle foreground pass costs a read and no inbox refresh.
 */
export function runLocalFilingPass(): Promise<LocalFilingPassResult> {
  if (runningPass !== undefined) {
    rerunRequested = true;
    return runningPass;
  }
  runningPass = runPass()
    .then((result) => {
      if (result.changed > 0) notifyArchiveChanged("all");
      return result;
    })
    .finally(() => {
      runningPass = undefined;
      if (rerunRequested) {
        rerunRequested = false;
        runInBackground(runLocalFilingPass(), "background.local_filing_retry_failed", {
          code: "LOCAL_FILING_PASS_FAILED",
          integration: "expo-sqlite",
          operation: "runLocalFilingPass",
        });
      }
    });
  return runningPass;
}
