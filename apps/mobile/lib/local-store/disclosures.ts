import { SEMANTIC_DISCLOSURE_PURPOSE, type SemanticDisclosure } from "@relay/contracts";

import type { DeviceSemanticResult } from "../device-semantic";
import type { LocalStore, SqlParameter } from "./database";

/**
 * What this device sent to a model, and where it went.
 *
 * [ADR-0019](../../../../docs/decisions/0019-device-semantic-evaluation.md) lets the device evaluate
 * a semantic clause against an endpoint the reader configured, which creates the disclosure
 * obligation the pipeline already carries. The device records its own from the start rather than
 * inheriting the gap in [#205](https://github.com/redsteadz/relay/issues/205), where the server path
 * records nothing.
 *
 * Metadata only, and that is the point. Field *names*, redaction counts, the endpoint host, the
 * model, the decision. Never the prompt, never a disclosed value, and deliberately not the model's
 * `rationale`: the server keeps that, but it is text a model wrote about a capture, and this store's
 * stated property is that it is no second home for such text. The decision and the rule that
 * produced it are what the dry-run review needs.
 *
 * `endpoint_host` matters more here than server-side. A device endpoint is frequently a machine on
 * the reader's own network, and history that implied OpenAI would be wrong in the direction that
 * matters.
 */
export type DeviceDisclosureRecord = {
  filterRuleId: string | undefined;
  id: string;
  result: DeviceSemanticResult;
  sourceItemId: string;
};

/**
 * What was removed, from where, and how much of it.
 *
 * The field name is kept because it discloses nothing new -- `disclosed_fields` already names every
 * field that was sent -- and it is the difference between "an email address was removed" and "an
 * email address was removed from the sender", which is the version a reader can act on.
 */
function redactionSummary(disclosure: SemanticDisclosure): string {
  return JSON.stringify(
    disclosure.redactions.map((entry) => ({
      count: entry.count,
      field: entry.field,
      kind: entry.kind,
    })),
  );
}

/**
 * Records one device evaluation.
 *
 * Written whether or not the model answered, because an attempt that sent data and got nothing
 * useful back still disclosed it. `disclosed` is false only when the clause was refused before
 * anything left the device, which is exactly the case `DeviceSemanticResult` reports by carrying no
 * disclosure.
 */
export async function recordDeviceDisclosure(
  database: LocalStore,
  tenantId: string,
  record: DeviceDisclosureRecord,
  now = new Date().toISOString(),
): Promise<void> {
  const sent = record.result.disclosure;
  await database.runAsync(
    `INSERT INTO ai_disclosures (
       tenant_id, id, source_item_id, filter_rule_id, model, disclosed_fields, redactions,
       purpose, decision, disclosed, confidence, failure_reason, endpoint_host, created_at,
       profile_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, id) DO NOTHING`,
    [
      tenantId,
      record.id,
      record.sourceItemId,
      record.filterRuleId ?? null,
      sent?.model ?? "",
      // The contract's own canonical list of names, rather than names re-derived from the entries
      // that carry values. A value here would make this the second home for captured text that the
      // schema's forbidden-column test exists to prevent.
      JSON.stringify(sent?.disclosure.disclosedFields ?? []),
      sent === undefined ? "[]" : redactionSummary(sent.disclosure),
      SEMANTIC_DISCLOSURE_PURPOSE,
      record.result.decision,
      sent === undefined ? 0 : 1,
      null,
      record.result.refusal ?? null,
      sent?.host ?? null,
      now,
      tenantId,
    ],
  );
}

export type StoredDeviceDisclosure = {
  created_at: string;
  decision: string;
  disclosed: number;
  disclosed_fields: string;
  endpoint_host: string | null;
  failure_reason: string | null;
  filter_rule_id: string | null;
  id: string;
  model: string;
  provider: string;
  purpose: string;
  redactions: string;
  source_item_id: string;
};

const DISCLOSURE_COLUMNS = `id, source_item_id, filter_rule_id, provider, model, disclosed_fields,
            redactions, purpose, decision, disclosed, failure_reason, endpoint_host, created_at`;

/** The device's own disclosure history, newest first, for the privacy screen to show beside the server's. */
export async function deviceDisclosures(
  database: LocalStore,
  tenantId: string,
  limit = 100,
): Promise<StoredDeviceDisclosure[]> {
  return database.getAllAsync<StoredDeviceDisclosure>(
    `SELECT ${DISCLOSURE_COLUMNS}
       FROM ai_disclosures
      WHERE tenant_id = ?
      ORDER BY created_at DESC
      LIMIT ?`,
    [tenantId, Math.max(1, Math.min(limit, 500))],
  );
}

/**
 * The latest attempt for one tenant, optionally for one rule and since a moment, only if it failed.
 *
 * Model failures need a home in the interface: a rule that keeps waiting for a model is
 * indistinguishable from one the model rejected, so the last fixed failure explanation is what
 * Settings and the rule show. A later success clears it, so the query looks at the latest attempt
 * rather than the latest failure.
 */
export async function latestDeviceFailure(
  database: LocalStore,
  tenantId: string,
  options: { filterRuleId?: string | undefined; since?: string | undefined } = {},
): Promise<StoredDeviceDisclosure | undefined> {
  const params: SqlParameter[] = [tenantId];
  let filter = "tenant_id = ?";
  if (options.filterRuleId !== undefined) {
    filter += " AND filter_rule_id = ?";
    params.push(options.filterRuleId);
  }
  if (options.since !== undefined) {
    filter += " AND created_at >= ?";
    params.push(options.since);
  }
  const row = await database.getFirstAsync<StoredDeviceDisclosure>(
    `SELECT ${DISCLOSURE_COLUMNS}
       FROM ai_disclosures
      WHERE ${filter}
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1`,
    params,
  );
  return row !== undefined && row !== null && row.failure_reason !== null ? row : undefined;
}

/** The latest attempt for each rule, only where that attempt failed, for the Rules list. */
export async function latestDeviceFailuresByRule(
  database: LocalStore,
  tenantId: string,
  options: { since?: string | undefined } = {},
): Promise<Map<string, StoredDeviceDisclosure>> {
  const params: SqlParameter[] = [tenantId];
  let sinceFilter = "";
  if (options.since !== undefined) {
    sinceFilter = " AND d.created_at >= ?";
    params.push(options.since);
  }
  // Rank each rule's rows once instead of running a correlated subquery per row: on a phone with
  // thousands of disclosures the old query took seconds every time Rules gained focus.
  const rows = await database.getAllAsync<StoredDeviceDisclosure>(
    `SELECT ${DISCLOSURE_COLUMNS}
       FROM (
         SELECT ${DISCLOSURE_COLUMNS},
                ROW_NUMBER() OVER (
                  PARTITION BY filter_rule_id
                  ORDER BY created_at DESC, rowid DESC
                ) AS rule_rank
           FROM ai_disclosures
          WHERE tenant_id = ?
            AND filter_rule_id IS NOT NULL
       ) d
      WHERE d.rule_rank = 1
        AND d.failure_reason IS NOT NULL${sinceFilter}`,
    params,
  );
  return new Map(
    rows
      .filter(
        (row): row is StoredDeviceDisclosure & { filter_rule_id: string } =>
          row.filter_rule_id !== null,
      )
      .map((row) => [row.filter_rule_id, row]),
  );
}
