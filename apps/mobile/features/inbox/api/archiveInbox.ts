import { AppError } from "@relay/observability";

import {
  demoArchiveInboxPage,
  demoArchiveItem,
  demoArchiveTotals,
  demoSetArchiveHidden,
} from "@/lib/demo/archive";
import { demoModeEnabled } from "@/lib/demo/mode";
import { localStoreSupported, openLocalStore, type LocalStore } from "@/lib/local-store";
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
};

export type ArchiveInboxPage = {
  items: ArchiveInboxItem[];
  nextCursor: ArchiveCursor | null;
  hasMore: boolean;
  storage: DeviceStorageStatus;
};

/** Exact count of visible archive messages in one local category. */
export type ArchiveCategoryTotal = {
  id: string;
  name: string;
  slug: string;
  count: number;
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
    return { freeBytes: 0, lowSpace: false, writeReserveBytes: 0 };
  }
}

async function readMetadata(
  database: LocalStore,
  archiveItems: readonly ArchiveReadItem[],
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
      processing:
        sourceRow?.processed_at === null || sourceRow?.processed_at === undefined
          ? "pending"
          : "processed",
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
    [title, preview, appLabel, source.applicationId, source.sender, source.subject, source.kind]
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

/** True when a predicate needs derived metadata or decrypted text, so the scan must continue. */
function hasJsSideFilter(filter: ArchiveInboxFilter | undefined): boolean {
  if (filter === undefined) return false;
  return (
    filter.applicationId !== undefined ||
    filter.sourceKind !== undefined ||
    filter.categoryId !== undefined ||
    filter.reason !== undefined ||
    filter.query !== undefined
  );
}

type LocalFilterHint = {
  applicationId: string | null;
  categoryId: string | null;
};

type LocalFilterHintRow = {
  tenant_id: string;
  id: string;
  profile_id: string | null;
  archive_id: string | null;
  application_id: string | null;
  resolved_category_id: string | null;
};

/**
 * Local derived facts for the archive rows in one metadata page, so app and category filters can
 * decide without decrypting. A row with no `source_items` row is an unprocessed capture and gets no
 * hint; the caller keeps it as a candidate rather than dropping it.
 */
async function readFilterHints(
  database: LocalStore,
  archiveItems: readonly ArchiveInboxMetadataItem[],
): Promise<Map<string, LocalFilterHint>> {
  const result = new Map<string, LocalFilterHint>();
  if (archiveItems.length === 0) return result;
  const ids = [...new Set(archiveItems.map((item) => item.id))];
  const rows = await database.getAllAsync<LocalFilterHintRow>(
    `SELECT si.tenant_id, si.id, si.profile_id, si.archive_id, si.application_id,
            cat.id AS resolved_category_id
       FROM source_items si
       LEFT JOIN classifications c
         ON c.tenant_id = si.tenant_id
        AND c.source_item_id = si.id
        AND c.superseded_at IS NULL
       LEFT JOIN categories cat
         ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id
      WHERE si.archive_id IN (${placeholders(ids.length)})
         OR si.id IN (${placeholders(ids.length)})`,
    [...ids, ...ids],
  );
  for (const row of rows) {
    const profileId = row.profile_id ?? row.tenant_id;
    const archiveId = row.archive_id ?? row.id;
    const hint: LocalFilterHint = {
      applicationId: row.application_id,
      categoryId: row.resolved_category_id ?? null,
    };
    result.set(compositeKey(profileId, archiveId), hint);
    if (archiveId !== row.id) result.set(compositeKey(profileId, row.id), hint);
  }
  return result;
}

/**
 * The cheap half of an app or category filter, decided from local metadata before decrypting.
 *
 * A processed row whose recorded app is known can be excluded or accepted without reading its
 * envelope. A row with no local record, or one whose recorded app is empty, stays a candidate so a
 * capture not yet derived is never dropped. Category is only known from local classification, so an
 * unprocessed row counts as unfiled rather than belonging to a named category.
 */
function passesLocalPrefilter(
  row: ArchiveInboxMetadataItem,
  hint: LocalFilterHint | undefined,
  filter: ArchiveInboxFilter | undefined,
): boolean {
  if (filter === undefined) return true;
  if (filter.sourceKind !== undefined && row.sourceKind !== filter.sourceKind) return false;
  if (filter.applicationId !== undefined) {
    const recorded = hint?.applicationId ?? null;
    if (recorded !== null && recorded.length > 0 && recorded !== filter.applicationId) {
      return false;
    }
  }
  if (filter.categoryId !== undefined) {
    const categoryId = hint?.categoryId ?? null;
    if (filter.categoryId === UNFILED_CATEGORY_KEY) {
      if (categoryId !== null) return false;
    } else if (categoryId !== filter.categoryId) {
      return false;
    }
  }
  return true;
}

function usesLocalMetadataScan(filter: ArchiveInboxFilter | undefined): boolean {
  if (filter === undefined) return false;
  return (
    filter.applicationId !== undefined ||
    filter.categoryId !== undefined ||
    filter.sourceKind !== undefined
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
  if (filter.applicationId !== undefined && item.applicationId !== filter.applicationId)
    return false;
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
  if (filter.query !== undefined) {
    const terms = filter.query.toLowerCase().split(/\s+/u).filter(Boolean);
    if (!terms.every((term) => item.searchText.includes(term))) return false;
  }
  return true;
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
      await database.runAsync(
        `INSERT OR IGNORE INTO archive_placeholder_sync (tenant_id, archive_id, recorded_at)
         SELECT DISTINCT COALESCE(profile_id, tenant_id), COALESCE(archive_id, id), ?
           FROM source_items`,
        [new Date().toISOString()],
      );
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

/**
 * Reads one page of the archive inbox, newest first, across every account on the phone.
 *
 * Filtering scans forward from the cursor through the archive until a full page matches, the
 * message cap is reached, or the archive ends, so a filter never only applies to rows already
 * loaded by the screen. A page can be empty while `hasMore` is true when the scanned rows did not
 * match; pass `nextCursor` back to continue. Date bounds narrow the archive scan itself.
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
    const scansWholeArchive = list === "needs-you" || hasJsSideFilter(filter);
    const metadataScan = usesLocalMetadataScan(filter);

    while (!done) {
      const remaining = ARCHIVE_INBOX_SCAN_LIMIT - checked;
      if (remaining <= 0) {
        // This should only be reachable if a previous page ended exactly at the cap with more rows.
        nextCursor = scanCursor;
        hasMore = scanCursor !== null;
        break;
      }
      if (metadataScan) {
        // App and category filters narrow from relay-local.db first, then only matching or
        // unprocessed rows are decrypted through getArchiveItems.
        const page = await RelayDeviceIngress.getArchiveInboxMetadataPage(
          scanCursor,
          Math.min(ARCHIVE_SCAN_BATCH, remaining),
          {
            ...dateBounds,
            quietOnly,
            ...(filter?.sourceKind === undefined ? {} : { sourceKind: filter.sourceKind }),
          },
        );
        if (page.items.length === 0) {
          nextCursor = null;
          hasMore = false;
          break;
        }
        const hints = await readFilterHints(database, page.items);
        const candidates = page.items.filter((row) =>
          passesLocalPrefilter(row, hints.get(compositeKey(row.profileId, row.id)), filter),
        );
        const decoded =
          candidates.length === 0
            ? []
            : await RelayDeviceIngress.getArchiveItems(
                candidates.map((row) => ({ id: row.id, profileId: row.profileId })),
              );
        const enriched = await enrichArchiveItems(database, decoded, now);
        const itemByKey = new Map(
          enriched.map((item) => [compositeKey(item.profileId, item.id), item]),
        );
        for (let index = 0; index < page.items.length; index += 1) {
          const row = page.items[index];
          if (row === undefined) continue;
          checked += 1;
          const item = itemByKey.get(compositeKey(row.profileId, row.id));
          if (item !== undefined && matchesQuery(item, query, list)) {
            items.push(item);
            if (items.length >= limit) {
              nextCursor = cursorAfter(item);
              hasMore = index < page.items.length - 1 || page.hasMore;
              done = true;
              break;
            }
          }
          if (checked >= ARCHIVE_INBOX_SCAN_LIMIT) {
            const moreInPage = index < page.items.length - 1;
            if (moreInPage || page.hasMore) {
              nextCursor = cursorAfter(row);
              hasMore = true;
            } else {
              nextCursor = null;
              hasMore = false;
            }
            done = true;
            break;
          }
        }
        if (done) break;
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
      const pageLimit = scansWholeArchive
        ? Math.min(Math.max(ARCHIVE_SCAN_BATCH, limit), remaining)
        : Math.min(limit, remaining);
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
      const enriched = await enrichArchiveItems(database, page.items, now);
      for (let index = 0; index < enriched.length; index += 1) {
        const raw = page.items[index];
        const item = enriched[index];
        if (raw === undefined || item === undefined) continue;
        checked += 1;
        if (matchesQuery(item, query, list)) {
          items.push(item);
          if (items.length >= limit) {
            nextCursor = cursorAfter(item);
            hasMore = index < enriched.length - 1 || page.hasMore;
            done = true;
            break;
          }
        }
        if (checked >= ARCHIVE_INBOX_SCAN_LIMIT) {
          const moreInPage = index < enriched.length - 1;
          const moreAfterPage = page.hasMore;
          if (moreInPage || moreAfterPage) {
            nextCursor = cursorAfter(item);
            hasMore = true;
          } else {
            nextCursor = null;
            hasMore = false;
          }
          done = true;
          break;
        }
      }
      if (done) break;
      const last = page.items.at(-1);
      if (last === undefined || !page.hasMore) {
        nextCursor = null;
        hasMore = false;
        break;
      }
      scanCursor = cursorAfter(last);
      if (checked >= ARCHIVE_INBOX_SCAN_LIMIT) {
        // The page ended exactly on the scan cap; continue from the next row on the next call.
        nextCursor = scanCursor;
        hasMore = true;
        break;
      }
    }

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
      operation: "listArchiveInbox",
    });
    throw normalized;
  }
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
    operation,
  });
  return normalized;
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
      await database.withExclusiveTransactionAsync(async (transaction) => {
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
function localVisibleSourceSql(excludedArchiveKeys: readonly string[]): {
  sql: string;
  args: string[];
} {
  const key = "COALESCE(si.profile_id, si.tenant_id) || char(31) || COALESCE(si.archive_id, si.id)";
  if (excludedArchiveKeys.length === 0) return { sql: LOCAL_VISIBLE_SOURCE_SQL, args: [] };
  return {
    sql: `${LOCAL_VISIBLE_SOURCE_SQL}
      AND ${key} NOT IN (${placeholders(excludedArchiveKeys.length)})`,
    args: [...excludedArchiveKeys],
  };
}

async function readHiddenArchiveKeys(database: LocalStore): Promise<Set<string>> {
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
  const keys = new Set<string>();
  for (const row of direct) keys.add(compositeKey(row.tenant_id, row.archive_id));
  for (const row of throughEvents) keys.add(compositeKey(row.tenant_id, row.archive_id));
  return keys;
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

/**
 * Whole-archive totals for category and app choices, across every profile on the phone.
 *
 * Category counts and the full app list come from relay-local.db joined to the archive's visible
 * count, so a category or app whose messages are all older still shows the same count as filtering
 * the archive for it. Rows with no derived record yet are not dropped: they count as unfiled, and
 * only their envelopes are decrypted to name their application.
 */
export async function listArchiveTotals(): Promise<ArchiveInboxTotals> {
  if (demoModeEnabled()) return demoArchiveTotals();
  if (!localStoreSupported()) return emptyTotals();
  try {
    const database = await openLocalStore();
    await ensureDerivedOnlyArchivePlaceholders(database);
    const [hiddenKeys, archiveVisibleCount, hiddenSummaryEntries] = await Promise.all([
      readHiddenArchiveKeys(database),
      RelayDeviceIngress.getArchiveVisibleCount(),
      RelayDeviceIngress.getArchiveHiddenSummaryKeys(),
    ]);
    const hiddenSummaryKeys = hiddenSummaryEntries.map((entry) =>
      compositeKey(entry.profileId, entry.id),
    );
    const excludedForLocalCounts = [...new Set([...hiddenKeys, ...hiddenSummaryKeys])];
    const visibleSql = localVisibleSourceSql(excludedForLocalCounts);
    const [categoryRows, appRows, processedRow] = await Promise.all([
      database.getAllAsync<{
        tenant_id: string;
        id: string;
        name: string;
        slug: string;
        item_count: number;
      }>(
        `SELECT cat.tenant_id AS tenant_id, cat.id AS id, cat.name AS name, cat.slug AS slug,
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
                AND ${visibleSql.sql}
           ) classified
             ON classified.tenant_id = cat.tenant_id AND classified.category_id = cat.id
          GROUP BY cat.tenant_id, cat.id, cat.name, cat.slug
          ORDER BY cat.name COLLATE NOCASE, cat.id`,
        visibleSql.args,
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
              WHERE ${visibleSql.sql}
           )
          GROUP BY application_id, source
          ORDER BY source, application_id`,
        visibleSql.args,
      ),
      database.getFirstAsync<{ item_count: number }>(
        `SELECT COUNT(*) AS item_count
           FROM (
             SELECT DISTINCT COALESCE(si.profile_id, si.tenant_id) AS profile_id,
                    COALESCE(si.archive_id, si.id) AS archive_id
               FROM source_items si
              WHERE ${visibleSql.sql}
           )`,
        visibleSql.args,
      ),
    ]);

    const categoriesById = new Map<string, ArchiveCategoryTotal>();
    for (const row of categoryRows) {
      const existing = categoriesById.get(row.id);
      const count = Number(row.item_count);
      if (existing === undefined) {
        categoriesById.set(row.id, { id: row.id, name: row.name, slug: row.slug, count });
      } else {
        existing.count += count;
      }
    }
    const categories = [...categoriesById.values()];
    const categorized = categories.reduce((sum, category) => sum + category.count, 0);
    const visibleTotal = Math.max(0, archiveVisibleCount - hiddenKeys.size);
    const unfiledCount = Math.max(0, visibleTotal - categorized);

    const appsByKey = new Map<string, ArchiveAppTotal>();
    for (const row of appRows) {
      const key = `${row.source}\u0000${row.application_id ?? ""}`;
      const existing = appsByKey.get(key);
      if (existing === undefined) {
        appsByKey.set(key, {
          applicationId: row.application_id,
          sourceKind: row.source,
          count: Number(row.item_count),
        });
      } else {
        existing.count += Number(row.item_count);
      }
    }

    const processedVisible = Number(processedRow?.item_count ?? 0);
    const missingVisible = Math.max(0, visibleTotal - processedVisible);
    if (missingVisible > 0) {
      const localKeys = await database.getAllAsync<{ tenant_id: string; archive_id: string }>(
        `SELECT DISTINCT COALESCE(profile_id, tenant_id) AS tenant_id,
                COALESCE(archive_id, id) AS archive_id
           FROM source_items`,
        [],
      );
      const knownKeys = new Set(
        localKeys.map((row) => compositeKey(row.tenant_id, row.archive_id)),
      );
      let found = 0;
      let cursor: ArchiveCursor | null = null;
      while (found < missingVisible) {
        const page = await RelayDeviceIngress.getArchiveInboxMetadataPage(
          cursor,
          ARCHIVE_SCAN_BATCH,
          {},
        );
        if (page.items.length === 0) break;
        const missing: ArchiveInboxMetadataItem[] = [];
        for (const row of page.items) {
          const key = compositeKey(row.profileId, row.id);
          if (knownKeys.has(key) || hiddenKeys.has(key)) continue;
          missing.push(row);
        }
        const resolve = missing.slice(0, Math.max(0, missingVisible - found));
        if (resolve.length > 0) {
          const envelopes = await RelayDeviceIngress.getArchiveEnvelopes(
            resolve.map((row) => ({ id: row.id, profileId: row.profileId })),
          );
          const envelopeByKey = new Map(
            envelopes.map((entry) => [compositeKey(entry.profileId, entry.id), entry]),
          );
          for (const row of resolve) {
            let applicationId: string | null = null;
            const envelopeJson = envelopeByKey.get(
              compositeKey(row.profileId, row.id),
            )?.envelopeJson;
            if (envelopeJson !== undefined) {
              try {
                const parsed = JSON.parse(envelopeJson) as {
                  source?: { applicationId?: unknown };
                };
                const appId = parsed.source?.applicationId;
                if (typeof appId === "string" && appId.trim().length > 0) applicationId = appId;
              } catch {
                // A malformed envelope is still counted under its source kind with no app id.
              }
            }
            addAppTotal(appsByKey, applicationId, row.sourceKind);
            found += 1;
          }
        }
        if (!page.hasMore || page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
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
