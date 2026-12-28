import { AppError } from "@relay/observability";

import { demoModeEnabled } from "@/lib/demo/mode";
import { localStoreSupported, openLocalStore, type LocalStore } from "@/lib/local-store";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress, {
  type ArchiveCursor,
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
  const sourceRows = await database.getAllAsync<LocalSourceRow>(
    `SELECT tenant_id, id, profile_id, archive_id, source, application_id, sender, subject,
            occurred_at, processed_at, raw_expires_at
       FROM source_items
      WHERE archive_id IN (${placeholders(ids.length)})
         OR id IN (${placeholders(ids.length)})`,
    [...ids, ...ids],
  );
  if (sourceRows.length === 0) return result;

  const sourceByKey = new Map<string, LocalSourceRow>();
  for (const row of sourceRows) {
    const profileId = row.profile_id ?? row.tenant_id;
    const archiveId = row.archive_id ?? row.id;
    sourceByKey.set(compositeKey(profileId, archiveId), row);
    if (archiveId !== row.id) sourceByKey.set(compositeKey(profileId, row.id), row);
  }

  const sourceIds = [...new Set(sourceRows.map((row) => row.id))];
  const idPlaceholders = placeholders(sourceIds.length);
  const [events, facts, classifications, categories, hidden] = await Promise.all([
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
  const hiddenKeys = new Set(hidden.map((row) => compositeKey(row.tenant_id, row.event_id)));

  for (const item of archiveItems) {
    const source = sourceByKey.get(compositeKey(item.profileId, item.id));
    if (source === undefined) continue;
    const sourceKey = compositeKey(source.tenant_id, source.id);
    const event = eventsBySource.get(sourceKey)?.[0];
    const classification = classificationBySource.get(sourceKey);
    result.set(compositeKey(item.profileId, item.id), {
      source,
      ...(event === undefined ? {} : { event }),
      facts: factsBySource.get(sourceKey) ?? [],
      ...(classification === undefined ? {} : { classification }),
      ...(classification?.category_id === null || classification?.category_id === undefined
        ? {}
        : {
            category: categoryByKey.get(compositeKey(source.tenant_id, classification.category_id)),
          }),
      hidden: event !== undefined && hiddenKeys.has(compositeKey(source.tenant_id, event.id)),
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
      }>(`SELECT tenant_id, profile_id, id, archive_id, source, captured_at FROM source_items`, []);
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
  if (demoModeEnabled() || !localStoreSupported()) return emptyPage(storage);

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

    while (!done) {
      const remaining = ARCHIVE_INBOX_SCAN_LIMIT - checked;
      if (remaining <= 0) {
        // This should only be reachable if a previous page ended exactly at the cap with more rows.
        nextCursor = scanCursor;
        hasMore = scanCursor !== null;
        break;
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
