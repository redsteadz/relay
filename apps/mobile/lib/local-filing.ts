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
 * archive read decrypts envelopes when a local rule references the body or has a semantic clause,
 * since model requests always send the body, and each capture is read once per rule set because
 * its filing mark records which rules it was checked against. A capture waiting on a model carries a pending row instead, so later passes open only
 * the handful of captures they are about to ask about and open none when no endpoint is configured.
 * A capture whose envelope could not be read stays unmarked and is retried on the next pass.
 */

import { ingressEnvelopeSchema } from "@relay/contracts";
import {
  referencedFilterFields,
  type ClassifiableRule,
  type FilterDecision,
  type SemanticDecisionAnswer,
} from "@relay/domain";

import {
  classificationPass,
  classifiableRules,
  NOT_SURE_RATIONALE,
  type AwaitingModel,
  type ClassifiableCapture,
} from "@/features/inbox/models/deviceClassification";

import RelayDeviceIngress from "../modules/relay-device-ingress";
import { notifyArchiveChanged } from "./archive-change-signal";
import { deriveArchivedCaptures } from "./device-derivation";
import { readDeviceSemanticConfig } from "./device-semantic-config";
import { demoModeEnabled } from "./demo/mode";
import { resolveAwaitingModel } from "./device-semantic-filing";
import { ensureBuiltInCategories } from "./local-store/categories";
import {
  recordLocalClassifications,
  type LocalClassificationWrite,
} from "./local-store/classifications";
import { localStoreSupported, openLocalStore, type LocalStore } from "./local-store/database";
import {
  listPendingFilingCaptures,
  NOT_FILED_IN_ARCHIVED_CATEGORY_SQL,
  recordFilingProgress,
  type PendingFiling,
} from "./local-store/filingProgress";
import { listLocalFilterRevisions } from "./local-store/filterRules";
import {
  listSemanticDecisions,
  recordSemanticDecisionAnswers,
  type StoredSemanticDecision,
} from "./local-store/semanticDecisions";
import { logMobileError } from "./observability";

export type LocalFilingPassResult = {
  changed: number;
  failed: number;
  /** Profiles that had at least one capture to consider. */
  profiles: number;
};

const EMPTY_RESULT: LocalFilingPassResult = { changed: 0, failed: 0, profiles: 0 };
const ENVELOPE_BATCH = 100;
const DECISION_KEY_SEPARATOR = "\u0000";
/** Bounded like `DEVICE_SEMANTIC_PASS_LIMIT`; only this many waiting captures are opened per pass. */
const MODEL_ASK_BATCH = 8;

type CaptureRow = {
  application_id: string | null;
  archive_id: string;
  captured_at: string;
  class_category_id: string | null;
  class_confidence: number | null;
  class_method: string | null;
  class_origin: string | null;
  class_rule_id: string | null;
  created_at: string;
  id: string;
  occurred_at: string;
  sender: string | null;
  source: string;
  subject: string | null;
};

const CAPTURE_COLUMNS = `si.id,
       COALESCE(si.archive_id, si.id) AS archive_id,
       si.source,
       si.application_id,
       si.sender,
       si.subject,
       si.occurred_at,
       si.captured_at,
       si.created_at,
       c.origin AS class_origin,
       c.filter_rule_id AS class_rule_id,
       c.category_id AS class_category_id,
       c.confidence AS class_confidence,
       c.method AS class_method`;

const CAPTURE_JOIN = `FROM source_items si
       LEFT JOIN classifications c
         ON c.tenant_id = si.tenant_id
        AND c.source_item_id = si.id
        AND c.superseded_at IS NULL`;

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

type EnvelopeRead = {
  content: Map<string, CaptureContent>;
  /** Archive ids whose envelope actually decrypted and parsed this pass. */
  readArchiveIds: Set<string>;
};

async function envelopeContent(
  profileId: string,
  rows: readonly CaptureRow[],
): Promise<EnvelopeRead> {
  const content = new Map<string, CaptureContent>();
  const readArchiveIds = new Set<string>();
  for (let start = 0; start < rows.length; start += ENVELOPE_BATCH) {
    const chunk = rows.slice(start, start + ENVELOPE_BATCH);
    let items;
    try {
      items = await RelayDeviceIngress.getArchiveEnvelopes(
        chunk.map((row) => ({ id: row.archive_id, profileId })),
      );
    } catch (error: unknown) {
      // Body-using rules simply treat the body as unavailable for this pass; these captures keep
      // no filing mark, so the next pass reads them again.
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
        content.set(item.id, { body: envelope.body, subject: envelope.subject });
        readArchiveIds.add(item.id);
      } catch {
        // A malformed archived envelope cannot answer a body rule; local metadata still classifies,
        // and the capture stays unmarked so a transient read failure is retried on the next pass.
      }
    }
  }
  return { content, readArchiveIds };
}

function rulesNeedBody(rules: readonly ClassifiableRule[]): boolean {
  // Model requests always carry sender, subject and body (ADR-0019), whatever fields the stored
  // plan names, so any rule with a semantic clause needs the archived body.
  return rules.some(
    (rule) => rule.plan.semantic !== undefined || referencedFilterFields(rule.plan).has("body"),
  );
}

/**
 * A stable, bounded fingerprint of the rules this pass evaluates.
 *
 * The full ordered rule set matters: first match wins, and a revision or category change has to
 * invalidate every capture's mark so the changed rule is evaluated against the whole archive once.
 */
function filingRulesKey(rules: readonly ClassifiableRule[]): string {
  const source = JSON.stringify(rules.map((rule) => [rule.id, rule.categoryId ?? null, rule.plan]));
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return `${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}

type RawClassification = {
  categoryId: string | null;
  confidence: number | null;
  filterRuleId: string | null;
  method: string | null;
  origin: string | null;
};

type ProfileCapture = ClassifiableCapture & { orderedAt: string };

type ProfileCaptures = {
  archiveBySource: Map<string, string>;
  captures: ProfileCapture[];
  needsBody: boolean;
  rawClassifications: Map<string, RawClassification>;
  readArchiveIds: Set<string>;
};

type ModelEligibility = {
  activeSince: string | undefined;
  allowExisting: boolean;
  ruleCreatedAt: ReadonlyMap<string, string>;
};

const FACT_LOOKUP_BATCH = 400;

function modelEligible(
  capturedAt: string | undefined,
  filterRuleId: string,
  eligibility: ModelEligibility,
): boolean {
  if (eligibility.allowExisting) return true;
  if (capturedAt === undefined) return true;
  const ruleCreatedAt = eligibility.ruleCreatedAt.get(filterRuleId);
  if (ruleCreatedAt !== undefined && capturedAt < ruleCreatedAt) return false;
  return eligibility.activeSince === undefined || capturedAt >= eligibility.activeSince;
}

function emptyProfileCaptures(needsBody: boolean): ProfileCaptures {
  return {
    archiveBySource: new Map(),
    captures: [],
    needsBody,
    rawClassifications: new Map(),
    readArchiveIds: new Set(),
  };
}

function compareCaptureRows(left: CaptureRow, right: CaptureRow): number {
  return left.created_at === right.created_at
    ? right.id.localeCompare(left.id)
    : right.created_at.localeCompare(left.created_at);
}

/** Captures not yet marked or waiting for this rule set. */
async function selectBaseRows(
  database: LocalStore,
  profileId: string,
  rulesKey: string,
): Promise<CaptureRow[]> {
  return database.getAllAsync<CaptureRow>(
    `SELECT ${CAPTURE_COLUMNS}
       ${CAPTURE_JOIN}
      WHERE si.tenant_id = ?
        AND ${NOT_FILED_IN_ARCHIVED_CATEGORY_SQL}
        AND NOT EXISTS (
          SELECT 1 FROM filing_marks fm
           WHERE fm.tenant_id = si.tenant_id
             AND fm.source_item_id = si.id
             AND fm.rules_key = ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM filing_waiting fp
           WHERE fp.tenant_id = si.tenant_id
             AND fp.source_item_id = si.id
             AND fp.rules_key = ?
        )
      ORDER BY si.created_at DESC, si.id DESC`,
    [profileId, rulesKey, rulesKey],
  );
}

/** Certain facts for the rows being filed only, never the whole tenant's archive. */
async function factsForRows(
  database: LocalStore,
  profileId: string,
  rows: readonly CaptureRow[],
): Promise<FactRow[]> {
  const ids = [...new Set(rows.map((row) => row.id))];
  const facts: FactRow[] = [];
  for (let start = 0; start < ids.length; start += FACT_LOOKUP_BATCH) {
    const chunk = ids.slice(start, start + FACT_LOOKUP_BATCH);
    const placeholders = chunk.map(() => "?").join(",");
    const chunkFacts = await database.getAllAsync<FactRow>(
      `SELECT source_item_id, kind, value
         FROM source_facts
        WHERE tenant_id = ? AND certainty = 'certain' AND value IS NOT NULL
          AND source_item_id IN (${placeholders})`,
      [profileId, ...chunk],
    );
    facts.push(...chunkFacts);
  }
  return facts;
}

async function loadCapturesFromRows(
  database: LocalStore,
  profileId: string,
  rows: readonly CaptureRow[],
  rules: readonly ClassifiableRule[],
  needsBody: boolean,
): Promise<ProfileCaptures> {
  if (rows.length === 0) return emptyProfileCaptures(needsBody);
  const facts = await factsForRows(database, profileId, rows);
  const envelope: EnvelopeRead = needsBody
    ? await envelopeContent(profileId, rows)
    : { content: new Map(), readArchiveIds: new Set() };
  const factsBySource = factValueMap(facts);
  const archiveBySource = new Map<string, string>();
  const rawClassifications = new Map<string, RawClassification>();

  const captures: ProfileCapture[] = rows.map((row) => {
    archiveBySource.set(row.id, row.archive_id);
    rawClassifications.set(row.id, {
      categoryId: row.class_category_id,
      confidence: row.class_confidence,
      filterRuleId: row.class_rule_id,
      method: row.class_method,
      origin: row.class_origin,
    });
    // An Unfiled row from an archived target still carries its deciding rule id. Blank that id
    // only when the rule now has a live target, so Restore rewrites the row; while the target is
    // archived the same rule id skips a rewrite, no-category rules skip identical rewrites, and a
    // paused or deleted rule still withdraws by its rule id.
    const ruleHasLiveTarget =
      row.class_category_id === null &&
      rules.some((rule) => rule.id === row.class_rule_id && rule.categoryId !== undefined);
    const existing =
      row.class_origin === null
        ? undefined
        : {
            confidence: undefined,
            filterRuleId: ruleHasLiveTarget ? undefined : (row.class_rule_id ?? undefined),
            method: row.class_method ?? "deterministic",
            name: undefined,
            origin: row.class_origin === "server" ? ("server" as const) : ("device" as const),
            rationale: undefined,
          };
    const content = envelope.content.get(row.archive_id);
    return {
      capturedAt: row.captured_at,
      category: existing,
      content,
      factValues: factsBySource.get(row.id) ?? {},
      orderedAt: row.created_at,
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

  return {
    archiveBySource,
    captures,
    needsBody,
    rawClassifications,
    readArchiveIds: envelope.readArchiveIds,
  };
}

function mergeProfileCaptures(target: ProfileCaptures, addition: ProfileCaptures): void {
  if (addition.captures.length === 0) return;
  target.needsBody = target.needsBody || addition.needsBody;
  for (const [key, value] of addition.archiveBySource) target.archiveBySource.set(key, value);
  for (const [key, value] of addition.rawClassifications) {
    target.rawClassifications.set(key, value);
  }
  for (const id of addition.readArchiveIds) target.readArchiveIds.add(id);
  target.captures = [...target.captures, ...addition.captures].sort((left, right) =>
    left.orderedAt === right.orderedAt
      ? right.sourceItemId.localeCompare(left.sourceItemId)
      : right.orderedAt.localeCompare(left.orderedAt),
  );
}

/** Newly arrived rows saved after this pass loaded its first page. */
async function freshCapturesForProfile(
  database: LocalStore,
  profileId: string,
  rules: readonly ClassifiableRule[],
  rulesKey: string,
  seenSourceIds: ReadonlySet<string>,
): Promise<ProfileCaptures> {
  const rows = (await selectBaseRows(database, profileId, rulesKey)).filter(
    (row) => !seenSourceIds.has(row.id),
  );
  return loadCapturesFromRows(database, profileId, rows, rules, rulesNeedBody(rules));
}

async function capturesForProfile(
  database: LocalStore,
  profileId: string,
  rules: readonly ClassifiableRule[],
  rulesKey: string,
  modelConfigured: boolean,
  eligibility: ModelEligibility,
): Promise<ProfileCaptures> {
  const needsBody = rulesNeedBody(rules);
  const baseRows = await selectBaseRows(database, profileId, rulesKey);

  const pendingRefs = rules.some((rule) => rule.plan.semantic !== undefined)
    ? await listPendingFilingCaptures(database, profileId, rulesKey, MODEL_ASK_BATCH, {
        activeSince: eligibility.activeSince,
        allowExisting: eligibility.allowExisting,
        modelConfigured,
      })
    : [];
  const pendingRows =
    pendingRefs.length === 0
      ? []
      : await database.getAllAsync<CaptureRow>(
          `SELECT ${CAPTURE_COLUMNS}
             ${CAPTURE_JOIN}
            WHERE si.tenant_id = ?
              AND ${NOT_FILED_IN_ARCHIVED_CATEGORY_SQL}
              AND si.id IN (${pendingRefs.map(() => "?").join(",")})
            ORDER BY si.created_at DESC, si.id DESC`,
          [profileId, ...pendingRefs.map((entry) => entry.sourceItemId)],
        );
  // Newest first so model slots and the visible first pass check new arrivals before older waiting
  // captures, while deterministic writes settle every row in the pass regardless of order.
  const rowsById = new Map<string, CaptureRow>();
  for (const row of [...baseRows, ...pendingRows]) rowsById.set(row.id, row);
  const rows = [...rowsById.values()].sort(compareCaptureRows);
  return loadCapturesFromRows(database, profileId, rows, rules, needsBody);
}

function semanticKey(sourceItemId: string, filterRuleId: string): string {
  return `${sourceItemId}${DECISION_KEY_SEPARATOR}${filterRuleId}`;
}

function filterByLiveRules<T>(
  bySource: ReadonlyMap<string, ReadonlyMap<string, T>> | undefined,
  liveRuleIds: ReadonlySet<string>,
): Map<string, Map<string, T>> {
  const kept = new Map<string, Map<string, T>>();
  if (bySource === undefined) return kept;
  for (const [sourceItemId, byRule] of bySource) {
    const entries = new Map<string, T>();
    for (const [filterRuleId, value] of byRule) {
      if (liveRuleIds.has(filterRuleId)) entries.set(filterRuleId, value);
    }
    if (entries.size > 0) kept.set(sourceItemId, entries);
  }
  return kept;
}

function mergeDecisions(
  base: ReadonlyMap<string, ReadonlyMap<string, SemanticDecisionAnswer>>,
  addition: ReadonlyMap<string, ReadonlyMap<string, SemanticDecisionAnswer>>,
): Map<string, Map<string, SemanticDecisionAnswer>> {
  const merged = new Map<string, Map<string, SemanticDecisionAnswer>>();
  for (const source of [base, addition]) {
    for (const [sourceItemId, byRule] of source) {
      const rules = merged.get(sourceItemId) ?? new Map<string, SemanticDecisionAnswer>();
      for (const [filterRuleId, decision] of byRule) rules.set(filterRuleId, decision);
      merged.set(sourceItemId, rules);
    }
  }
  return merged;
}

/** Turns a resolution result into the answers the classification walk reads. */
function answersFromResolution(resolved: {
  decisions: ReadonlyMap<string, ReadonlyMap<string, FilterDecision>>;
  notSure?: ReadonlyMap<string, ReadonlyMap<string, { confidence: number }>>;
}): {
  answers: Map<string, Map<string, SemanticDecisionAnswer>>;
  confidences: Map<string, number>;
} {
  const answers = new Map<string, Map<string, SemanticDecisionAnswer>>();
  const confidences = new Map<string, number>();
  for (const [sourceItemId, byRule] of resolved.decisions) {
    for (const [filterRuleId, decision] of byRule) {
      const confidence = resolved.notSure?.get(sourceItemId)?.get(filterRuleId)?.confidence;
      const entry = answers.get(sourceItemId) ?? new Map<string, SemanticDecisionAnswer>();
      if (confidence === undefined) {
        entry.set(filterRuleId, decision);
      } else {
        entry.set(filterRuleId, "not-sure");
        confidences.set(semanticKey(sourceItemId, filterRuleId), confidence);
      }
      answers.set(sourceItemId, entry);
    }
  }
  for (const [sourceItemId, byRule] of resolved.notSure ?? []) {
    for (const [filterRuleId, answer] of byRule) {
      if (answers.get(sourceItemId)?.has(filterRuleId) === true) continue;
      const entry = answers.get(sourceItemId) ?? new Map<string, SemanticDecisionAnswer>();
      entry.set(filterRuleId, "not-sure");
      answers.set(sourceItemId, entry);
      confidences.set(semanticKey(sourceItemId, filterRuleId), answer.confidence);
    }
  }
  return { answers, confidences };
}

function rememberedDecisions(saved: readonly StoredSemanticDecision[]): {
  attemptTimes: Map<string, string>;
  decisions: Map<string, Map<string, SemanticDecisionAnswer>>;
  models: Map<string, string>;
  notSureConfidence: Map<string, number>;
} {
  const attemptTimes = new Map<string, string>();
  const decisions = new Map<string, Map<string, SemanticDecisionAnswer>>();
  const models = new Map<string, string>();
  const notSureConfidence = new Map<string, number>();
  for (const row of saved) {
    const key = semanticKey(row.sourceItemId, row.filterRuleId);
    attemptTimes.set(key, row.updatedAt);
    if (row.model !== null) models.set(key, row.model);
    if (row.notSureConfidence !== null) {
      const byRule = decisions.get(row.sourceItemId) ?? new Map<string, SemanticDecisionAnswer>();
      byRule.set(row.filterRuleId, "not-sure");
      decisions.set(row.sourceItemId, byRule);
      notSureConfidence.set(key, row.notSureConfidence);
      continue;
    }
    if (row.decision === "undecided") continue;
    const byRule = decisions.get(row.sourceItemId) ?? new Map<string, SemanticDecisionAnswer>();
    byRule.set(row.filterRuleId, row.decision);
    decisions.set(row.sourceItemId, byRule);
  }
  return { attemptTimes, decisions, models, notSureConfidence };
}

/**
 * Puts captures never asked about ahead of previously failed ones, so a few unreachable-model
 * captures cannot hold the rest of the queue at the front of the per-pass limit.
 */
function orderPendingForModel(
  pending: readonly AwaitingModel[],
  attemptTimes: ReadonlyMap<string, string>,
): AwaitingModel[] {
  return pending
    .map((entry, index) => ({
      attempt: attemptTimes.get(semanticKey(entry.capture.sourceItemId, entry.filterRuleId)),
      entry,
      index,
    }))
    .sort((left, right) => {
      if (left.attempt === undefined && right.attempt === undefined)
        return left.index - right.index;
      if (left.attempt === undefined) return -1;
      if (right.attempt === undefined) return 1;
      const byTime = left.attempt.localeCompare(right.attempt);
      return byTime !== 0 ? byTime : left.index - right.index;
    })
    .map((item) => item.entry);
}

function localWritesFor(
  writes: readonly {
    categoryId: string | undefined;
    filterRuleId: string;
    rationale: string | undefined;
    sourceItemId: string;
  }[],
  semanticDecisions: ReadonlyMap<string, ReadonlyMap<string, SemanticDecisionAnswer>>,
  semanticModel: string | undefined,
  semanticModels: ReadonlyMap<string, string>,
): LocalClassificationWrite[] {
  return writes.map((write) => {
    const key = semanticKey(write.sourceItemId, write.filterRuleId);
    const semantic = semanticDecisions.get(write.sourceItemId)?.get(write.filterRuleId) === "match";
    // The model recorded on the answer that decided this row wins over the currently configured one:
    // the reader may have switched endpoints after that answer and before this pass re-applied it.
    const model = semanticModels.get(key) ?? semanticModel;
    return {
      categoryId: write.categoryId,
      filterRuleId: write.filterRuleId,
      ...(semantic
        ? {
            method: "semantic" as const,
            ...(model === undefined ? {} : { model }),
          }
        : { method: "deterministic" as const }),
      rationale: write.rationale,
      sourceItemId: write.sourceItemId,
    };
  });
}

function notSureWritesFor(
  profile: ProfileCaptures,
  notSureEntries: readonly AwaitingModel[],
  filed: ReadonlyMap<string, string>,
  preservedFilingIds: ReadonlySet<string>,
  notSureConfidence: ReadonlyMap<string, number>,
  semanticModel: string | undefined,
  semanticModels: ReadonlyMap<string, string>,
): LocalClassificationWrite[] {
  // A low-confidence model answer is a settled result, not a request to keep waiting: it is stored
  // as a not-sure decision so it is not asked again while a later rule waits, and an Unfiled
  // semantic row with the model's confidence and the fixed "Not sure" rationale is written only
  // when no rule files the capture and no rule is still pending. A rule change reopens it. A failed
  // request has no not-sure answer, so its rule stays pending for the next pass and a later model
  // match can still take over.
  const notSureWrites: LocalClassificationWrite[] = [];
  const notSureWritten = new Set<string>();
  for (const entry of notSureEntries) {
    const sourceItemId = entry.capture.sourceItemId;
    if (
      filed.has(sourceItemId) ||
      notSureWritten.has(sourceItemId) ||
      preservedFilingIds.has(sourceItemId)
    ) {
      continue;
    }
    const key = semanticKey(sourceItemId, entry.filterRuleId);
    const confidence = notSureConfidence.get(key);
    if (confidence === undefined) continue;
    const current = profile.rawClassifications.get(sourceItemId);
    if (
      current !== undefined &&
      current.origin === "device" &&
      current.method === "semantic" &&
      current.categoryId === null &&
      current.filterRuleId === entry.filterRuleId &&
      current.confidence === confidence
    ) {
      notSureWritten.add(sourceItemId);
      continue;
    }
    notSureWritten.add(sourceItemId);
    // Keep the model that produced this below-threshold answer even if the configuration changed.
    const model = semanticModels.get(key) ?? semanticModel;
    notSureWrites.push({
      categoryId: undefined,
      confidence,
      filterRuleId: entry.filterRuleId,
      method: "semantic",
      ...(model === undefined ? {} : { model }),
      rationale: NOT_SURE_RATIONALE,
      sourceItemId,
    });
  }
  return notSureWrites;
}

/**
 * Keeps the in-memory capture view in step with what was just persisted, so the next stage of the
 * same pass neither rewrites an identical classification nor misses a withdrawal.
 */
function applySavedClassificationState(
  profile: ProfileCaptures,
  localWrites: readonly LocalClassificationWrite[],
  notSureWrites: readonly LocalClassificationWrite[],
  withdrawals: readonly { sourceItemId: string }[],
): void {
  const capturesById = new Map(profile.captures.map((capture) => [capture.sourceItemId, capture]));
  for (const write of [...localWrites, ...notSureWrites]) {
    const capture = capturesById.get(write.sourceItemId);
    if (capture === undefined) continue;
    const method = write.method ?? "deterministic";
    profile.rawClassifications.set(write.sourceItemId, {
      categoryId: write.categoryId ?? null,
      confidence: method === "semantic" ? (write.confidence ?? null) : 1,
      filterRuleId: write.filterRuleId,
      method,
      origin: "device",
    });
    capture.category = {
      confidence: undefined,
      filterRuleId: write.filterRuleId,
      method,
      name: undefined,
      origin: "device",
      rationale: write.rationale,
    };
  }
  for (const withdrawal of withdrawals) {
    const capture = capturesById.get(withdrawal.sourceItemId);
    if (capture === undefined) continue;
    profile.rawClassifications.set(withdrawal.sourceItemId, {
      categoryId: null,
      confidence: null,
      filterRuleId: null,
      method: null,
      origin: null,
    });
    capture.category = undefined;
  }
}

async function recordProgressFor(
  database: LocalStore,
  profileId: string,
  profile: ProfileCaptures,
  pending: readonly AwaitingModel[],
  progressIds: ReadonlySet<string> | undefined,
  rulesKey: string,
  now: () => string,
): Promise<void> {
  const pendingIds = new Set(pending.map((entry) => entry.capture.sourceItemId));
  const ids =
    progressIds === undefined
      ? profile.captures.map((capture) => capture.sourceItemId)
      : [...progressIds];
  const settledIds: string[] = [];
  for (const sourceItemId of ids) {
    if (pendingIds.has(sourceItemId)) continue;
    if (!profile.needsBody) {
      settledIds.push(sourceItemId);
      continue;
    }
    const archiveId = profile.archiveBySource.get(sourceItemId) ?? sourceItemId;
    if (profile.readArchiveIds.has(archiveId)) settledIds.push(sourceItemId);
  }
  const pendingWrites: PendingFiling[] = pending
    .filter((entry) =>
      progressIds === undefined ? true : progressIds.has(entry.capture.sourceItemId),
    )
    .filter((entry) =>
      profile.readArchiveIds.has(
        profile.archiveBySource.get(entry.capture.sourceItemId) ?? entry.capture.sourceItemId,
      ),
    )
    .map((entry) => ({
      filterRuleId: entry.filterRuleId,
      sourceItemId: entry.capture.sourceItemId,
    }));
  if (settledIds.length > 0 || pendingWrites.length > 0) {
    try {
      await recordFilingProgress(database, profileId, settledIds, pendingWrites, rulesKey, now);
    } catch {
      // Already logged; an unmarked capture is simply evaluated again next pass.
    }
  }
}

async function fileProfile(
  database: LocalStore,
  profileId: string,
  now: () => string,
): Promise<{ changed: number; failed: number }> {
  await ensureBuiltInCategories(database, profileId);
  const loadRules = async () => {
    const revisions = await listLocalFilterRevisions(database, profileId);
    const baseRules = classifiableRules(revisions);
    // The fingerprint follows the rule's own target so archiving a category does not re-open every
    // already settled capture. Filing itself releases an archived target: a capture already filed in
    // an archived category is excluded from selection and left untouched, while a new capture matching
    // such a rule lands in Unfiled rather than being filed into a category that has been archived.
    // Only Restore (then normal filing resumes) or Delete changes a message filed there.
    const rulesKey = filingRulesKey(baseRules);
    const archivedRows = await database.getAllAsync<{ id: string }>(
      "SELECT id FROM categories WHERE tenant_id = ? AND archived_at IS NOT NULL",
      [profileId],
    );
    const archivedIds = new Set(archivedRows.map((row) => row.id));
    const rules = baseRules.map((rule) =>
      rule.categoryId !== undefined && archivedIds.has(rule.categoryId)
        ? { ...rule, categoryId: undefined }
        : rule,
    );
    return {
      knownRuleIds: new Set(revisions.map((revision) => revision.id)),
      revisions,
      rules,
      rulesKey,
    };
  };
  let { knownRuleIds, revisions, rules, rulesKey } = await loadRules();
  const hasSemanticRules = rules.some((rule) => rule.plan.semantic !== undefined);
  const config = hasSemanticRules ? await readDeviceSemanticConfig(profileId) : undefined;
  const firstRevisionAt = new Map<string, { createdAt: string; version: number }>();
  for (const revision of revisions) {
    const first = firstRevisionAt.get(revision.seriesId);
    if (first === undefined || revision.version < first.version) {
      firstRevisionAt.set(revision.seriesId, {
        createdAt: revision.createdAt,
        version: revision.version,
      });
    }
  }
  const eligibility: ModelEligibility = {
    activeSince: config?.activeSince,
    allowExisting: config?.allowExisting === true,
    // Pause, enable and rename each append a revision with a new id and created_at. Eligibility
    // stays the series' first revision so an older waiting capture is not treated as too old when
    // the rule becomes a new revision.
    ruleCreatedAt: new Map(
      revisions.map((revision) => [
        revision.id,
        firstRevisionAt.get(revision.seriesId)?.createdAt ?? revision.createdAt,
      ]),
    ),
  };

  const profile = await capturesForProfile(
    database,
    profileId,
    rules,
    rulesKey,
    config !== undefined,
    eligibility,
  );
  if (profile.captures.length === 0) return { changed: 0, failed: 0 };
  const seenSourceIds = new Set(profile.captures.map((capture) => capture.sourceItemId));

  const saved = hasSemanticRules ? await listSemanticDecisions(database, profileId) : [];
  const remembered = rememberedDecisions(saved);
  let semanticDecisions = new Map(remembered.decisions);
  const semanticModels = new Map(remembered.models);
  const notSureConfidence = new Map(remembered.notSureConfidence);
  const semanticModel = config?.model;
  const attemptedModelKeys = new Set<string>();
  let asks = 0;
  let changed = 0;
  let failed = 0;
  let progressIds: Set<string> | undefined;
  let recheckFresh = false;
  let stopAfterStage = false;

  for (;;) {
    if (recheckFresh) {
      recheckFresh = false;
      // While Relay is closed only the archive receives arrivals; derive them before re-reading
      // source_items. Derivation is advisory here, so a failure must not stop the filing pass.
      try {
        await deriveArchivedCaptures({ stopAtFirstUnchangedPage: true });
      } catch (error: unknown) {
        logMobileError("background.local_filing_arrival_derivation_failed", error, {
          code: "LOCAL_FILING_ARRIVAL_DERIVATION_FAILED",
          integration: "relay-device-ingress",
          operation: "deriveArchivedCaptures",
        });
      }
      const fresh = await freshCapturesForProfile(
        database,
        profileId,
        rules,
        rulesKey,
        seenSourceIds,
      );
      if (fresh.captures.length > 0) {
        mergeProfileCaptures(profile, fresh);
        const freshIds = fresh.captures.map((capture) => capture.sourceItemId);
        for (const sourceItemId of freshIds) seenSourceIds.add(sourceItemId);
        progressIds =
          progressIds === undefined ? undefined : new Set([...progressIds, ...freshIds]);
      }
    }

    const stage = classificationPass(
      profile.captures,
      rules,
      semanticDecisions.size > 0 ? semanticDecisions : undefined,
    );
    // Deleting a rule removes every revision from filter_rules, while pausing or editing keeps them.
    // A message a deleted rule filed stays filed unless a live rule matches it; pausing still
    // withdraws as before.
    const preservedFilingIds = new Set<string>();
    for (const [sourceItemId, existing] of profile.rawClassifications) {
      if (
        existing.categoryId !== null &&
        existing.filterRuleId !== null &&
        !knownRuleIds.has(existing.filterRuleId)
      ) {
        preservedFilingIds.add(sourceItemId);
      }
    }
    const withdrawals = stage.withdrawals.filter(
      (withdrawal) => !preservedFilingIds.has(withdrawal.sourceItemId),
    );
    const notSureWrites = notSureWritesFor(
      profile,
      stage.notSure,
      stage.filed,
      preservedFilingIds,
      notSureConfidence,
      semanticModel,
      semanticModels,
    );
    const localWrites = localWritesFor(
      stage.writes,
      semanticDecisions,
      semanticModel,
      semanticModels,
    );
    if (localWrites.length > 0 || withdrawals.length > 0 || notSureWrites.length > 0) {
      const result = await recordLocalClassifications(
        database,
        profileId,
        [...localWrites, ...notSureWrites],
        withdrawals.map((withdrawal) => ({ sourceItemId: withdrawal.sourceItemId })),
        now,
        { requireLiveRules: true },
      );
      changed += result.changed;
      failed += result.failed;
      // Announce each settled stage while a long model wait is still running, so an open inbox
      // shows a text-rule result without waiting for the rest of the pass.
      if (result.changed > 0) notifyArchiveChanged("all");
      if (result.failed > 0) return { changed, failed };
      applySavedClassificationState(profile, localWrites, notSureWrites, withdrawals);
    }

    await recordProgressFor(
      database,
      profileId,
      profile,
      stage.pending,
      progressIds,
      rulesKey,
      now,
    );

    if (stopAfterStage || config === undefined || asks >= MODEL_ASK_BATCH) break;

    const rulesById = new Map(rules.map((rule) => [rule.id, rule]));
    const eligiblePending = stage.pending.filter((entry) => {
      const archiveId =
        profile.archiveBySource.get(entry.capture.sourceItemId) ?? entry.capture.sourceItemId;
      return (
        profile.readArchiveIds.has(archiveId) &&
        modelEligible(entry.capture.capturedAt, entry.filterRuleId, eligibility) &&
        !attemptedModelKeys.has(semanticKey(entry.capture.sourceItemId, entry.filterRuleId)) &&
        rulesById.get(entry.filterRuleId)?.plan.semantic !== undefined
      );
    });
    const next = orderPendingForModel(eligiblePending, remembered.attemptTimes)[0];
    if (next === undefined) break;
    attemptedModelKeys.add(semanticKey(next.capture.sourceItemId, next.filterRuleId));
    asks += 1;
    let liveRuleIds: Set<string> | undefined;
    try {
      const resolved = await resolveAwaitingModel([next], rules, {
        config,
        database,
        tenantId: profileId,
      });
      if (
        resolved.evaluated > 0 ||
        resolved.decisions.size > 0 ||
        (resolved.notSure?.size ?? 0) > 0
      ) {
        // A rule deleted while the model call was in flight must not come back through answers
        // written after its deletion. Everything already sent to the model stays disclosed on its
        // own row; only answers for rules that still exist are recorded and applied.
        const liveRuleRows = await database.getAllAsync<{ id: string }>(
          "SELECT id FROM filter_rules WHERE tenant_id = ?",
          [profileId],
        );
        liveRuleIds = new Set(liveRuleRows.map((row) => row.id));
        const liveDecisions = filterByLiveRules(resolved.decisions, liveRuleIds);
        const liveNotSure = filterByLiveRules(resolved.notSure, liveRuleIds);
        if (liveDecisions.size > 0 || liveNotSure.size > 0) {
          const converted = answersFromResolution({
            decisions: liveDecisions,
            notSure: liveNotSure,
          });
          try {
            await recordSemanticDecisionAnswers(database, profileId, liveDecisions, {
              model: config.model,
              notSure: liveNotSure,
            });
          } catch {
            // Already logged. The answers still apply to this pass; the next pass will ask again
            // only if this write failed, because the capture is not marked unless its pass settled.
          }
          semanticDecisions = mergeDecisions(semanticDecisions, converted.answers);
          for (const [sourceItemId, byRule] of converted.answers) {
            for (const filterRuleId of byRule.keys()) {
              semanticModels.set(semanticKey(sourceItemId, filterRuleId), config.model);
            }
          }
          for (const [key, confidence] of converted.confidences) {
            notSureConfidence.set(key, confidence);
          }
        }
      }
    } catch (error: unknown) {
      logMobileError("background.local_filing_semantic_failed", error, {
        code: "LOCAL_FILING_SEMANTIC_FAILED",
        integration: "device-semantic",
        operation: "resolveAwaitingModel",
      });
    }

    const rulesChanged =
      liveRuleIds !== undefined &&
      (liveRuleIds.size !== knownRuleIds.size ||
        [...knownRuleIds].some((ruleId) => !liveRuleIds.has(ruleId)));
    if (rulesChanged) {
      const reloaded = await loadRules();
      knownRuleIds = reloaded.knownRuleIds;
      revisions = reloaded.revisions;
      rules = reloaded.rules;
      rulesKey = reloaded.rulesKey;
      // The rule key changed under this pass; rewrite every loaded capture's progress under it and
      // let the next pass (or open) pick up the rest of the archive. Do not treat every older row as
      // a fresh arrival under the new key.
      progressIds = undefined;
      recheckFresh = false;
      stopAfterStage = true;
    } else {
      progressIds = new Set([next.capture.sourceItemId]);
      recheckFresh = true;
    }
  }

  return { changed, failed };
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
let passGeneration = 0;

/**
 * Files every capture in every profile on the phone that has local rules.
 *
 * Concurrent callers share an in-flight pass and ask for one follow-up pass, and their returned
 * promise resolves only after that follow-up, so a capture derived during the pass is filed before
 * a headless task awaiting this reports done. The archive change signal is sent only when something
 * changed, so an idle foreground pass costs a read and no inbox refresh.
 */
export function runLocalFilingPass(): Promise<LocalFilingPassResult> {
  if (runningPass !== undefined) {
    rerunRequested = true;
    return runningPass;
  }
  const generation = passGeneration;
  const run = async (): Promise<LocalFilingPassResult> => {
    let combined: LocalFilingPassResult = { changed: 0, failed: 0, profiles: 0 };
    try {
      for (;;) {
        rerunRequested = false;
        const result = await runPass();
        combined = {
          changed: combined.changed + result.changed,
          failed: combined.failed + result.failed,
          profiles: Math.max(combined.profiles, result.profiles),
        };
        if (!rerunRequested) break;
      }
      return combined;
    } finally {
      if (generation === passGeneration) {
        runningPass = undefined;
        rerunRequested = false;
      }
    }
  };
  runningPass = run();
  return runningPass;
}

/**
 * Drops the module's in-flight pass state so a failed test cannot block later ones.
 *
 * An abandoned pass keeps running in the background, so the generation check above keeps its
 * `finally` from clearing a newer pass's state.
 */
export function resetLocalFilingPassForTests(): void {
  passGeneration += 1;
  runningPass = undefined;
  rerunRequested = false;
}
