import { AppError } from "@relay/observability";

import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import {
  demoArchiveInboxMessageMetadata,
  demoArchiveInboxPage,
  demoArchiveItem,
  demoArchiveTotals,
  demoSetArchiveHidden,
} from "@/lib/demo/archive";
import { demoModeEnabled } from "@/lib/demo/mode";
import {
  localStoreSupported,
  openLocalStore,
  type LocalStore,
  type SqlParameter,
} from "@/lib/local-store";
import { withExclusiveTransaction } from "@/lib/local-store/transaction";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress, {
  type ArchiveCursor,
  type ArchiveInboxMetadataItem,
  type ArchiveReadItem,
  type ArchiveReadStatus,
  type DerivedArchivePlaceholder,
  type DeviceStorageStatus,
} from "@/modules/relay-device-ingress";

import {
  appLabelFor,
  inboxItemForEvent,
  inboxRetention,
  inboxThreadKey,
  UNFILED_CATEGORY_KEY,
  type InboxCategory,
  type InboxContext,
  type InboxEventInput,
  type InboxFactInput,
  type InboxItem,
  type InboxSource,
} from "../models/inboxPresentation";

/**
 * The inbox read over the permanent archive, across every account on the phone.
 *
 * The archive is the source of truth for what arrived. Derived events, facts and classifications
 * are joined in by `(profileId, archiveId)` when they exist; a capture without a derived event is
 * still listed from its archive record, and a derived-only legacy row is listed from its placeholder
 * with status `derived-only`.
 *
 * Filters are part of this read, not a filter over the loaded page: the pager walks the whole
 * archive until it has a page of matching rows, so an old message that matches only after the
 * filter still appears even when hundreds of newer rows do not match. Each call is bounded to
 * ARCHIVE_INBOX_SCAN_LIMIT checked messages and returns a cursor so a rare match or a filter with
 * no matches stays responsive instead of scanning the whole archive in one call. Date bounds are
 * pushed into the archive scan itself.
 *
 * Quiet is recorded, not inferred: a row is quiet only when a rule cleared it with a dismissed or
 * snoozed decision, and the archive query filters Quiet before decrypting anything. A message can
 * be both Needs you and Quiet.
 *
 * An unfiltered All or Quiet page asks the archive for only as many rows as the page needs, so
 * opening a page decrypts the rows shown rather than a whole scan batch.
 */

export const ARCHIVE_INBOX_PAGE_SIZE = 50;
const ARCHIVE_INBOX_MAX_PAGE_SIZE = 200;
/** Most archive rows one call checks and decrypts before returning results so far and a cursor. */
export const ARCHIVE_INBOX_SCAN_LIMIT = 200;
const ARCHIVE_SCAN_BATCH = 200;
const PLACEHOLDER_BATCH_SIZE = 200;

export type ArchiveReason = "has-date" | "unsure";
export type ArchiveInboxList = "all" | "needs-you" | "quiet";

export type ArchiveInboxFilter = {
  /** Notification package name. Texts have no package and use `sourceKind: "sms"`. */
  applicationId?: string;
  /**
   * Any of these notification package names, for a control that selects more than one app.
   *
   * An empty list matches nothing rather than everything, so an unselected picker cannot widen a
   * read to the whole archive.
   */
  applicationIds?: readonly string[];
  sourceKind?: string;
  /** Category id, or `UNFILED_CATEGORY_KEY` for captures with no category. */
  categoryId?: string;
  reason?: ArchiveReason;
  /** Inclusive lower bound on `capturedAt` in epoch milliseconds. */
  fromCapturedAt?: number;
  /** Exclusive upper bound on `capturedAt` in epoch milliseconds. */
  toCapturedAt?: number;
  /** Every whitespace-separated term must match title, text, app, sender or category. */
  query?: string;
};

export type ArchiveInboxQuery = {
  cursor?: ArchiveCursor | null;
  filter?: ArchiveInboxFilter;
  limit?: number;
  list?: ArchiveInboxList;
  visibility?: "visible" | "hidden";
};

export type ArchiveInboxItem = {
  id: string;
  profileId: string;
  sourceKind: string;
  capturedAt: number;
  status: ArchiveReadStatus;
  applicationId?: string | undefined;
  conversationTitle?: string | undefined;
  sender?: string | undefined;
  subject?: string | undefined;
  body?: string | undefined;
  occurredAt?: string | undefined;
  appLabel: string;
  title: string;
  preview?: string | undefined;
  needsYou: boolean;
  reason: ArchiveReason | null;
  /** True when a rule cleared this message with a recorded dismissed or snoozed decision. */
  quiet: boolean;
  hidden: boolean;
  category: { id: string; name: string; slug: string } | null;
  scheduledAt: string | null;
  reviewReasons: readonly string[];
  eventId: string | null;
  threadKey: string | null;
  searchText: string;
  derived: InboxItem | null;
  /** Copies represented by this row in the current list and filter; 1 for a single message. */
  repeatCount?: number;
  /** Matching copies recorded Quiet. Quiet shows only when every matching copy is quiet. */
  repeatQuietCount?: number;
  /** Matching copies that need the person. Needs you shows with this count when any copy does. */
  repeatNeedsYouCount?: number;
  /** Distinct real authors across a repeated group, newest first, for group-chat rows. */
  repeatAuthors?: readonly string[];
  /** Opaque grouping key of the archive row, so refreshes can find the same group after a new copy. */
  repeatKey?: string;
};

export type ArchiveInboxPage = {
  items: ArchiveInboxItem[];
  nextCursor: ArchiveCursor | null;
  hasMore: boolean;
  storage: DeviceStorageStatus;
};

/** One visible archive message with its derived waiting state, counted without grouping or decryption. */
export type ArchiveInboxMessageMetadata = ArchiveInboxMetadataItem & {
  needsYou: boolean;
};

/** Exact count of visible archive messages in one local category. */
export type ArchiveCategoryTotal = {
  id: string;
  name: string;
  slug: string;
  count: number;
  /** Archived categories keep their messages but are no longer offered as filter choices. */
  archived?: boolean;
};

/** Count of visible archive messages from one application or source kind. */
export type ArchiveAppTotal = {
  applicationId: string | null;
  sourceKind: string;
  count: number;
};

/** Whole-archive totals for the inbox's category and app choices. */
export type ArchiveInboxTotals = {
  categories: ArchiveCategoryTotal[];
  unfiledCount: number;
  apps: ArchiveAppTotal[];
};

/** App, source kind and date limits for whole-archive totals. */
export type ArchiveTotalsFilter = Pick<
  ArchiveInboxFilter,
  "applicationId" | "sourceKind" | "fromCapturedAt" | "toCapturedAt"
>;

type LocalSourceRow = {
  tenant_id: string;
  id: string;
  profile_id: string | null;
  archive_id: string | null;
  source: string;
  application_id: string | null;
  sender: string | null;
  subject: string | null;
  occurred_at: string;
  processed_at: string | null;
  raw_expires_at: string | null;
};

type LocalEventRow = {
  tenant_id: string;
  id: string;
  kind: string;
  title: string;
  summary: string | null;
  starts_at: string | null;
  due_at: string | null;
  confidence: number | null;
  created_at: string;
  source_item_id: string;
  temporal_status: string;
  date_ambiguity: string | null;
  requires_review: number;
};

type LocalFactRow = {
  tenant_id: string;
  id: string;
  kind: string;
  certainty: string;
  value: string | null;
  uncertainty_reason: string | null;
  created_at: string;
  source_item_id: string;
};

type LocalClassificationRow = {
  tenant_id: string;
  source_item_id: string;
  category_id: string | null;
  method: string;
  confidence: number | null;
  rationale: string | null;
  origin: string;
  filter_rule_id: string | null;
};

type LocalCategoryRow = {
  tenant_id: string;
  id: string;
  name: string;
  slug: string;
};

type LocalHiddenRow = { tenant_id: string; event_id: string };

type DerivedMeta = {
  source?: LocalSourceRow | undefined;
  event?: LocalEventRow | undefined;
  facts: LocalFactRow[];
  classification?: LocalClassificationRow | undefined;
  category?: LocalCategoryRow | undefined;
  hidden: boolean;
};

function compositeKey(profileId: string, id: string): string {
  return `${profileId}\u0000${id}`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

function factValue(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function cursorAfter(item: { capturedAt: number; profileId: string; id: string }): ArchiveCursor {
  return {
    beforeCapturedAt: item.capturedAt,
    beforeProfileId: item.profileId,
    beforeId: item.id,
  };
}

async function readStorageStatus(): Promise<DeviceStorageStatus> {
  try {
    return await RelayDeviceIngress.getStorageStatus();
  } catch (error: unknown) {
    logMobileError("database.storage_status_unavailable", error, {
      code: "STORAGE_STATUS_UNAVAILABLE",
      integration: "relay-device-ingress",
      operation: "getStorageStatus",
    });
    return { freeBytes: 0, lowSpace: false, relayBytes: 0, writeReserveBytes: 0 };
  }
}

async function readMetadata(
  database: LocalStore,
  archiveItems: readonly { id: string; profileId: string }[],
): Promise<Map<string, DerivedMeta>> {
  const result = new Map<string, DerivedMeta>();
  if (archiveItems.length === 0) return result;

  const ids = [...new Set(archiveItems.map((item) => item.id))];
  const [sourceRows, hiddenArchiveRows] = await Promise.all([
    database.getAllAsync<LocalSourceRow>(
      `SELECT tenant_id, id, profile_id, archive_id, source, application_id, sender, subject,
              occurred_at, processed_at, raw_expires_at
         FROM source_items
        WHERE archive_id IN (${placeholders(ids.length)})
           OR id IN (${placeholders(ids.length)})`,
      [...ids, ...ids],
    ),
    database.getAllAsync<{ tenant_id: string; archive_id: string }>(
      "SELECT tenant_id, archive_id FROM hidden_archive_items",
      [],
    ),
  ]);
  const hiddenArchiveKeys = new Set(
    hiddenArchiveRows.map((row) => compositeKey(row.tenant_id, row.archive_id)),
  );
  if (sourceRows.length === 0) {
    for (const item of archiveItems) {
      const key = compositeKey(item.profileId, item.id);
      result.set(key, { facts: [], hidden: hiddenArchiveKeys.has(key) });
    }
    return result;
  }

  const sourceByKey = new Map<string, LocalSourceRow>();
  for (const row of sourceRows) {
    const profileId = row.profile_id ?? row.tenant_id;
    const archiveId = row.archive_id ?? row.id;
    sourceByKey.set(compositeKey(profileId, archiveId), row);
    if (archiveId !== row.id) sourceByKey.set(compositeKey(profileId, row.id), row);
  }

  const sourceIds = [...new Set(sourceRows.map((row) => row.id))];
  const idPlaceholders = placeholders(sourceIds.length);
  const [events, facts, classifications, categories, hiddenEventRows] = await Promise.all([
    database.getAllAsync<LocalEventRow>(
      `SELECT tenant_id, id, kind, title, summary, starts_at, due_at, confidence, created_at,
              source_item_id, temporal_status, date_ambiguity, requires_review
         FROM relay_events
        WHERE source_item_id IN (${idPlaceholders})
        ORDER BY created_at DESC, id DESC`,
      sourceIds,
    ),
    database.getAllAsync<LocalFactRow>(
      `SELECT tenant_id, id, kind, certainty, value, uncertainty_reason, created_at,
              source_item_id
         FROM source_facts
        WHERE source_item_id IN (${idPlaceholders})`,
      sourceIds,
    ),
    database.getAllAsync<LocalClassificationRow>(
      `SELECT tenant_id, source_item_id, category_id, method, confidence, rationale, origin,
              filter_rule_id
         FROM classifications
        WHERE source_item_id IN (${idPlaceholders}) AND superseded_at IS NULL`,
      sourceIds,
    ),
    database.getAllAsync<LocalCategoryRow>("SELECT tenant_id, id, name, slug FROM categories", []),
    database.getAllAsync<LocalHiddenRow>("SELECT tenant_id, event_id FROM hidden_inbox_events", []),
  ]);

  const eventsBySource = new Map<string, LocalEventRow[]>();
  for (const event of events) {
    const key = compositeKey(event.tenant_id, event.source_item_id);
    const existing = eventsBySource.get(key);
    if (existing === undefined) eventsBySource.set(key, [event]);
    else existing.push(event);
  }
  const factsBySource = new Map<string, LocalFactRow[]>();
  for (const fact of facts) {
    const key = compositeKey(fact.tenant_id, fact.source_item_id);
    const existing = factsBySource.get(key);
    if (existing === undefined) factsBySource.set(key, [fact]);
    else existing.push(fact);
  }
  const classificationBySource = new Map<string, LocalClassificationRow>();
  for (const classification of classifications) {
    classificationBySource.set(
      compositeKey(classification.tenant_id, classification.source_item_id),
      classification,
    );
  }
  const categoryByKey = new Map<string, LocalCategoryRow>();
  for (const category of categories) {
    categoryByKey.set(compositeKey(category.tenant_id, category.id), category);
  }
  const hiddenEventKeys = new Set(
    hiddenEventRows.map((row) => compositeKey(row.tenant_id, row.event_id)),
  );

  for (const item of archiveItems) {
    const key = compositeKey(item.profileId, item.id);
    const source = sourceByKey.get(key);
    const archiveHidden = hiddenArchiveKeys.has(key);
    if (source === undefined) {
      result.set(key, { facts: [], hidden: archiveHidden });
      continue;
    }
    const sourceKey = compositeKey(source.tenant_id, source.id);
    const event = eventsBySource.get(sourceKey)?.[0];
    const classification = classificationBySource.get(sourceKey);
    result.set(key, {
      source,
      ...(event === undefined ? {} : { event }),
      facts: factsBySource.get(sourceKey) ?? [],
      ...(classification === undefined ? {} : { classification }),
      ...(classification?.category_id === null || classification?.category_id === undefined
        ? {}
        : {
            category: categoryByKey.get(compositeKey(source.tenant_id, classification.category_id)),
          }),
      hidden:
        archiveHidden ||
        (event !== undefined && hiddenEventKeys.has(compositeKey(source.tenant_id, event.id))),
    });
  }
  return result;
}

function buildInboxContext(
  item: ArchiveReadItem,
  meta: DerivedMeta,
  now: string,
): {
  context: InboxContext;
  source: InboxSource;
  category: { id: string; name: string; slug: string } | null;
} {
  const sourceRow = meta.source;
  const source: InboxSource = {
    applicationId: item.applicationId ?? sourceRow?.application_id ?? undefined,
    kind: item.sourceKind || sourceRow?.source || "unknown",
    occurredAt:
      item.occurredAt ?? sourceRow?.occurred_at ?? new Date(item.capturedAt).toISOString(),
    sender: item.sender ?? sourceRow?.sender ?? undefined,
    subject: item.subject ?? sourceRow?.subject ?? undefined,
    threadId: undefined,
  };
  const classification = meta.classification;
  const category: InboxCategory | undefined =
    classification === undefined
      ? undefined
      : {
          confidence: classification.confidence ?? undefined,
          filterRuleId: classification.filter_rule_id ?? undefined,
          method: classification.method,
          name: meta.category?.name,
          origin: classification.origin === "device" ? "device" : "server",
          rationale: classification.rationale ?? undefined,
        };
  return {
    category:
      meta.category === undefined
        ? null
        : { id: meta.category.id, name: meta.category.name, slug: meta.category.slug },
    context: {
      category,
      content: { body: item.body, subject: item.subject },
      // On-device captures never write source_items.processed_at; a complete archive row carries
      // both the saved envelope and its content, so status is the truthful processing signal.
      processing:
        item.status === "complete" ||
        (sourceRow?.processed_at !== null && sourceRow?.processed_at !== undefined)
          ? "processed"
          : "pending",
      retention: inboxRetention(sourceRow?.raw_expires_at ?? null, now),
      source,
    },
    source,
  };
}

function itemFromArchive(
  item: ArchiveReadItem,
  meta: DerivedMeta | undefined,
  now: string,
): ArchiveInboxItem {
  const current = meta ?? { facts: [], hidden: false };
  const { context, source, category } = buildInboxContext(item, current, now);
  const event = current.event;
  let derived: InboxItem | null = null;
  if (event !== undefined) {
    const eventInput: InboxEventInput = {
      confidence: event.confidence,
      createdAt: event.created_at,
      dateAmbiguity: event.date_ambiguity,
      dueAt: event.due_at,
      id: event.id,
      kind: event.kind as InboxEventInput["kind"],
      requiresReview: event.requires_review === 1,
      sourceItemId: event.source_item_id,
      startsAt: event.starts_at,
      summary: event.summary,
      temporalStatus: event.temporal_status,
      title: event.title,
    };
    const facts: InboxFactInput[] = current.facts.map((fact) => ({
      certainty: fact.certainty,
      createdAt: fact.created_at,
      id: fact.id,
      kind: fact.kind as InboxFactInput["kind"],
      sourceItemId: fact.source_item_id,
      uncertaintyReason: fact.uncertainty_reason,
      value: factValue(fact.value),
    }));
    derived = inboxItemForEvent(eventInput, context, facts);
  }
  const reason: ArchiveReason | null =
    derived === null
      ? null
      : derived.group === "needs-review"
        ? "unsure"
        : derived.group === "actionable"
          ? "has-date"
          : null;
  const needsYou = reason !== null;
  const appLabel = derived?.appLabel ?? appLabelFor(source);
  const title = derived?.title ?? item.subject ?? item.sender ?? appLabel;
  const preview = derived?.summary ?? item.body ?? item.subject;
  const searchText =
    derived?.searchText ??
    [
      title,
      preview,
      appLabel,
      source.applicationId,
      item.conversationTitle,
      source.sender,
      source.subject,
      source.kind,
    ]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(" ")
      .toLowerCase();

  return {
    id: item.id,
    profileId: item.profileId,
    sourceKind: item.sourceKind,
    capturedAt: item.capturedAt,
    status: item.status,
    ...(item.applicationId === undefined && source.applicationId === undefined
      ? {}
      : { applicationId: item.applicationId ?? source.applicationId }),
    ...(item.conversationTitle === undefined ? {} : { conversationTitle: item.conversationTitle }),
    ...(item.sender === undefined && source.sender === undefined
      ? {}
      : { sender: item.sender ?? source.sender }),
    ...(item.subject === undefined ? {} : { subject: item.subject }),
    ...(item.body === undefined ? {} : { body: item.body }),
    ...(item.occurredAt === undefined && source.occurredAt === undefined
      ? {}
      : { occurredAt: item.occurredAt ?? source.occurredAt }),
    appLabel,
    title,
    ...(preview === undefined ? {} : { preview }),
    needsYou,
    reason,
    quiet: item.quiet,
    hidden: current.hidden,
    category,
    scheduledAt: derived?.scheduledAt ?? null,
    reviewReasons: derived?.reviewReasons ?? [],
    eventId: derived?.id ?? null,
    threadKey: derived?.threadKey ?? inboxThreadKey(source) ?? null,
    searchText,
    derived,
    repeatCount: 1,
    repeatQuietCount: item.quiet ? 1 : 0,
    repeatNeedsYouCount: needsYou ? 1 : 0,
    ...(item.repeatKey === undefined ? {} : { repeatKey: item.repeatKey }),
  };
}

async function enrichArchiveItems(
  database: LocalStore,
  items: readonly ArchiveReadItem[],
  now: string,
): Promise<ArchiveInboxItem[]> {
  const metadata = await readMetadata(database, items);
  return items.map((item) =>
    itemFromArchive(item, metadata.get(compositeKey(item.profileId, item.id)), now),
  );
}

function applicationFilterMatches(
  filter: Pick<ArchiveInboxFilter, "applicationId" | "applicationIds">,
  applicationId: string | undefined,
): boolean {
  if (filter.applicationId !== undefined && applicationId !== filter.applicationId) return false;
  if (
    filter.applicationIds !== undefined &&
    (applicationId === undefined || !filter.applicationIds.includes(applicationId))
  ) {
    return false;
  }
  return true;
}

/** True when a predicate needs derived metadata or decrypted text, so the scan must continue. */
function hasJsSideFilter(filter: ArchiveInboxFilter | undefined): boolean {
  if (filter === undefined) return false;
  return (
    filter.applicationId !== undefined ||
    filter.applicationIds !== undefined ||
    filter.sourceKind !== undefined ||
    filter.categoryId !== undefined ||
    filter.reason !== undefined ||
    filter.query !== undefined
  );
}

function matchesQuery(
  item: ArchiveInboxItem,
  query: ArchiveInboxQuery,
  list: ArchiveInboxList,
): boolean {
  const wantHidden = (query.visibility ?? "visible") === "hidden";
  if (item.hidden !== wantHidden) return false;
  if (list === "needs-you" && !item.needsYou) return false;
  if (list === "quiet" && !item.quiet) return false;
  const filter = query.filter;
  if (filter === undefined) return true;
  if (!applicationFilterMatches(filter, item.applicationId)) return false;
  if (filter.sourceKind !== undefined && item.sourceKind !== filter.sourceKind) return false;
  if (filter.categoryId !== undefined) {
    if (filter.categoryId === UNFILED_CATEGORY_KEY) {
      if (item.category !== null) return false;
    } else if (item.category?.id !== filter.categoryId) {
      return false;
    }
  }
  if (filter.reason !== undefined && item.reason !== filter.reason) return false;
  if (filter.fromCapturedAt !== undefined && item.capturedAt < filter.fromCapturedAt) return false;
  if (filter.toCapturedAt !== undefined && item.capturedAt >= filter.toCapturedAt) return false;
  if (filter.query !== undefined && !queryMatchesSearchText(item.searchText, filter.query)) {
    return false;
  }
  return true;
}

function queryMatchesSearchText(searchText: string, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
  return terms.every((term) => searchText.includes(term));
}

const placeholderSyncs = new WeakMap<LocalStore, Promise<void>>();

/**
 * Gives derived local rows without original text an archive placeholder, once per row.
 *
 * Placeholders are only needed for legacy derived rows whose original capture was gone before the
 * permanent archive existed. A durable list of already-offered rows in the local store means later
 * launches ask the native store for nothing instead of resending every identifier again; the
 * native insert stays idempotent if a partial run is repeated.
 */
async function ensureDerivedOnlyArchivePlaceholders(database: LocalStore): Promise<void> {
  let running = placeholderSyncs.get(database);
  if (running === undefined) {
    running = (async () => {
      const rows = await database.getAllAsync<{
        tenant_id: string;
        profile_id: string | null;
        id: string;
        archive_id: string | null;
        source: string;
        captured_at: string;
      }>(
        `SELECT si.tenant_id, si.profile_id, si.id, si.archive_id, si.source, si.captured_at
           FROM source_items si
           LEFT JOIN archive_placeholder_sync sync
             ON sync.tenant_id = COALESCE(si.profile_id, si.tenant_id)
            AND sync.archive_id = COALESCE(si.archive_id, si.id)
          WHERE sync.archive_id IS NULL`,
        [],
      );
      if (rows.length === 0) return;
      const entries: DerivedArchivePlaceholder[] = [];
      for (const row of rows) {
        const capturedAt = Date.parse(row.captured_at);
        if (!Number.isFinite(capturedAt) || capturedAt <= 0) continue;
        entries.push({
          profileId: row.profile_id ?? row.tenant_id,
          id: row.archive_id ?? row.id,
          sourceKind: row.source,
          capturedAt,
        });
      }
      for (let index = 0; index < entries.length; index += PLACEHOLDER_BATCH_SIZE) {
        await RelayDeviceIngress.recordDerivedOnlyArchiveEntries(
          entries.slice(index, index + PLACEHOLDER_BATCH_SIZE),
        );
      }
      if (entries.length === 0) return;
      const recordedAt = new Date().toISOString();
      await withExclusiveTransaction(database, async (transaction) => {
        for (let index = 0; index < entries.length; index += PLACEHOLDER_BATCH_SIZE) {
          const batch = entries.slice(index, index + PLACEHOLDER_BATCH_SIZE);
          const values = batch.map(() => "(?, ?, ?)").join(",");
          const params: SqlParameter[] = [];
          for (const entry of batch) params.push(entry.profileId, entry.id, recordedAt);
          await transaction.runAsync(
            `INSERT OR IGNORE INTO archive_placeholder_sync (tenant_id, archive_id, recorded_at)
             VALUES ${values}`,
            params,
          );
        }
      });
    })().catch((error: unknown) => {
      placeholderSyncs.delete(database);
      logMobileError("database.archive_placeholder_sync_failed", error, {
        code: "ARCHIVE_PLACEHOLDER_SYNC_FAILED",
        integration: "relay-device-ingress",
        operation: "recordDerivedOnlyArchiveEntries",
      });
    });
    placeholderSyncs.set(database, running);
  }
  await running;
}

function emptyPage(storage: DeviceStorageStatus): ArchiveInboxPage {
  return { items: [], nextCursor: null, hasMore: false, storage };
}

type LocalDayBounds = { start: number; end: number; key: string };

/** Local calendar day bounds in the phone's time zone, so grouping splits at local midnight. */
function localDayBounds(capturedAt: number): LocalDayBounds {
  const value = new Date(capturedAt);
  const year = value.getFullYear();
  const month = value.getMonth();
  const date = value.getDate();
  const start = new Date(year, month, date).getTime();
  const end = new Date(year, month, date + 1).getTime();
  return { start, end, key: `${String(year)}-${String(month + 1)}-${String(date)}` };
}

function metadataFromReadItem(item: ArchiveReadItem): ArchiveInboxMetadataItem {
  return {
    id: item.id,
    profileId: item.profileId,
    sourceKind: item.sourceKind,
    capturedAt: item.capturedAt,
    status: item.status,
    quiet: item.quiet,
    ...(item.repeatKey === undefined ? {} : { repeatKey: item.repeatKey }),
  };
}

function isCompleteGroupRow(row: { status: string; repeatKey?: string | undefined }): boolean {
  return row.status === "complete" && row.repeatKey !== undefined && row.repeatKey.length > 0;
}

function compareMetadataDesc(
  left: { capturedAt: number; profileId: string; id: string },
  right: { capturedAt: number; profileId: string; id: string },
): number {
  if (left.capturedAt !== right.capturedAt) return right.capturedAt - left.capturedAt;
  if (left.profileId !== right.profileId) return left.profileId < right.profileId ? 1 : -1;
  if (left.id !== right.id) return left.id < right.id ? 1 : -1;
  return 0;
}

/** The same reason rules `inboxItemForEvent` applies, without decrypting the copies. */
function derivedReason(meta: DerivedMeta): ArchiveReason | null {
  const event = meta.event;
  if (event === undefined) return null;
  const hasUncertainty =
    event.date_ambiguity !== null || meta.facts.some((fact) => fact.certainty !== "certain");
  if (hasUncertainty) return "unsure";
  if (event.starts_at !== null || event.due_at !== null) return "has-date";
  return null;
}

function passesLocalPrefilterMeta(
  meta: DerivedMeta,
  filter: ArchiveInboxFilter | undefined,
): boolean {
  if (filter === undefined) return true;
  if (filter.applicationId !== undefined || filter.applicationIds !== undefined) {
    const recorded = meta.source?.application_id ?? null;
    if (recorded !== null && recorded.length > 0 && !applicationFilterMatches(filter, recorded)) {
      return false;
    }
  }
  if (filter.categoryId !== undefined) {
    const categoryId = meta.category?.id ?? null;
    if (filter.categoryId === UNFILED_CATEGORY_KEY) {
      if (categoryId !== null) return false;
    } else if (categoryId !== filter.categoryId) {
      return false;
    }
  }
  return true;
}

/** One copy passes the current list, visibility and per-copy filter rules using local metadata. */
function copyMatchesFilter(
  copy: ArchiveInboxMetadataItem,
  meta: DerivedMeta,
  filter: ArchiveInboxFilter | undefined,
  list: ArchiveInboxList,
  wantHidden: boolean,
): boolean {
  if (meta.hidden !== wantHidden) return false;
  const reason = derivedReason(meta);
  const needsYou = reason !== null;
  if (list === "needs-you" && !needsYou) return false;
  if (list === "quiet" && !copy.quiet) return false;
  if (filter === undefined) return true;
  if (filter.sourceKind !== undefined && copy.sourceKind !== filter.sourceKind) return false;
  if (filter.applicationId !== undefined || filter.applicationIds !== undefined) {
    const recorded = meta.source?.application_id ?? null;
    if (recorded !== null && recorded.length > 0 && !applicationFilterMatches(filter, recorded)) {
      return false;
    }
  }
  if (filter.categoryId !== undefined) {
    const categoryId = meta.category?.id ?? null;
    if (filter.categoryId === UNFILED_CATEGORY_KEY) {
      if (categoryId !== null) return false;
    } else if (categoryId !== filter.categoryId) {
      return false;
    }
  }
  if (filter.reason !== undefined && reason !== filter.reason) return false;
  if (filter.fromCapturedAt !== undefined && copy.capturedAt < filter.fromCapturedAt) return false;
  if (filter.toCapturedAt !== undefined && copy.capturedAt >= filter.toCapturedAt) return false;
  return true;
}

type GroupEval = {
  descKey: string;
  copies: ArchiveInboxMetadataItem[];
  matching: ArchiveInboxMetadataItem[];
  head: ArchiveInboxMetadataItem;
  quietCount: number;
  needsYouCount: number;
  reason: ArchiveReason | null;
  itemResolved: boolean;
  itemMatches: boolean;
  groupedItem?: ArchiveInboxItem;
};

type GroupReader = {
  prefetch: (rows: readonly ArchiveInboxMetadataItem[]) => Promise<void>;
  descKeyFor: (row: ArchiveInboxMetadataItem) => string | null;
  isFailed: (descKey: string) => boolean;
  localMeta: (row: ArchiveInboxMetadataItem) => DerivedMeta;
  evaluateGroup: (row: ArchiveInboxMetadataItem) => GroupEval | null;
  rememberRaw: (rows: readonly ArchiveReadItem[]) => void;
  resolveGroup: (groupEval: GroupEval, item: ArchiveInboxItem) => Promise<ArchiveInboxItem | null>;
  passesHeadAppCheck: (item: ArchiveInboxItem) => boolean;
  copiesMatchQuery: (items: readonly ArchiveInboxItem[]) => boolean;
};

function createGroupReader(
  database: LocalStore,
  query: ArchiveInboxQuery,
  list: ArchiveInboxList,
  now: string,
): GroupReader {
  const filter = query.filter;
  const wantHidden = (query.visibility ?? "visible") === "hidden";
  const copiesByDesc = new Map<string, ArchiveInboxMetadataItem[]>();
  const failed = new Set<string>();
  const evalCache = new Map<string, GroupEval | null>();
  const localMetaCache = new Map<string, DerivedMeta>();
  const rawCache = new Map<string, ArchiveReadItem>();

  const descKeyFor = (row: ArchiveInboxMetadataItem): string | null => {
    if (!isCompleteGroupRow(row)) return null;
    const day = localDayBounds(row.capturedAt);
    return `${row.repeatKey ?? ""}\u0000${String(day.start)}`;
  };

  const rememberRaw = (rows: readonly ArchiveReadItem[]) => {
    for (const row of rows) rawCache.set(compositeKey(row.profileId, row.id), row);
  };

  const ensureRawFor = async (copies: readonly ArchiveInboxMetadataItem[]): Promise<void> => {
    const missing = copies.filter((copy) => !rawCache.has(compositeKey(copy.profileId, copy.id)));
    for (let index = 0; index < missing.length; index += ARCHIVE_SCAN_BATCH) {
      const batch = missing.slice(index, index + ARCHIVE_SCAN_BATCH);
      const rows = await RelayDeviceIngress.getArchiveItems(
        batch.map((copy) => ({ id: copy.id, profileId: copy.profileId })),
      );
      rememberRaw(rows);
    }
  };

  const loadLocalMeta = async (rows: readonly ArchiveInboxMetadataItem[]): Promise<void> => {
    const missing = new Map<string, ArchiveInboxMetadataItem>();
    for (const row of rows) {
      const key = compositeKey(row.profileId, row.id);
      if (!localMetaCache.has(key) && !missing.has(key)) missing.set(key, row);
    }
    if (missing.size === 0) return;
    const metadata = await readMetadata(database, [...missing.values()]);
    for (const [key, row] of missing) {
      localMetaCache.set(
        key,
        metadata.get(compositeKey(row.profileId, row.id)) ?? { facts: [], hidden: false },
      );
    }
  };

  const localMeta = (row: ArchiveInboxMetadataItem): DerivedMeta =>
    localMetaCache.get(compositeKey(row.profileId, row.id)) ?? { facts: [], hidden: false };

  const prefetch = async (rows: readonly ArchiveInboxMetadataItem[]): Promise<void> => {
    const needed = new Map<string, { repeatKey: string; dayStart: number; dayEnd: number }>();
    for (const row of rows) {
      if (!isCompleteGroupRow(row)) continue;
      const descKey = descKeyFor(row);
      if (descKey === null || copiesByDesc.has(descKey) || failed.has(descKey)) continue;
      const day = localDayBounds(row.capturedAt);
      needed.set(descKey, {
        repeatKey: row.repeatKey ?? "",
        dayStart: day.start,
        dayEnd: day.end,
      });
    }
    const metaRows: ArchiveInboxMetadataItem[] = [...rows];
    if (needed.size > 0) {
      const keys = [...new Set([...needed.values()].map((spec) => spec.repeatKey))];
      const from = Math.min(...[...needed.values()].map((spec) => spec.dayStart));
      const to = Math.max(...[...needed.values()].map((spec) => spec.dayEnd));
      try {
        const result = await RelayDeviceIngress.getArchiveInboxGroupMetadata(keys, from, to);
        const byDesc = new Map<string, ArchiveInboxMetadataItem[]>();
        for (const item of result.items) {
          if (item.repeatKey === undefined || item.repeatKey.length === 0) continue;
          const day = localDayBounds(item.capturedAt);
          const descKey = `${item.repeatKey}\u0000${String(day.start)}`;
          const existing = byDesc.get(descKey);
          if (existing === undefined) byDesc.set(descKey, [item]);
          else existing.push(item);
        }
        for (const descKey of needed.keys()) {
          const copies = byDesc.get(descKey);
          if (copies === undefined || copies.length === 0) {
            failed.add(descKey);
            continue;
          }
          copiesByDesc.set(descKey, copies);
          metaRows.push(...copies);
        }
      } catch (error: unknown) {
        for (const descKey of needed.keys()) failed.add(descKey);
        logMobileError("database.archive_group_metadata_failed", error, {
          code: "ARCHIVE_GROUP_METADATA_FAILED",
          integration: "relay-device-ingress",
          operation: "getArchiveInboxGroupMetadata",
        });
      }
    }
    await loadLocalMeta(metaRows);
  };

  const evaluateGroup = (row: ArchiveInboxMetadataItem): GroupEval | null => {
    const descKey = descKeyFor(row);
    if (descKey === null || failed.has(descKey)) return null;
    if (evalCache.has(descKey)) return evalCache.get(descKey) ?? null;
    const copies = (copiesByDesc.get(descKey) ?? [row])
      .filter((copy) => copy.status === "complete")
      .sort(compareMetadataDesc);
    if (copies.length === 0) {
      evalCache.set(descKey, null);
      return null;
    }
    const matching: ArchiveInboxMetadataItem[] = [];
    let quietCount = 0;
    let needsYouCount = 0;
    let reason: ArchiveReason | null = null;
    for (const copy of copies) {
      const meta = localMeta(copy);
      if (!copyMatchesFilter(copy, meta, filter, list, wantHidden)) continue;
      matching.push(copy);
      if (copy.quiet) quietCount += 1;
      const copyReason = derivedReason(meta);
      if (copyReason !== null) {
        needsYouCount += 1;
        if (reason === null) reason = copyReason;
      }
    }
    if (matching.length === 0) {
      evalCache.set(descKey, null);
      return null;
    }
    const head = matching[0];
    if (head === undefined) {
      evalCache.set(descKey, null);
      return null;
    }
    const value: GroupEval = {
      descKey,
      copies,
      matching,
      head,
      quietCount,
      needsYouCount,
      reason,
      itemResolved: false,
      itemMatches: false,
    };
    evalCache.set(descKey, value);
    return value;
  };

  const passesHeadAppCheck = (item: ArchiveInboxItem): boolean =>
    filter === undefined || applicationFilterMatches(filter, item.applicationId);

  const copiesMatchQuery = (items: readonly ArchiveInboxItem[]): boolean => {
    const queryText = filter?.query;
    if (queryText === undefined) return true;
    return items.some((item) => queryMatchesSearchText(item.searchText, queryText));
  };

  const resolveGroup = async (
    evalValue: GroupEval,
    item: ArchiveInboxItem,
  ): Promise<ArchiveInboxItem | null> => {
    if (evalValue.itemResolved) {
      return evalValue.itemMatches ? (evalValue.groupedItem ?? null) : null;
    }
    evalValue.itemResolved = true;
    if (!passesHeadAppCheck(item)) {
      evalValue.itemMatches = false;
      return null;
    }
    if (filter?.query !== undefined && !copiesMatchQuery([item])) {
      if (evalValue.matching.length === 1) {
        evalValue.itemMatches = false;
        return null;
      }
      try {
        await ensureRawFor(evalValue.matching);
      } catch (error: unknown) {
        throw new AppError("Archive repeat search failed", {
          category: "database",
          cause: error,
          code: "ARCHIVE_REPEAT_SEARCH_FAILED",
          integration: "relay-device-ingress",
          operation: "getArchiveItems",
          retryable: false,
        });
      }
      const query = filter.query;
      const matched = evalValue.matching.some((copy) => {
        const raw = rawCache.get(compositeKey(copy.profileId, copy.id));
        if (raw === undefined) return false;
        const copyItem = itemFromArchive(raw, localMeta(copy), now);
        return queryMatchesSearchText(copyItem.searchText, query);
      });
      if (!matched) {
        evalValue.itemMatches = false;
        return null;
      }
    }
    const count = evalValue.matching.length;
    let authors: string[] | undefined;
    if (count > 1) {
      const names: string[] = [];
      const addAuthor = (name: string | undefined) => {
        const value = name?.trim();
        if (value === undefined || value.length === 0 || value.toLowerCase() === "you") return;
        if (!names.includes(value)) names.push(value);
      };
      addAuthor(item.sender);
      if (item.conversationTitle !== undefined || item.sender === undefined) {
        try {
          await ensureRawFor(evalValue.matching);
        } catch (error: unknown) {
          logMobileError("database.archive_repeat_authors_failed", error, {
            code: "ARCHIVE_REPEAT_AUTHORS_FAILED",
            integration: "relay-device-ingress",
            operation: "getArchiveItems",
          });
        }
        for (const copy of evalValue.matching) {
          addAuthor(rawCache.get(compositeKey(copy.profileId, copy.id))?.sender);
        }
      }
      authors = names;
    }
    const quiet = evalValue.quietCount === count;
    const needsYou = evalValue.needsYouCount > 0;
    const grouped: ArchiveInboxItem = {
      ...item,
      repeatCount: count,
      repeatQuietCount: evalValue.quietCount,
      repeatNeedsYouCount: evalValue.needsYouCount,
      ...(authors === undefined || authors.length === 0 ? {} : { repeatAuthors: authors }),
      quiet,
      needsYou,
      reason: evalValue.reason,
    };
    evalValue.groupedItem = grouped;
    evalValue.itemMatches = true;
    return grouped;
  };

  return {
    prefetch,
    descKeyFor,
    isFailed: (descKey: string) => failed.has(descKey),
    localMeta,
    evaluateGroup,
    rememberRaw,
    resolveGroup,
    passesHeadAppCheck,
    copiesMatchQuery,
  };
}

const DECRYPT_CHUNK = 50;

type PageOutcome = {
  checked: number;
  reachedLimit: boolean;
  limitHead?: ArchiveInboxMetadataItem;
  stopHasMore?: boolean;
  capReached: boolean;
  capRow?: ArchiveInboxMetadataItem;
  capHasMore?: boolean;
};

/**
 * Reads one page of the archive inbox, newest first, across every account on the phone.
 *
 * Identical complete rows sharing the stored repeat key within one local calendar day are presented
 * as one row with an exact count. Counts are computed per list and filter: All counts every copy,
 * Quiet counts only quiet copies and Needs you counts only copies that need the reader. Quiet shows
 * only when every represented copy is quiet; Needs you shows when any copy needs the reader.
 *
 * Grouping is presentation only. Every copy stays a separate archive row and is counted across raw
 * page boundaries from native metadata without decrypting every copy. The representative is the
 * newest matching copy; a cursor points after that copy so older copies of a returned group are
 * skipped on later pages instead of appearing again. Unkeyed, incomplete, unreadable, too-large and
 * derived-only rows stay single rows and are never dropped.
 */
export async function listArchiveInbox(query: ArchiveInboxQuery = {}): Promise<ArchiveInboxPage> {
  const storage = await readStorageStatus();
  if (demoModeEnabled()) return demoArchiveInboxPage(query, storage);
  if (!localStoreSupported()) return emptyPage(storage);

  try {
    const database = await openLocalStore();
    await ensureDerivedOnlyArchivePlaceholders(database);
    const now = new Date().toISOString();
    const list = query.list ?? "all";
    const limit = Math.min(
      Math.max(Math.trunc(query.limit ?? ARCHIVE_INBOX_PAGE_SIZE), 1),
      ARCHIVE_INBOX_MAX_PAGE_SIZE,
    );
    if ((query.visibility ?? "visible") === "hidden") {
      const hiddenPage = await listHiddenArchivePage(database, query, list, limit, now);
      return { ...hiddenPage, storage };
    }
    const items: ArchiveInboxItem[] = [];
    let scanCursor: ArchiveCursor | null = query.cursor ?? null;
    let nextCursor: ArchiveCursor | null = null;
    let hasMore = false;
    let checked = 0;
    let done = false;
    const filter = query.filter;
    const dateBounds = {
      ...(filter?.fromCapturedAt === undefined ? {} : { fromCapturedAt: filter.fromCapturedAt }),
      ...(filter?.toCapturedAt === undefined ? {} : { toCapturedAt: filter.toCapturedAt }),
    };
    const quietOnly = list === "quiet";
    const useMetadataPath = list === "needs-you" || hasJsSideFilter(filter);
    const reader = createGroupReader(database, query, list, now);

    const processPage = async (
      rows: readonly ArchiveInboxMetadataItem[],
      predecoded: ReadonlyMap<string, ArchiveReadItem> | undefined,
      remainingScan: number,
      pageHasMore: boolean,
    ): Promise<PageOutcome> => {
      const plans: Array<
        | { row: ArchiveInboxMetadataItem; kind: "skip" }
        | { row: ArchiveInboxMetadataItem; kind: "single" }
        | { row: ArchiveInboxMetadataItem; kind: "group"; groupEval: GroupEval }
      > = [];
      for (const row of rows) {
        const descKey = reader.descKeyFor(row);
        if (descKey !== null && !reader.isFailed(descKey)) {
          const groupEval = reader.evaluateGroup(row);
          if (groupEval === null) {
            plans.push({ row, kind: "skip" });
            continue;
          }
          const headKey = compositeKey(groupEval.head.profileId, groupEval.head.id);
          if (headKey !== compositeKey(row.profileId, row.id)) {
            plans.push({ row, kind: "skip" });
            continue;
          }
          plans.push({ row, kind: "group", groupEval });
          continue;
        }
        if (!passesLocalPrefilterMeta(reader.localMeta(row), filter)) {
          plans.push({ row, kind: "skip" });
          continue;
        }
        plans.push({ row, kind: "single" });
      }

      let processed = 0;
      for (
        let start = 0;
        start < plans.length && processed < remainingScan;
        start += DECRYPT_CHUNK
      ) {
        const end = Math.min(
          plans.length,
          start + DECRYPT_CHUNK,
          start + Math.max(0, remainingScan - processed),
        );
        const batch = plans.slice(start, end);
        const rawByKey = new Map<string, ArchiveReadItem>();
        const needDecrypt: ArchiveInboxMetadataItem[] = [];
        for (const plan of batch) {
          if (plan.kind === "skip") continue;
          const key = compositeKey(plan.row.profileId, plan.row.id);
          const pre = predecoded?.get(key);
          if (pre !== undefined) rawByKey.set(key, pre);
          else needDecrypt.push(plan.row);
        }
        if (needDecrypt.length > 0) {
          const decoded = await RelayDeviceIngress.getArchiveItems(
            needDecrypt.map((row) => ({ id: row.id, profileId: row.profileId })),
          );
          for (const raw of decoded) {
            rawByKey.set(compositeKey(raw.profileId, raw.id), raw);
          }
        }
        reader.rememberRaw([...rawByKey.values()]);
        const enriched =
          rawByKey.size === 0
            ? []
            : await enrichArchiveItems(database, [...rawByKey.values()], now);
        const enrichedByKey = new Map(
          enriched.map((item) => [compositeKey(item.profileId, item.id), item]),
        );

        for (let index = 0; index < batch.length; index += 1) {
          const plan = batch[index];
          if (plan === undefined) continue;
          processed += 1;
          const planIndex = start + index;
          if (plan.kind === "single") {
            const item = enrichedByKey.get(compositeKey(plan.row.profileId, plan.row.id));
            if (item !== undefined && matchesQuery(item, query, list)) {
              items.push(item);
              if (items.length >= limit) {
                return {
                  checked: processed,
                  reachedLimit: true,
                  limitHead: plan.row,
                  stopHasMore: planIndex < plans.length - 1 || pageHasMore,
                  capReached: false,
                };
              }
            }
          } else if (plan.kind === "group") {
            const item = enrichedByKey.get(compositeKey(plan.row.profileId, plan.row.id));
            if (item !== undefined) {
              const grouped = await reader.resolveGroup(plan.groupEval, item);
              if (grouped !== null) {
                items.push(grouped);
                if (items.length >= limit) {
                  return {
                    checked: processed,
                    reachedLimit: true,
                    limitHead: plan.row,
                    stopHasMore: planIndex < plans.length - 1 || pageHasMore,
                    capReached: false,
                  };
                }
              }
            }
          }
          if (processed >= remainingScan) {
            const moreInPage = planIndex < plans.length - 1;
            const hasMoreAfter = moreInPage || pageHasMore;
            return {
              checked: processed,
              reachedLimit: false,
              capReached: true,
              capRow: plan.row,
              capHasMore: hasMoreAfter,
            };
          }
        }
      }
      return { checked: processed, reachedLimit: false, capReached: false };
    };

    while (!done) {
      const remaining = ARCHIVE_INBOX_SCAN_LIMIT - checked;
      if (remaining <= 0) {
        nextCursor = scanCursor;
        hasMore = scanCursor !== null;
        break;
      }
      if (useMetadataPath) {
        const pageLimit = Math.min(ARCHIVE_SCAN_BATCH, remaining);
        const page = await RelayDeviceIngress.getArchiveInboxMetadataPage(scanCursor, pageLimit, {
          ...dateBounds,
          quietOnly,
          ...(filter?.sourceKind === undefined ? {} : { sourceKind: filter.sourceKind }),
        });
        if (page.items.length === 0) {
          nextCursor = null;
          hasMore = false;
          break;
        }
        await reader.prefetch(page.items);
        const outcome = await processPage(page.items, undefined, remaining, page.hasMore);
        checked += outcome.checked;
        if (outcome.reachedLimit && outcome.limitHead !== undefined) {
          nextCursor = cursorAfter(outcome.limitHead);
          hasMore = outcome.stopHasMore === true;
          done = true;
          break;
        }
        if (outcome.capReached && outcome.capRow !== undefined) {
          if (outcome.capHasMore === true) {
            nextCursor = cursorAfter(outcome.capRow);
            hasMore = true;
          } else {
            nextCursor = null;
            hasMore = false;
          }
          done = true;
          break;
        }
        const last = page.items.at(-1);
        if (last === undefined || !page.hasMore) {
          nextCursor = null;
          hasMore = false;
          break;
        }
        scanCursor = cursorAfter(last);
        if (checked >= ARCHIVE_INBOX_SCAN_LIMIT) {
          nextCursor = scanCursor;
          hasMore = true;
          break;
        }
        continue;
      }
      const pageLimit = Math.min(limit, remaining);
      const page = await RelayDeviceIngress.getArchivePage(
        scanCursor,
        pageLimit,
        dateBounds,
        quietOnly,
      );
      if (page.items.length === 0) {
        nextCursor = null;
        hasMore = false;
        break;
      }
      const metaRows = page.items.map(metadataFromReadItem);
      const predecoded = new Map(
        page.items.map((item) => [compositeKey(item.profileId, item.id), item]),
      );
      await reader.prefetch(metaRows);
      const outcome = await processPage(metaRows, predecoded, remaining, page.hasMore);
      checked += outcome.checked;
      if (outcome.reachedLimit && outcome.limitHead !== undefined) {
        nextCursor = cursorAfter(outcome.limitHead);
        hasMore = outcome.stopHasMore === true;
        done = true;
        break;
      }
      if (outcome.capReached && outcome.capRow !== undefined) {
        if (outcome.capHasMore === true) {
          nextCursor = cursorAfter(outcome.capRow);
          hasMore = true;
        } else {
          nextCursor = null;
          hasMore = false;
        }
        done = true;
        break;
      }
      const last = metaRows.at(-1);
      if (last === undefined || !page.hasMore) {
        nextCursor = null;
        hasMore = false;
        break;
      }
      scanCursor = cursorAfter(last);
      if (checked >= ARCHIVE_INBOX_SCAN_LIMIT) {
        nextCursor = scanCursor;
        hasMore = true;
        break;
      }
    }

    scheduleRepeatKeyBackfill();
    return { items, nextCursor, hasMore, storage };
  } catch (error: unknown) {
    const normalized =
      error instanceof AppError
        ? error
        : new AppError("Archive inbox read failed", {
            category: "database",
            cause: error,
            code: "ARCHIVE_INBOX_READ_FAILED",
            integration: "relay-device-ingress",
            operation: "listArchiveInbox",
            retryable: false,
          });
    logMobileError("database.archive_inbox_read_failed", normalized, {
      code: normalized.code,
      integration: "relay-device-ingress",
      metadata: archiveFailureCause(normalized),
      operation: "listArchiveInbox",
    });
    throw normalized;
  }
}

/**
 * Every visible archive message in a capture window, one row per message and without decrypting.
 *
 * Reads native archive metadata in pages, then joins the local derived records only to know which
 * rows are hidden and which still need the reader. Repeats stay separate messages here, unlike the
 * grouped inbox list, so callers counting a day or a source count every copy. A page walk stops at
 * a stalled cursor. A failed page throws so callers can retry instead of showing a partial count.
 */
export async function listArchiveInboxMessageMetadata(
  options: {
    fromCapturedAt?: number;
    toCapturedAt?: number;
    sourceKind?: string;
    isCancelled?: () => boolean;
  } = {},
): Promise<ArchiveInboxMessageMetadata[]> {
  if (demoModeEnabled()) return demoArchiveInboxMessageMetadata(options);
  if (!localStoreSupported()) return [];
  try {
    const database = await openLocalStore();
    await ensureDerivedOnlyArchivePlaceholders(database);
    const rows: ArchiveInboxMessageMetadata[] = [];
    let cursor: ArchiveCursor | null = null;
    for (let pageCount = 0; pageCount < 10_000; pageCount += 1) {
      if (options.isCancelled?.() === true) break;
      const page = await RelayDeviceIngress.getArchiveInboxMetadataPage(
        cursor,
        ARCHIVE_SCAN_BATCH,
        {
          ...(options.fromCapturedAt === undefined
            ? {}
            : { fromCapturedAt: options.fromCapturedAt }),
          ...(options.toCapturedAt === undefined ? {} : { toCapturedAt: options.toCapturedAt }),
          ...(options.sourceKind === undefined ? {} : { sourceKind: options.sourceKind }),
        },
      );
      if (options.isCancelled?.() === true) break;
      if (page.items.length === 0) break;
      const metadata = await readMetadata(database, page.items);
      for (const item of page.items) {
        const meta = metadata.get(compositeKey(item.profileId, item.id));
        if (meta?.hidden === true) continue;
        rows.push({
          ...item,
          needsYou: meta !== undefined && derivedReason(meta) !== null,
        });
      }
      if (!page.hasMore || page.nextCursor === null) break;
      const next = page.nextCursor;
      if (
        cursor !== null &&
        cursor.beforeCapturedAt === next.beforeCapturedAt &&
        cursor.beforeProfileId === next.beforeProfileId &&
        cursor.beforeId === next.beforeId
      ) {
        break;
      }
      cursor = next;
    }
    return rows;
  } catch (error: unknown) {
    throw archiveReadError(
      error,
      "Archive message metadata read failed",
      "ARCHIVE_MESSAGE_METADATA_READ_FAILED",
      "listArchiveInboxMessageMetadata",
      "database.archive_message_metadata_read_failed",
    );
  }
}

/**
 * Lists the copies represented by one grouped row, newest first.
 *
 * Resolves the row's repeat key and local calendar day, then returns every copy matching the same
 * list, visibility and filter rules as the inbox (including pagination-independent counts). Nothing
 * is capped. A single or ungrouped row returns itself when it matches.
 */
export async function listArchiveInboxCopies(
  profileId: string,
  id: string,
  query: ArchiveInboxQuery = {},
): Promise<ArchiveInboxItem[]> {
  if (profileId.length === 0 || id.length === 0) return [];
  if (demoModeEnabled()) {
    const item = demoArchiveItem(profileId, id);
    return item === null ? [] : [item];
  }
  if (!localStoreSupported()) return [];
  try {
    const database = await openLocalStore();
    await ensureDerivedOnlyArchivePlaceholders(database);
    const now = new Date().toISOString();
    const list = query.list ?? "all";
    const row = await RelayDeviceIngress.getArchiveItem(profileId, id);
    if (row === null) return [];
    const reader = createGroupReader(database, { ...query, list }, list, now);
    if (row.status !== "complete" || row.repeatKey === undefined || row.repeatKey.length === 0) {
      const items = await enrichArchiveItems(database, [row], now);
      const item = items[0];
      return item !== undefined && matchesQuery(item, query, list) ? [item] : [];
    }
    const repMeta = metadataFromReadItem(row);
    await reader.prefetch([repMeta]);
    const groupEval = reader.evaluateGroup(repMeta);
    if (groupEval === null) return [];
    const matching = groupEval.matching;
    const rawRows: ArchiveReadItem[] = [];
    for (let index = 0; index < matching.length; index += ARCHIVE_SCAN_BATCH) {
      const batch = matching.slice(index, index + ARCHIVE_SCAN_BATCH);
      const rows = await RelayDeviceIngress.getArchiveItems(
        batch.map((copy) => ({ id: copy.id, profileId: copy.profileId })),
      );
      rawRows.push(...rows);
    }
    reader.rememberRaw(rawRows);
    const rawByKey = new Map(rawRows.map((item) => [compositeKey(item.profileId, item.id), item]));
    const orderedRaw: ArchiveReadItem[] = [];
    for (const copy of matching) {
      const raw = rawByKey.get(compositeKey(copy.profileId, copy.id));
      if (raw !== undefined) orderedRaw.push(raw);
    }
    const enriched = await enrichArchiveItems(database, orderedRaw, now);
    const headKey = compositeKey(groupEval.head.profileId, groupEval.head.id);
    const headItem = enriched.find((item) => compositeKey(item.profileId, item.id) === headKey);
    if (
      headItem === undefined ||
      !reader.passesHeadAppCheck(headItem) ||
      !reader.copiesMatchQuery(enriched)
    ) {
      return [];
    }
    return enriched;
  } catch (error: unknown) {
    throw archiveReadError(
      error,
      "Archive inbox copies read failed",
      "ARCHIVE_INBOX_COPIES_READ_FAILED",
      "listArchiveInboxCopies",
      "database.archive_inbox_copies_read_failed",
    );
  }
}

let repeatKeyBackfill: Promise<void> | undefined;

/**
 * Fills repeat_key on legacy complete rows in idle background batches.
 *
 * Called after an inbox read returns; it touches only repeat_key and never throws into the caller.
 * Unkeyed rows remain single rows and are never hidden while this runs.
 */
export function scheduleRepeatKeyBackfill(): void {
  if (repeatKeyBackfill !== undefined) return;
  if (demoModeEnabled() || !localStoreSupported()) return;
  if (typeof RelayDeviceIngress.backfillRepeatKeys !== "function") return;
  repeatKeyBackfill = (async () => {
    let updated = 0;
    try {
      let cursor: ArchiveCursor | null = null;
      let pages = 0;
      while (pages < 100_000) {
        const page = await RelayDeviceIngress.backfillRepeatKeys(cursor, 50);
        updated += page.updated;
        pages += 1;
        if (!page.hasMore || page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      if (updated > 0) notifyArchiveChanged("all");
    } catch (error: unknown) {
      if (updated > 0) notifyArchiveChanged("all");
      logMobileError("database.repeat_key_backfill_failed", error, {
        code: "REPEAT_KEY_BACKFILL_FAILED",
        integration: "relay-device-ingress",
        operation: "backfillRepeatKeys",
      });
    } finally {
      repeatKeyBackfill = undefined;
    }
  })();
}

function archiveReadError(
  error: unknown,
  message: string,
  code: string,
  operation: string,
  event: string,
): AppError {
  const normalized =
    error instanceof AppError
      ? error
      : new AppError(message, {
          category: "database",
          cause: error,
          code,
          integration: "relay-device-ingress",
          operation,
          retryable: false,
        });
  logMobileError(event, normalized, {
    code: normalized.code,
    integration: "relay-device-ingress",
    metadata: archiveFailureCause(normalized),
    operation,
  });
  return normalized;
}

/**
 * The SQLite result code named in a driver message, and nothing else from it.
 *
 * Upstream messages can carry statement text, paths or identifiers, which application logs must
 * not contain. SQLite itself reports the failing condition as a `SQLITE_X` token and/or a numeric
 * result code, and Expo's wrapper reports every SQLite failure under one generic error code, so
 * those allowlisted parts are what tells one failure from another.
 */
function archiveFailureSqliteCode(message: string): string | undefined {
  const token = /\bSQLITE_[A-Z][A-Z0-9_]{0,47}\b/u.exec(message)?.[0];
  const number = /\bcode\s+(\d{1,4})\b/iu.exec(message)?.[1];
  if (token === undefined && number === undefined) return undefined;
  if (token !== undefined && number !== undefined) return `${token} (code ${number})`;
  return token ?? `code ${number}`;
}

/**
 * The underlying failure behind an archive read wrapper, kept for the error log.
 *
 * `serializeError` omits the cause chain outside debug builds, so a wrapper AppError alone says only
 * that the read failed and not whether SQLite, the native bridge or a parse rejected it. Each link
 * keeps its name and code, and the message is replaced by the SQLite result code parsed from it
 * when one is present. Raw upstream messages are never logged.
 */
function archiveFailureCause(
  error: AppError,
): { cause: readonly Record<string, unknown>[] } | undefined {
  const chain: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error.cause;
  while (current !== undefined && current !== null && chain.length < 4 && !seen.has(current)) {
    seen.add(current);
    const record = typeof current === "object" ? (current as Record<string, unknown>) : undefined;
    const rawName = typeof record?.name === "string" ? record.name : typeof current;
    const name = rawName.slice(0, 64);
    const code = typeof record?.code === "string" ? record.code.slice(0, 128) : undefined;
    const sqlite =
      typeof record?.message === "string" ? archiveFailureSqliteCode(record.message) : undefined;
    chain.push({
      name,
      ...(code === undefined ? {} : { code }),
      ...(sqlite === undefined ? {} : { message: sqlite }),
    });
    current = record?.cause;
  }
  return chain.length === 0 ? undefined : { cause: chain };
}

/**
 * Reads one archived message by its profile and archive id, with no account required.
 *
 * The same enrichment as a list row is applied, including derived category, reason and quiet state.
 * A row that is not present returns null; an unreadable or oversized row is returned with its status
 * rather than treated as missing.
 */
export async function getArchiveInboxItem(
  profileId: string,
  id: string,
): Promise<ArchiveInboxItem | null> {
  if (profileId.length === 0 || id.length === 0) return null;
  if (demoModeEnabled()) return demoArchiveItem(profileId, id);
  if (!localStoreSupported()) return null;
  try {
    const database = await openLocalStore();
    await ensureDerivedOnlyArchivePlaceholders(database);
    const row = await RelayDeviceIngress.getArchiveItem(profileId, id);
    if (row === null) return null;
    const items = await enrichArchiveItems(database, [row], new Date().toISOString());
    return items[0] ?? null;
  } catch (error: unknown) {
    throw archiveReadError(
      error,
      "Archive inbox item read failed",
      "ARCHIVE_INBOX_ITEM_READ_FAILED",
      "getArchiveInboxItem",
      "database.archive_inbox_item_read_failed",
    );
  }
}

async function setArchiveInboxItemHidden(
  profileId: string,
  id: string,
  hidden: boolean,
): Promise<void> {
  if (profileId.length === 0 || id.length === 0) return;
  if (demoModeEnabled()) {
    demoSetArchiveHidden(profileId, id, hidden);
    return;
  }
  if (!localStoreSupported()) return;
  try {
    const database = await openLocalStore();
    if (hidden) {
      await database.runAsync(
        `INSERT INTO hidden_archive_items (tenant_id, archive_id, hidden_at)
         VALUES (?, ?, ?)
         ON CONFLICT (tenant_id, archive_id) DO UPDATE SET hidden_at = excluded.hidden_at`,
        [profileId, id, new Date().toISOString()],
      );
    } else {
      await withExclusiveTransaction(database, async (transaction) => {
        await transaction.runAsync(
          "DELETE FROM hidden_archive_items WHERE tenant_id = ? AND archive_id = ?",
          [profileId, id],
        );
        // Also clear a legacy event-level hide for this archive row so a restore works for
        // previously hidden captures from the signed-in era.
        await transaction.runAsync(
          `DELETE FROM hidden_inbox_events
            WHERE EXISTS (
              SELECT 1 FROM relay_events event
                JOIN source_items si
                  ON si.tenant_id = event.tenant_id AND si.id = event.source_item_id
               WHERE event.tenant_id = hidden_inbox_events.tenant_id
                 AND event.id = hidden_inbox_events.event_id
                 AND COALESCE(si.profile_id, si.tenant_id) = ?
                 AND COALESCE(si.archive_id, si.id) = ?
            )`,
          [profileId, id],
        );
      });
    }
  } catch (error: unknown) {
    throw hidden
      ? archiveReadError(
          error,
          "Archive inbox item remove failed",
          "ARCHIVE_INBOX_ITEM_REMOVE_FAILED",
          "removeArchiveInboxItem",
          "database.archive_inbox_item_remove_failed",
        )
      : archiveReadError(
          error,
          "Archive inbox item restore failed",
          "ARCHIVE_INBOX_ITEM_RESTORE_FAILED",
          "restoreArchiveInboxItem",
          "database.archive_inbox_item_restore_failed",
        );
  }
}

/**
 * Takes one archived message out of the visible inbox without deleting the row or its text.
 *
 * Stored in relay-local.db by profile and archive id, so it needs no account, no derived event and
 * no server. Restoring removes only that local hide record.
 */
export function removeArchiveInboxItem(profileId: string, id: string): Promise<void> {
  return setArchiveInboxItemHidden(profileId, id, true);
}

/** Puts a removed archived message back in the visible inbox. */
export function restoreArchiveInboxItem(profileId: string, id: string): Promise<void> {
  return setArchiveInboxItemHidden(profileId, id, false);
}

const LOCAL_VISIBLE_SOURCE_SQL = `
  NOT EXISTS (
    SELECT 1 FROM hidden_archive_items hidden_archive
     WHERE hidden_archive.tenant_id = COALESCE(si.profile_id, si.tenant_id)
       AND hidden_archive.archive_id = COALESCE(si.archive_id, si.id)
  )
  AND NOT EXISTS (
    SELECT 1 FROM hidden_inbox_events hidden_event
      JOIN relay_events hidden_source
        ON hidden_source.tenant_id = hidden_event.tenant_id
       AND hidden_source.id = hidden_event.event_id
     WHERE hidden_event.tenant_id = si.tenant_id
       AND hidden_source.source_item_id = si.id
  )
`;

/** Local visibility clause, also excluding archive keys native hides from listings. */
type ArchiveKeyEntry = { profileId: string; id: string };

async function readHiddenArchiveEntries(database: LocalStore): Promise<ArchiveKeyEntry[]> {
  const [direct, throughEvents] = await Promise.all([
    database.getAllAsync<{ tenant_id: string; archive_id: string }>(
      "SELECT tenant_id, archive_id FROM hidden_archive_items",
      [],
    ),
    database.getAllAsync<{ tenant_id: string; archive_id: string }>(
      `SELECT DISTINCT COALESCE(si.profile_id, si.tenant_id) AS tenant_id,
              COALESCE(si.archive_id, si.id) AS archive_id
         FROM hidden_inbox_events hidden_event
         JOIN relay_events event
           ON event.tenant_id = hidden_event.tenant_id AND event.id = hidden_event.event_id
         JOIN source_items si
           ON si.tenant_id = event.tenant_id AND si.id = event.source_item_id`,
      [],
    ),
  ]);
  const seen = new Set<string>();
  const entries: ArchiveKeyEntry[] = [];
  for (const row of [...direct, ...throughEvents]) {
    if (row.tenant_id.length === 0 || row.archive_id.length === 0) continue;
    const key = compositeKey(row.tenant_id, row.archive_id);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ profileId: row.tenant_id, id: row.archive_id });
  }
  return entries;
}

function compareArchiveItemsDesc(
  left: { capturedAt: number; profileId: string; id: string },
  right: { capturedAt: number; profileId: string; id: string },
): number {
  if (left.capturedAt !== right.capturedAt) return right.capturedAt - left.capturedAt;
  if (left.profileId !== right.profileId) return left.profileId < right.profileId ? 1 : -1;
  if (left.id !== right.id) return left.id < right.id ? 1 : -1;
  return 0;
}

function afterArchiveCursor(
  item: { capturedAt: number; profileId: string; id: string },
  cursor: ArchiveCursor,
): boolean {
  if (item.capturedAt !== cursor.beforeCapturedAt) {
    return item.capturedAt < cursor.beforeCapturedAt;
  }
  if (item.profileId !== cursor.beforeProfileId) {
    return item.profileId < cursor.beforeProfileId;
  }
  return item.id < cursor.beforeId;
}

/**
 * Reads removed messages by their saved hidden keys instead of scanning the archive.
 *
 * Removed rows are few compared with the archive, and the list has to keep working after the
 * archive grows past a page walk. Only the saved profile and archive ids are fetched and
 * decrypted, then the usual list and filter rules apply.
 */
async function listHiddenArchivePage(
  database: LocalStore,
  query: ArchiveInboxQuery,
  list: ArchiveInboxList,
  limit: number,
  now: string,
): Promise<{ items: ArchiveInboxItem[]; nextCursor: ArchiveCursor | null; hasMore: boolean }> {
  const entries = await readHiddenArchiveEntries(database);
  if (entries.length === 0) return { items: [], nextCursor: null, hasMore: false };
  const rows: ArchiveReadItem[] = [];
  for (let index = 0; index < entries.length; index += ARCHIVE_SCAN_BATCH) {
    const batch = entries.slice(index, index + ARCHIVE_SCAN_BATCH);
    const decoded = await RelayDeviceIngress.getArchiveItems(batch);
    rows.push(...decoded);
  }
  const enriched = await enrichArchiveItems(database, rows, now);
  const cursor = query.cursor ?? null;
  const filtered = enriched
    .filter(
      (item) =>
        item.hidden &&
        matchesQuery(item, query, list) &&
        (cursor === null || afterArchiveCursor(item, cursor)),
    )
    .sort(compareArchiveItemsDesc);
  const items = filtered.slice(0, limit);
  const hasMore = filtered.length > items.length;
  const last = items.at(-1);
  return {
    items,
    nextCursor: hasMore && last !== undefined ? cursorAfter(last) : null,
    hasMore,
  };
}

function addAppTotal(
  totals: Map<string, ArchiveAppTotal>,
  applicationId: string | null,
  sourceKind: string,
): void {
  const normalizedKind = sourceKind.length === 0 ? "unknown" : sourceKind;
  const key = `${normalizedKind}\u0000${applicationId ?? ""}`;
  const existing = totals.get(key);
  if (existing === undefined) {
    totals.set(key, { applicationId, sourceKind: normalizedKind, count: 1 });
  } else {
    existing.count += 1;
  }
}

function emptyTotals(): ArchiveInboxTotals {
  return { categories: [], unfiledCount: 0, apps: [] };
}

type LocalKeyRow = {
  profileId: string;
  id: string;
  capturedAt: number;
  sourceKind: string;
  applicationId: string | null;
  categoryId: string | null;
};

type LocalKeyQueryRow = {
  profile_id: string;
  archive_id: string;
  captured_at: string;
  source: string;
  application_id: string | null;
  resolved_category_id: string | null;
};

const LOCAL_KEY_QUERY_CHUNK = 400;
const LOCAL_KEY_ALL_THRESHOLD = 2000;
const LOCAL_KEY_ROW_SELECT = `
  SELECT COALESCE(si.profile_id, si.tenant_id) AS profile_id,
         COALESCE(si.archive_id, si.id) AS archive_id,
         si.captured_at AS captured_at,
         si.source AS source,
         si.application_id AS application_id,
         cat.id AS resolved_category_id
    FROM source_items si
    LEFT JOIN classifications c
      ON c.tenant_id = si.tenant_id
     AND c.source_item_id = si.id
     AND c.superseded_at IS NULL
    LEFT JOIN categories cat
      ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id
`;

function localKeyRowFromQuery(row: LocalKeyQueryRow): LocalKeyRow {
  return {
    profileId: row.profile_id,
    id: row.archive_id,
    capturedAt: Date.parse(row.captured_at),
    sourceKind: row.source,
    applicationId: row.application_id,
    categoryId: row.resolved_category_id ?? null,
  };
}

/**
 * Local derived rows for chosen archive keys, using chunked key lookups on the indexed columns.
 *
 * A very large key list reads the local table once and intersects in memory, so the SQL variable
 * limit is never approached even with tens of thousands of hidden group summary ids.
 */
async function readLocalKeyRows(
  database: LocalStore,
  entries: readonly ArchiveKeyEntry[],
): Promise<Map<string, LocalKeyRow>> {
  const result = new Map<string, LocalKeyRow>();
  if (entries.length === 0) return result;
  const unique = new Map<string, ArchiveKeyEntry>();
  for (const entry of entries) unique.set(compositeKey(entry.profileId, entry.id), entry);
  if (unique.size > LOCAL_KEY_ALL_THRESHOLD) {
    const rows = await database.getAllAsync<LocalKeyQueryRow>(LOCAL_KEY_ROW_SELECT, []);
    for (const row of rows) {
      const item = localKeyRowFromQuery(row);
      const key = compositeKey(item.profileId, item.id);
      if (unique.has(key)) result.set(key, item);
    }
    return result;
  }
  const all = [...unique.values()];
  for (let index = 0; index < all.length; index += LOCAL_KEY_QUERY_CHUNK) {
    const batch = all.slice(index, index + LOCAL_KEY_QUERY_CHUNK);
    const ids = [...new Set(batch.map((entry) => entry.id))];
    const keyPlaceholders = placeholders(ids.length);
    const rows = await database.getAllAsync<LocalKeyQueryRow>(
      `${LOCAL_KEY_ROW_SELECT}
       WHERE si.archive_id IN (${keyPlaceholders}) OR si.id IN (${keyPlaceholders})`,
      [...ids, ...ids],
    );
    const requested = new Set(batch.map((entry) => compositeKey(entry.profileId, entry.id)));
    for (const row of rows) {
      const item = localKeyRowFromQuery(row);
      const key = compositeKey(item.profileId, item.id);
      if (requested.has(key)) result.set(key, item);
    }
  }
  return result;
}

async function readArchiveRowsByKeys(
  entries: readonly ArchiveKeyEntry[],
): Promise<Map<string, ArchiveReadItem>> {
  const result = new Map<string, ArchiveReadItem>();
  for (let index = 0; index < entries.length; index += ARCHIVE_SCAN_BATCH) {
    const batch = entries.slice(index, index + ARCHIVE_SCAN_BATCH);
    const rows = await RelayDeviceIngress.getArchiveItems(batch);
    for (const row of rows) result.set(compositeKey(row.profileId, row.id), row);
  }
  return result;
}

function localSourceFilterSql(
  filter: ArchiveTotalsFilter,
  includeApplication: boolean,
): { clauses: string[]; args: SqlParameter[] } {
  const clauses: string[] = [];
  const args: SqlParameter[] = [];
  if (includeApplication && filter.applicationId !== undefined) {
    clauses.push("si.application_id = ?");
    args.push(filter.applicationId);
  }
  if (filter.sourceKind !== undefined) {
    clauses.push("si.source = ?");
    args.push(filter.sourceKind);
  }
  if (filter.fromCapturedAt !== undefined) {
    clauses.push("julianday(si.captured_at) >= julianday(?)");
    args.push(new Date(filter.fromCapturedAt).toISOString());
  }
  if (filter.toCapturedAt !== undefined) {
    clauses.push("julianday(si.captured_at) < julianday(?)");
    args.push(new Date(filter.toCapturedAt).toISOString());
  }
  return { clauses, args };
}

function withLocalFilterClauses(sql: string, clauses: readonly string[]): string {
  if (clauses.length === 0) return sql;
  return `${sql} AND ${clauses.join(" AND ")}`;
}

function keyRowMatchesTotalsFilter(
  row: { capturedAt: number; sourceKind: string; applicationId: string | null },
  filter: ArchiveTotalsFilter,
  includeApplication: boolean,
): boolean {
  if (filter.sourceKind !== undefined && row.sourceKind !== filter.sourceKind) return false;
  if (includeApplication && filter.applicationId !== undefined) {
    if (row.applicationId !== filter.applicationId) return false;
  }
  if (filter.fromCapturedAt !== undefined || filter.toCapturedAt !== undefined) {
    if (!Number.isFinite(row.capturedAt)) return false;
    if (filter.fromCapturedAt !== undefined && row.capturedAt < filter.fromCapturedAt) return false;
    if (filter.toCapturedAt !== undefined && row.capturedAt >= filter.toCapturedAt) return false;
  }
  return true;
}

/**
 * Whole-archive totals for category and app choices, across every profile on the phone.
 *
 * Counts and the full app list come from relay-local.db joined to the archive's visible count, so
 * a category or app whose messages are all older still shows the exact count. Optional app, source
 * kind and date filters narrow every aggregate through the same rules as the inbox lists. Rows with
 * no derived record yet are not dropped: they count as unfiled, and only their envelopes are
 * decrypted to name their application.
 */
export async function listArchiveTotals(
  filter: ArchiveTotalsFilter = {},
): Promise<ArchiveInboxTotals> {
  if (demoModeEnabled()) return demoArchiveTotals(filter);
  if (!localStoreSupported()) return emptyTotals();
  try {
    const database = await openLocalStore();
    await ensureDerivedOnlyArchivePlaceholders(database);
    const scopeSql = localSourceFilterSql(filter, false);
    const appSql = localSourceFilterSql(filter, true);
    const scopeWhere = withLocalFilterClauses(LOCAL_VISIBLE_SOURCE_SQL, scopeSql.clauses);
    const appWhere = withLocalFilterClauses(LOCAL_VISIBLE_SOURCE_SQL, appSql.clauses);

    const [hiddenEntries, archiveVisibleCount, summaryEntries] = await Promise.all([
      readHiddenArchiveEntries(database),
      RelayDeviceIngress.getArchiveVisibleCount({
        ...(filter.fromCapturedAt === undefined ? {} : { fromCapturedAt: filter.fromCapturedAt }),
        ...(filter.toCapturedAt === undefined ? {} : { toCapturedAt: filter.toCapturedAt }),
        ...(filter.sourceKind === undefined ? {} : { sourceKind: filter.sourceKind }),
      }),
      RelayDeviceIngress.getArchiveHiddenSummaryKeys(),
    ]);
    const hiddenKeys = new Set(
      hiddenEntries.map((entry) => compositeKey(entry.profileId, entry.id)),
    );
    const summaryEntriesTyped: ArchiveKeyEntry[] = summaryEntries.flatMap((entry) => {
      const profileId = typeof entry.profileId === "string" ? entry.profileId : "";
      const id = typeof entry.id === "string" ? entry.id : "";
      return profileId.length > 0 && id.length > 0 ? [{ profileId, id }] : [];
    });
    const summaryKeys = new Set(
      summaryEntriesTyped.map((entry) => compositeKey(entry.profileId, entry.id)),
    );

    const hiddenNotSummary = hiddenEntries.filter(
      (entry) => !summaryKeys.has(compositeKey(entry.profileId, entry.id)),
    );
    const hiddenLocalRows = await readLocalKeyRows(database, hiddenNotSummary);
    const missingHidden = hiddenNotSummary.filter(
      (entry) => !hiddenLocalRows.has(compositeKey(entry.profileId, entry.id)),
    );
    const missingHiddenRows =
      missingHidden.length === 0
        ? new Map<string, ArchiveReadItem>()
        : await readArchiveRowsByKeys(missingHidden);
    let hiddenLocalInScope = 0;
    for (const entry of hiddenNotSummary) {
      const key = compositeKey(entry.profileId, entry.id);
      const localRow = hiddenLocalRows.get(key);
      const archiveRow = missingHiddenRows.get(key);
      const candidate =
        localRow ??
        (archiveRow === undefined
          ? undefined
          : {
              capturedAt: archiveRow.capturedAt,
              sourceKind: archiveRow.sourceKind,
              applicationId: archiveRow.applicationId ?? null,
            });
      if (candidate === undefined) continue;
      if (keyRowMatchesTotalsFilter(candidate, filter, false)) hiddenLocalInScope += 1;
    }
    const scopeVisibleTotal = Math.max(0, archiveVisibleCount - hiddenLocalInScope);

    const summaryNotHidden = summaryEntriesTyped.filter(
      (entry) => !hiddenKeys.has(compositeKey(entry.profileId, entry.id)),
    );
    const summaryLocalMap = await readLocalKeyRows(database, summaryNotHidden);
    const summaryRows = [...summaryLocalMap.values()];
    const summaryScopeRows = summaryRows.filter((row) =>
      keyRowMatchesTotalsFilter(row, filter, false),
    );
    const summaryScopeCount = summaryScopeRows.length;
    const summaryAppRows =
      filter.applicationId === undefined
        ? summaryScopeRows
        : summaryScopeRows.filter((row) => row.applicationId === filter.applicationId);
    const summaryAppCount = summaryAppRows.length;
    const summaryCategoryAdjustments = new Map<string, number>();
    const summaryAppAdjustments = new Map<string, number>();
    for (const row of summaryAppRows) {
      if (row.categoryId !== null) {
        summaryCategoryAdjustments.set(
          row.categoryId,
          (summaryCategoryAdjustments.get(row.categoryId) ?? 0) + 1,
        );
      }
      const key = `${row.sourceKind}\u0000${row.applicationId ?? ""}`;
      summaryAppAdjustments.set(key, (summaryAppAdjustments.get(key) ?? 0) + 1);
    }

    const [categoryRows, appRows, processedScopeRow, processedAppRow] = await Promise.all([
      database.getAllAsync<{
        tenant_id: string;
        id: string;
        name: string;
        slug: string;
        archived_at: string | null;
        is_system: number;
        sort_order: number;
        item_count: number;
      }>(
        `SELECT cat.tenant_id AS tenant_id, cat.id AS id, cat.name AS name, cat.slug AS slug,
                cat.archived_at AS archived_at, cat.is_system AS is_system,
                cat.sort_order AS sort_order,
                COUNT(classified.archive_key) AS item_count
           FROM categories cat
           LEFT JOIN (
             SELECT DISTINCT c.tenant_id AS tenant_id, c.category_id AS category_id,
                    COALESCE(si.profile_id, si.tenant_id) || char(31) ||
                    COALESCE(si.archive_id, si.id) AS archive_key
               FROM classifications c
               JOIN source_items si
                 ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id
              WHERE c.superseded_at IS NULL
                AND c.category_id IS NOT NULL
                AND ${appWhere}
           ) classified
             ON classified.tenant_id = cat.tenant_id AND classified.category_id = cat.id
          GROUP BY cat.tenant_id, cat.id, cat.name, cat.slug, cat.archived_at, cat.is_system,
                   cat.sort_order
          ORDER BY cat.is_system ASC,
                   CASE WHEN cat.archived_at IS NULL THEN 0 ELSE 1 END ASC,
                   cat.sort_order ASC, cat.id ASC`,
        appSql.args,
      ),
      database.getAllAsync<{
        application_id: string | null;
        source: string;
        item_count: number;
      }>(
        `SELECT application_id, source, COUNT(*) AS item_count
           FROM (
             SELECT DISTINCT COALESCE(si.profile_id, si.tenant_id) AS profile_id,
                    COALESCE(si.archive_id, si.id) AS archive_id,
                    si.application_id AS application_id,
                    si.source AS source
               FROM source_items si
              WHERE ${appWhere}
           )
          GROUP BY application_id, source
          ORDER BY source, application_id`,
        appSql.args,
      ),
      database.getFirstAsync<{ item_count: number }>(
        `SELECT COUNT(*) AS item_count
           FROM (
             SELECT DISTINCT COALESCE(si.profile_id, si.tenant_id) AS profile_id,
                    COALESCE(si.archive_id, si.id) AS archive_id
               FROM source_items si
              WHERE ${scopeWhere}
           )`,
        scopeSql.args,
      ),
      database.getFirstAsync<{ item_count: number }>(
        `SELECT COUNT(*) AS item_count
           FROM (
             SELECT DISTINCT COALESCE(si.profile_id, si.tenant_id) AS profile_id,
                    COALESCE(si.archive_id, si.id) AS archive_id
               FROM source_items si
              WHERE ${appWhere}
           )`,
        appSql.args,
      ),
    ]);

    const categoriesById = new Map<string, ArchiveCategoryTotal>();
    for (const row of categoryRows) {
      const existing = categoriesById.get(row.id);
      const count = Number(row.item_count);
      if (existing === undefined) {
        categoriesById.set(row.id, {
          id: row.id,
          name: row.name,
          slug: row.slug,
          count,
          ...(row.archived_at === null ? {} : { archived: true }),
        });
      } else {
        existing.count += count;
      }
    }
    for (const [categoryId, adjustment] of summaryCategoryAdjustments) {
      const category = categoriesById.get(categoryId);
      if (category !== undefined) category.count = Math.max(0, category.count - adjustment);
    }
    const categories = [...categoriesById.values()];
    const categorized = categories.reduce((sum, category) => sum + category.count, 0);

    const processedScopeVisible = Math.max(
      0,
      Number(processedScopeRow?.item_count ?? 0) - summaryScopeCount,
    );
    const processedAppVisible = Math.max(
      0,
      Number(processedAppRow?.item_count ?? 0) - summaryAppCount,
    );
    const unprocessedScopeCount = Math.max(0, scopeVisibleTotal - processedScopeVisible);

    const unprocessedRows: Array<{
      capturedAt: number;
      sourceKind: string;
      applicationId: string | null;
    }> = [];
    if (unprocessedScopeCount > 0) {
      const knownRows = await database.getAllAsync<{ tenant_id: string; archive_id: string }>(
        `SELECT DISTINCT COALESCE(profile_id, tenant_id) AS tenant_id,
                COALESCE(archive_id, id) AS archive_id
           FROM source_items`,
        [],
      );
      const knownKeys = new Set(
        knownRows.map((row) => compositeKey(row.tenant_id, row.archive_id)),
      );
      const unprocessedEntries = new Map<string, ArchiveInboxMetadataItem>();
      let cursor: ArchiveCursor | null = null;
      let guard = 0;
      while (unprocessedEntries.size < unprocessedScopeCount && guard < 10_000) {
        guard += 1;
        const page = await RelayDeviceIngress.getArchiveInboxMetadataPage(
          cursor,
          ARCHIVE_SCAN_BATCH,
          {
            ...(filter.fromCapturedAt === undefined
              ? {}
              : { fromCapturedAt: filter.fromCapturedAt }),
            ...(filter.toCapturedAt === undefined ? {} : { toCapturedAt: filter.toCapturedAt }),
            ...(filter.sourceKind === undefined ? {} : { sourceKind: filter.sourceKind }),
          },
        );
        if (page.items.length === 0) break;
        for (const row of page.items) {
          const key = compositeKey(row.profileId, row.id);
          if (knownKeys.has(key) || hiddenKeys.has(key)) continue;
          unprocessedEntries.set(key, row);
        }
        if (!page.hasMore || page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      const list = [...unprocessedEntries.values()];
      const envelopeByKey = new Map<string, string>();
      for (let index = 0; index < list.length; index += ARCHIVE_SCAN_BATCH) {
        const batch = list.slice(index, index + ARCHIVE_SCAN_BATCH);
        const envelopes = await RelayDeviceIngress.getArchiveEnvelopes(
          batch.map((entry) => ({ id: entry.id, profileId: entry.profileId })),
        );
        for (const entry of envelopes) {
          if (entry.envelopeJson !== undefined) {
            envelopeByKey.set(compositeKey(entry.profileId, entry.id), entry.envelopeJson);
          }
        }
      }
      for (const row of list) {
        let applicationId: string | null = null;
        const envelopeJson = envelopeByKey.get(compositeKey(row.profileId, row.id));
        if (envelopeJson !== undefined) {
          try {
            const parsed = JSON.parse(envelopeJson) as { source?: { applicationId?: unknown } };
            const appId = parsed.source?.applicationId;
            if (typeof appId === "string" && appId.trim().length > 0) applicationId = appId;
          } catch {
            // A malformed envelope is still counted under its source kind with no app id.
          }
        }
        unprocessedRows.push({
          capturedAt: row.capturedAt,
          sourceKind: row.sourceKind,
          applicationId,
        });
      }
    }

    const matchingUnprocessed =
      filter.applicationId === undefined
        ? unprocessedRows
        : unprocessedRows.filter((row) => row.applicationId === filter.applicationId);
    const visibleTotal =
      filter.applicationId === undefined
        ? scopeVisibleTotal
        : Math.max(0, processedAppVisible + matchingUnprocessed.length);
    const unfiledCount = Math.max(0, visibleTotal - categorized);

    const appsByKey = new Map<string, ArchiveAppTotal>();
    for (const row of appRows) {
      const key = `${row.source}\u0000${row.application_id ?? ""}`;
      const count = Math.max(0, Number(row.item_count) - (summaryAppAdjustments.get(key) ?? 0));
      if (count === 0) continue;
      const existing = appsByKey.get(key);
      if (existing === undefined) {
        appsByKey.set(key, {
          applicationId: row.application_id,
          sourceKind: row.source,
          count,
        });
      } else {
        existing.count += count;
      }
    }
    for (const row of matchingUnprocessed) {
      addAppTotal(appsByKey, row.applicationId, row.sourceKind);
    }

    const apps = [...appsByKey.values()].sort((left, right) => {
      if (right.count !== left.count) return right.count - left.count;
      if (left.sourceKind !== right.sourceKind)
        return left.sourceKind.localeCompare(right.sourceKind);
      return (left.applicationId ?? "").localeCompare(right.applicationId ?? "");
    });
    return { categories, unfiledCount, apps };
  } catch (error: unknown) {
    throw archiveReadError(
      error,
      "Archive inbox totals read failed",
      "ARCHIVE_INBOX_TOTALS_READ_FAILED",
      "listArchiveTotals",
      "database.archive_inbox_totals_read_failed",
    );
  }
}
