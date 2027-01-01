/**
 * The demo build's permanent archive.
 *
 * Synthetic and deterministic, like the demo account in `seed.ts`: the same twelve messages, the
 * same categories and the same recorded quiet decisions on every install. It exists so the Bento
 * inbox can be shown without an Android archive, and so every archive status the inbox has to draw
 * (complete, incomplete, unreadable, derived-only and too-large) is reachable in a demo.
 */

import type { ArchiveCursor, DeviceStorageStatus } from "@/modules/relay-device-ingress";

import type {
  ArchiveAppTotal,
  ArchiveCategoryTotal,
  ArchiveInboxItem,
  ArchiveInboxMessageMetadata,
  ArchiveInboxPage,
  ArchiveInboxQuery,
  ArchiveInboxTotals,
  ArchiveReason,
  ArchiveTotalsFilter,
} from "../../features/inbox/api/archiveInbox";
import type { BentoCategoryOption } from "../../features/inbox/models/archiveInboxPresentation";

const PROFILE = "demo-profile";

type DemoCategorySlug = "delivery" | "promotion" | "transaction" | "travel" | "personal";

const CATEGORY_DEFS: readonly {
  id: string;
  name: string;
  slug: DemoCategorySlug;
}[] = [
  { id: "demo-cat-deliveries", name: "Deliveries", slug: "delivery" },
  { id: "demo-cat-promotions", name: "Promotions", slug: "promotion" },
  { id: "demo-cat-transactions", name: "Transactions", slug: "transaction" },
  { id: "demo-cat-travel", name: "Travel", slug: "travel" },
  { id: "demo-cat-personal", name: "Personal", slug: "personal" },
];

export const DEMO_ARCHIVE_CATEGORIES: readonly BentoCategoryOption[] = CATEGORY_DEFS.map(
  (category) => ({ id: category.id, name: category.name, slug: category.slug }),
);

function category(slug: DemoCategorySlug): { id: string; name: string; slug: string } {
  const found = CATEGORY_DEFS.find((entry) => entry.slug === slug);
  if (found === undefined) throw new Error("demo_category_missing");
  return { id: found.id, name: found.name, slug: found.slug };
}

type RowSeed = {
  id: string;
  appLabel: string;
  applicationId?: string;
  capturedAt: number;
  category: DemoCategorySlug | null;
  preview?: string;
  title: string;
  needsYou: boolean;
  quiet: boolean;
  reason: ArchiveReason | null;
  scheduledAt: string | null;
  sender?: string;
  sourceKind?: string;
  status?: ArchiveInboxItem["status"];
};

function todayAt(now: Date, hours: number, minutes: number): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes).getTime();
}

function yesterdayAt(now: Date, hours: number, minutes: number): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hours, minutes).getTime();
}

function isoAt(now: Date, hours: number, minutes: number): string {
  return new Date(todayAt(now, hours, minutes)).toISOString();
}

function seeds(now: Date): RowSeed[] {
  return [
    {
      id: "demo-amazon-parcel",
      appLabel: "Amazon",
      applicationId: "com.amazon.mShop.android.shopping",
      capturedAt: todayAt(now, 12, 39),
      category: "delivery",
      preview: "Your parcel is out for delivery and arrives this afternoon.",
      title: "Your parcel is out for delivery",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-ubereats-order",
      appLabel: "Uber Eats",
      applicationId: "com.ubercab.eats",
      capturedAt: todayAt(now, 12, 12),
      category: "promotion",
      preview: "Your order is on its way. Arriving in 18 min.",
      title: "Your order is on its way",
      needsYou: false,
      quiet: true,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-monzo-payment",
      appLabel: "Monzo",
      applicationId: "com.monzo.android",
      capturedAt: todayAt(now, 11, 40),
      category: "transaction",
      preview: "Payment of $24.50 to Corner Market completed.",
      title: "Payment completed",
      needsYou: false,
      quiet: true,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-sam-dinner",
      appLabel: "Messages",
      capturedAt: todayAt(now, 11, 5),
      category: "personal",
      preview: "Dinner at 8?",
      title: "Dinner at 8?",
      needsYou: true,
      quiet: false,
      reason: "has-date",
      scheduledAt: isoAt(now, 20, 0),
      sender: "Sam",
      sourceKind: "sms",
    },
    {
      id: "demo-ubereats-offer",
      appLabel: "Uber Eats",
      applicationId: "com.ubercab.eats",
      capturedAt: todayAt(now, 10, 50),
      category: "promotion",
      preview: "Flash offer: 30% off your next order.",
      title: "Flash offer",
      needsYou: false,
      quiet: true,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-lufthansa-checkin",
      appLabel: "Lufthansa",
      applicationId: "com.lufthansa.android",
      capturedAt: yesterdayAt(now, 21, 50),
      category: "travel",
      preview: "Check-in is open for your flight to Karachi.",
      title: "Check-in is open",
      needsYou: true,
      quiet: false,
      reason: "unsure",
      scheduledAt: null,
    },
    {
      id: "demo-monzo-due",
      appLabel: "Monzo",
      applicationId: "com.monzo.android",
      capturedAt: todayAt(now, 9, 40),
      category: "transaction",
      preview: "A payment of $18.00 to Corner Market is due today.",
      title: "Payment due today",
      needsYou: true,
      quiet: false,
      reason: "has-date",
      scheduledAt: isoAt(now, 17, 0),
    },
    {
      id: "demo-amazon-shipped",
      appLabel: "Amazon",
      applicationId: "com.amazon.mShop.android.shopping",
      capturedAt: todayAt(now, 9, 10),
      category: "delivery",
      preview: "Your order has shipped.",
      title: "Your order has shipped",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-ubereats-rider",
      appLabel: "Uber Eats",
      applicationId: "com.ubercab.eats",
      capturedAt: todayAt(now, 8, 55),
      category: "promotion",
      preview: "Your rider is nearby.",
      title: "Your rider is nearby",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-amazon-arriving",
      appLabel: "Amazon",
      applicationId: "com.amazon.mShop.android.shopping",
      capturedAt: todayAt(now, 8, 30),
      category: "delivery",
      preview: "Arriving today: your parcel is with the courier.",
      title: "Arriving today",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-sam-omw",
      appLabel: "Messages",
      capturedAt: todayAt(now, 8, 10),
      category: "personal",
      preview: "On my way, see you soon.",
      title: "On my way",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
      sender: "Sam",
      sourceKind: "sms",
    },
    {
      id: "demo-amazon-delivered",
      appLabel: "Amazon",
      applicationId: "com.amazon.mShop.android.shopping",
      capturedAt: todayAt(now, 7, 45),
      category: "delivery",
      preview: "Your package was delivered.",
      title: "Your package was delivered",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
    },
    {
      id: "demo-oversized",
      appLabel: "Amazon",
      applicationId: "com.amazon.mShop.android.shopping",
      capturedAt: todayAt(now, 6, 40),
      category: null,
      title: "Saved, too large to display.",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
      status: "too-large",
    },
    {
      id: "demo-unreadable",
      appLabel: "com.unknown.reminders",
      applicationId: "com.unknown.reminders",
      capturedAt: yesterdayAt(now, 21, 32),
      category: null,
      title: "Couldn't read this message.",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
      status: "unreadable",
    },
    {
      id: "demo-derived-only",
      appLabel: "com.unknown.calendar",
      applicationId: "com.unknown.calendar",
      capturedAt: yesterdayAt(now, 21, 15),
      category: null,
      title: "Dinner with Sam",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: isoAt(now, 20, 0),
      status: "derived-only",
    },
    {
      id: "demo-incomplete",
      appLabel: "com.unknown.parcel",
      applicationId: "com.unknown.parcel",
      capturedAt: yesterdayAt(now, 21, 10),
      category: null,
      preview: "Your parcel is out for delivery and arrives this afternoon.",
      title: "Unknown",
      needsYou: false,
      quiet: false,
      reason: null,
      scheduledAt: null,
      status: "incomplete",
    },
  ];
}

function rowFromSeed(seed: RowSeed, index: number): ArchiveInboxItem {
  const status = seed.status ?? "complete";
  const categoryRow = seed.category === null ? null : category(seed.category);
  const sender = seed.sender;
  const searchText = [
    seed.title,
    seed.preview,
    seed.appLabel,
    sender,
    categoryRow?.name,
    seed.sourceKind,
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(" ")
    .toLowerCase();
  return {
    id: seed.id,
    profileId: PROFILE,
    sourceKind: seed.sourceKind ?? "notification",
    capturedAt: seed.capturedAt,
    status,
    ...(seed.applicationId === undefined ? {} : { applicationId: seed.applicationId }),
    ...(sender === undefined ? {} : { sender }),
    subject: seed.title,
    ...(seed.preview === undefined ? {} : { body: seed.preview }),
    occurredAt: new Date(seed.capturedAt).toISOString(),
    appLabel: seed.appLabel,
    title: seed.title,
    ...(seed.preview === undefined ? {} : { preview: seed.preview }),
    needsYou: seed.needsYou,
    reason: seed.reason,
    quiet: seed.quiet,
    hidden: false,
    category: categoryRow,
    scheduledAt: seed.scheduledAt,
    reviewReasons: seed.reason === "unsure" ? ["Relay read conflicting dates."] : [],
    eventId: `demo-event-${String(index + 1)}`,
    threadKey: null,
    searchText,
    derived: null,
  };
}

const hiddenKeys = new Set<string>();
let archiveCleared = false;

function archiveKey(profileId: string, id: string): string {
  return `${profileId}:${id}`;
}

/** Records a removed row in this demo session, matching the local hidden_archive_items table. */
export function demoSetArchiveHidden(profileId: string, id: string, hidden: boolean): void {
  const key = archiveKey(profileId, id);
  if (hidden) hiddenKeys.add(key);
  else hiddenKeys.delete(key);
}

/** Empties the synthetic demo archive for this page session, matching Delete all data. */
export function demoClearArchive(): void {
  hiddenKeys.clear();
  archiveCleared = true;
}

export function demoArchiveIsCleared(): boolean {
  return archiveCleared;
}

export function demoArchiveItems(now: Date = new Date()): ArchiveInboxItem[] {
  if (archiveCleared) return [];
  return seeds(now)
    .map((seed, index) => {
      const row = rowFromSeed(seed, index);
      return hiddenKeys.has(archiveKey(row.profileId, row.id)) ? { ...row, hidden: true } : row;
    })
    .sort((left, right) => {
      if (left.capturedAt !== right.capturedAt) return right.capturedAt - left.capturedAt;
      if (left.profileId !== right.profileId) return right.profileId.localeCompare(left.profileId);
      return right.id.localeCompare(left.id);
    });
}

/** One synthetic archive row by profile and archive id, for the message detail screen. */
export function demoArchiveItem(
  profileId: string,
  id: string,
  now: Date = new Date(),
): ArchiveInboxItem | null {
  return (
    demoArchiveItems(now).find((item) => item.profileId === profileId && item.id === id) ?? null
  );
}

/** Exact demo totals shaped like listArchiveTotals, including zero-count categories. */
export function demoArchiveTotals(
  filter: ArchiveTotalsFilter = {},
  now: Date = new Date(),
): ArchiveInboxTotals {
  const items = demoArchiveItems(now).filter(
    (item) =>
      !item.hidden &&
      (filter.applicationId === undefined || item.applicationId === filter.applicationId) &&
      (filter.sourceKind === undefined || item.sourceKind === filter.sourceKind) &&
      (filter.fromCapturedAt === undefined || item.capturedAt >= filter.fromCapturedAt) &&
      (filter.toCapturedAt === undefined || item.capturedAt < filter.toCapturedAt),
  );
  const categoryCounts = new Map<string, number>();
  const appsByKey = new Map<string, ArchiveAppTotal>();
  let unfiledCount = 0;
  for (const item of items) {
    if (item.category === null) unfiledCount += 1;
    else categoryCounts.set(item.category.id, (categoryCounts.get(item.category.id) ?? 0) + 1);
    const key = `${item.sourceKind}\u0000${item.applicationId ?? ""}`;
    const existing = appsByKey.get(key);
    if (existing === undefined) {
      appsByKey.set(key, {
        applicationId: item.applicationId ?? null,
        sourceKind: item.sourceKind,
        count: 1,
      });
    } else {
      existing.count += 1;
    }
  }
  const categories: ArchiveCategoryTotal[] = DEMO_ARCHIVE_CATEGORIES.map((category) => ({
    id: category.id,
    name: category.name,
    slug: category.slug,
    count: categoryCounts.get(category.id) ?? 0,
  })).sort((left, right) => left.name.localeCompare(right.name));
  const apps = [...appsByKey.values()].sort((left, right) => {
    if (right.count !== left.count) return right.count - left.count;
    if (left.sourceKind !== right.sourceKind)
      return left.sourceKind.localeCompare(right.sourceKind);
    return (left.applicationId ?? "").localeCompare(right.applicationId ?? "");
  });
  return { categories, unfiledCount, apps };
}

function cursorKey(item: {
  capturedAt: number;
  profileId: string;
  id: string;
}): [number, string, string] {
  return [item.capturedAt, item.profileId, item.id];
}

function beforeCursor(item: ArchiveInboxItem, cursor: ArchiveCursor): boolean {
  const [rc, rp, ri] = cursorKey(item);
  const bc = cursor.beforeCapturedAt;
  const bp = cursor.beforeProfileId;
  const bi = cursor.beforeId;
  if (rc !== bc) return rc < bc;
  if (rp !== bp) return rp < bp;
  return ri < bi;
}

function matches(item: ArchiveInboxItem, query: ArchiveInboxQuery): boolean {
  const wantHidden = (query.visibility ?? "visible") === "hidden";
  if (item.hidden !== wantHidden) return false;
  const list = query.list ?? "all";
  if (list === "needs-you" && !item.needsYou) return false;
  if (list === "quiet" && !item.quiet) return false;
  const filter = query.filter;
  if (filter === undefined) return true;
  if (filter.applicationId !== undefined && item.applicationId !== filter.applicationId)
    return false;
  if (
    filter.applicationIds !== undefined &&
    (item.applicationId === undefined || !filter.applicationIds.includes(item.applicationId))
  ) {
    return false;
  }
  if (filter.sourceKind !== undefined && item.sourceKind !== filter.sourceKind) return false;
  if (filter.categoryId !== undefined && item.category?.id !== filter.categoryId) return false;
  if (filter.reason !== undefined && item.reason !== filter.reason) return false;
  if (filter.fromCapturedAt !== undefined && item.capturedAt < filter.fromCapturedAt) return false;
  if (filter.toCapturedAt !== undefined && item.capturedAt >= filter.toCapturedAt) return false;
  if (filter.query !== undefined) {
    const terms = filter.query.toLowerCase().split(/\s+/u).filter(Boolean);
    if (!terms.every((term) => item.searchText.includes(term))) return false;
  }
  return true;
}

/**
 * Every visible synthetic message in a capture window, one row per message, matching the shape of
 * `listArchiveInboxMessageMetadata`. Repeats stay separate rows here so Today counts each message.
 */
export function demoArchiveInboxMessageMetadata(
  options: { fromCapturedAt?: number; toCapturedAt?: number; sourceKind?: string } = {},
  now: Date = new Date(),
): ArchiveInboxMessageMetadata[] {
  return demoArchiveItems(now)
    .filter(
      (item) =>
        !item.hidden &&
        (options.fromCapturedAt === undefined || item.capturedAt >= options.fromCapturedAt) &&
        (options.toCapturedAt === undefined || item.capturedAt < options.toCapturedAt) &&
        (options.sourceKind === undefined || item.sourceKind === options.sourceKind),
    )
    .map((item) => ({
      id: item.id,
      profileId: item.profileId,
      sourceKind: item.sourceKind,
      capturedAt: item.capturedAt,
      status: item.status,
      quiet: item.quiet,
      needsYou: item.needsYou,
      ...(item.repeatKey === undefined ? {} : { repeatKey: item.repeatKey }),
    }));
}

/** One page of the synthetic archive, answered with the same shape as `listArchiveInbox`. */
export function demoArchiveInboxPage(
  query: ArchiveInboxQuery,
  storage: DeviceStorageStatus,
  now: Date = new Date(),
): ArchiveInboxPage {
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
  const cursor = query.cursor ?? null;
  const sorted = demoArchiveItems(now).filter(
    (item) => cursor === null || beforeCursor(item, cursor),
  );
  const matched = sorted.filter((item) => matches(item, query));
  const items = matched.slice(0, limit);
  const hasMore = matched.length > limit;
  const last = items.at(-1);
  return {
    items,
    hasMore,
    nextCursor:
      hasMore && last !== undefined
        ? {
            beforeCapturedAt: last.capturedAt,
            beforeProfileId: last.profileId,
            beforeId: last.id,
          }
        : null,
    storage,
  };
}
