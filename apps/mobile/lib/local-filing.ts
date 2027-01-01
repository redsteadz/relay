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
import { logMobileError, runInBackground } from "./observability";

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

type ProfileCaptures = {
  archiveBySource: Map<string, string>;
  captures: ClassifiableCapture[];
  needsBody: boolean;
  rawClassifications: Map<string, RawClassification>;
  readArchiveIds: Set<string>;
};

type ModelEligibility = {
  activeSince: string | undefined;
  allowExisting: boolean;
  ruleCreatedAt: ReadonlyMap<string, string>;
};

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

async function capturesForProfile(
  database: LocalStore,
  profileId: string,
  rules: readonly ClassifiableRule[],
  rulesKey: string,
  modelConfigured: boolean,
  eligibility: ModelEligibility,
): Promise<ProfileCaptures> {
  const needsBody = rulesNeedBody(rules);
  const baseRows = await database.getAllAsync<CaptureRow>(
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
  const rows = [...baseRows, ...pendingRows].sort((left, right) =>
    left.created_at === right.created_at
      ? right.id.localeCompare(left.id)
      : right.created_at.localeCompare(left.created_at),
  );
  if (rows.length === 0) {
    return {
      archiveBySource: new Map(),
      captures: [],
      needsBody,
      rawClassifications: new Map(),
      readArchiveIds: new Set(),
    };
  }

  const facts = await database.getAllAsync<FactRow>(
    `SELECT source_item_id, kind, value
       FROM source_facts
      WHERE tenant_id = ? AND certainty = 'certain' AND value IS NOT NULL`,
    [profileId],
  );
  const envelope: EnvelopeRead = needsBody
    ? await envelopeContent(profileId, rows)
    : { content: new Map(), readArchiveIds: new Set() };
  const factsBySource = factValueMap(facts);
  const archiveBySource = new Map<string, string>();
  const rawClassifications = new Map<string, RawClassification>();

  const captures = rows.map((row) => {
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

async function fileProfile(
  database: LocalStore,
  profileId: string,
  now: () => string,
): Promise<{ changed: number; failed: number }> {
  await ensureBuiltInCategories(database, profileId);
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

  // Deleting a rule removes every revision from filter_rules, while pausing or editing keeps them.
  // A message a deleted rule filed stays filed unless a live rule matches it; pausing still
  // withdraws as before.
  const knownRuleIds = new Set(revisions.map((revision) => revision.id));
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

  const saved = hasSemanticRules ? await listSemanticDecisions(database, profileId) : [];
  const remembered = rememberedDecisions(saved);
  let semanticDecisions = new Map(remembered.decisions);
  const semanticModels = new Map(remembered.models);
  const notSureConfidence = new Map(remembered.notSureConfidence);
  let semanticModel: string | undefined;
  const first = classificationPass(
    profile.captures,
    rules,
    semanticDecisions.size > 0 ? semanticDecisions : undefined,
  );
  let writes = first.writes;
  let withdrawals = first.withdrawals.filter(
    (withdrawal) => !preservedFilingIds.has(withdrawal.sourceItemId),
  );
  let pending = first.pending;
  let filed = first.filed;
  let notSureEntries = first.notSure;

  const eligiblePending = pending.filter((entry) => {
    // Never ask about a capture whose text could not be read this pass: without its body the model
    // can return a wrong no-match that is then stored as settled. It stays waiting for a later pass.
    const archiveId =
      profile.archiveBySource.get(entry.capture.sourceItemId) ?? entry.capture.sourceItemId;
    return (
      profile.readArchiveIds.has(archiveId) &&
      modelEligible(entry.capture.capturedAt, entry.filterRuleId, eligibility)
    );
  });
  if (eligiblePending.length > 0 && config !== undefined) {
    semanticModel = config.model;
    try {
      const resolved = await resolveAwaitingModel(
        orderPendingForModel(eligiblePending, remembered.attemptTimes),
        rules,
        {
          config,
          database,
          tenantId: profileId,
        },
      );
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
        const liveRuleIds = new Set(liveRuleRows.map((row) => row.id));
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
          const full = classificationPass(profile.captures, rules, semanticDecisions);
          writes = full.writes;
          withdrawals = full.withdrawals.filter(
            (withdrawal) => !preservedFilingIds.has(withdrawal.sourceItemId),
          );
          pending = full.pending;
          filed = full.filed;
          notSureEntries = full.notSure;
        }
      }
    } catch (error: unknown) {
      logMobileError("background.local_filing_semantic_failed", error, {
        code: "LOCAL_FILING_SEMANTIC_FAILED",
        integration: "device-semantic",
        operation: "resolveAwaitingModel",
      });
    }
  }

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
    const model = semanticModel ?? semanticModels.get(key);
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

  let result: { changed: number; failed: number } = { changed: 0, failed: 0 };
  if (writes.length > 0 || withdrawals.length > 0 || notSureWrites.length > 0) {
    const localWrites: LocalClassificationWrite[] = writes.map((write) => {
      const key = semanticKey(write.sourceItemId, write.filterRuleId);
      const semantic =
        semanticDecisions.get(write.sourceItemId)?.get(write.filterRuleId) === "match";
      const model = semanticModel ?? semanticModels.get(key);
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

    result = await recordLocalClassifications(
      database,
      profileId,
      [...localWrites, ...notSureWrites],
      withdrawals.map((withdrawal) => ({ sourceItemId: withdrawal.sourceItemId })),
      now,
      { requireLiveRules: true },
    );
  }

  if (result.failed === 0) {
    const pendingIds = new Set(pending.map((entry) => entry.capture.sourceItemId));
    const settledIds = profile.captures
      .filter((capture) => {
        if (pendingIds.has(capture.sourceItemId)) return false;
        if (!profile.needsBody) return true;
        const archiveId = profile.archiveBySource.get(capture.sourceItemId) ?? capture.sourceItemId;
        return profile.readArchiveIds.has(archiveId);
      })
      .map((capture) => capture.sourceItemId);
    // An unreadable capture gets no waiting row: it stays unmarked, so the next pass reads it again
    // without taking one of the few slots that waiting captures share.
    const pendingWrites: PendingFiling[] = pending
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

  return result;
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
