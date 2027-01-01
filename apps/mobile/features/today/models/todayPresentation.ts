import type {
  ArchiveAppTotal,
  ArchiveInboxItem,
  ArchiveInboxMessageMetadata,
} from "@/features/inbox/api/archiveInbox";
import {
  archiveAppIdentity,
  needsYouReason,
  presentArchiveRow,
  type BentoAppIdentity,
  type BentoRowTag,
  type BentoRowView,
} from "@/features/inbox/models/archiveInboxPresentation";

/** The five day parts drawn in the captured tile's bars. */
export const TODAY_BAR_COUNT = 5;
/** How many coloured top-source cards fit on one row of the approved Today screen. */
export const TODAY_TOP_SOURCES = 4;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const PACKAGE_ID = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i;

/** The reader's local calendar day: midnight at the start, exclusive midnight at the end. */
export function todayBounds(now: Date): { fromCapturedAt: number; toCapturedAt: number } {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  return {
    fromCapturedAt: new Date(year, month, day).getTime(),
    toCapturedAt: new Date(year, month, day + 1).getTime(),
  };
}

/** The small date line above the Today heading, in the reader's own language order. */
export function todayDateLabel(now: Date): string {
  const weekday = WEEKDAYS[now.getDay()] ?? "";
  const month = MONTHS[now.getMonth()] ?? "";
  return `${weekday} ${String(now.getDate())} ${month}`;
}

function isFiled(item: ArchiveInboxMessageMetadata): boolean {
  return item.status === "complete" && !item.needsYou && !item.quiet;
}

export type TodayCounts = {
  captured: number;
  needsYou: number;
  filed: number;
};

/**
 * The three tiles: what arrived today, what still needs a person, and what Relay filed today.
 *
 * Captured and filed count each message from metadata, including an oversized one because it was
 * captured even though it cannot be read. Needs you counts every waiting copy, not one per group.
 */
export function todayCounts(
  todayItems: readonly ArchiveInboxMessageMetadata[],
  needsYouItems: readonly ArchiveInboxItem[],
): TodayCounts {
  let needsYou = 0;
  for (const item of needsYouItems) {
    if (item.needsYou) needsYou += Math.max(1, item.repeatCount ?? 1);
  }
  return {
    captured: todayItems.length,
    needsYou,
    filed: todayItems.filter(isFiled).length,
  };
}

function compareNewestFirst(
  left: Pick<ArchiveInboxItem, "capturedAt" | "profileId" | "id">,
  right: Pick<ArchiveInboxItem, "capturedAt" | "profileId" | "id">,
): number {
  if (left.capturedAt !== right.capturedAt) return right.capturedAt - left.capturedAt;
  if (left.profileId !== right.profileId) return left.profileId < right.profileId ? 1 : -1;
  if (left.id !== right.id) return left.id < right.id ? 1 : -1;
  return 0;
}

/** The newest message still waiting on a person, for the single Needs you card. */
export function pickTodayNeedsYou(
  needsYouItems: readonly ArchiveInboxItem[],
): ArchiveInboxItem | null {
  const waiting = needsYouItems.filter((item) => item.needsYou);
  if (waiting.length === 0) return null;
  return [...waiting].sort(compareNewestFirst)[0] ?? null;
}

/**
 * The app named beside a Today card's time.
 *
 * Texts name the SMS app rather than the sender, because the sender is the card's heading. An app
 * the phone cannot name falls back to the stored label and then to Unknown app.
 */
export function todayCardAppName(
  item: ArchiveInboxItem,
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
): string {
  const identity = archiveAppIdentity(item, labels, smsPackage);
  if (!identity.isSms) return identity.name;
  const label = smsPackage === undefined ? undefined : labels.get(smsPackage)?.trim();
  if (label !== undefined && label.length > 0 && !PACKAGE_ID.test(label)) return label;
  return "Messages";
}

export type TodayNeedsCard = {
  row: BentoRowView;
  appName: string;
  reasonTag: BentoRowTag | undefined;
};

/** One Needs you card: the same heading, message and app as Inbox, plus its plain reason. */
export function presentTodayNeedsCard(
  item: ArchiveInboxItem,
  options: { now: Date; labels: ReadonlyMap<string, string>; smsPackage?: string | undefined },
): TodayNeedsCard {
  const reason = needsYouReason(item, options.now);
  return {
    row: presentArchiveRow(item, options),
    appName: todayCardAppName(item, options.labels, options.smsPackage),
    reasonTag:
      reason.length === 0
        ? undefined
        : {
            key: "reason",
            label: reason,
            tone: "neutral",
            icon: item.reason === "unsure" ? "alert-outline" : "clock-outline",
          },
  };
}

/** Five bars across the reader's day, each the count of every message captured in that day part. */
export function todayArrivalBars(
  todayItems: readonly ArchiveInboxMessageMetadata[],
  count: number = TODAY_BAR_COUNT,
): number[] {
  const bars = Array.from({ length: Math.max(1, count) }, () => 0);
  for (const item of todayItems) {
    const hour = new Date(item.capturedAt).getHours();
    const index =
      hour < 5 ? 0 : hour < 10 ? 1 : hour < 15 ? 2 : hour < 19 ? 3 : Math.max(4, bars.length - 1);
    const slot = Math.min(index, bars.length - 1);
    bars[slot] = (bars[slot] ?? 0) + 1;
  }
  return bars;
}

export type TodaySource = {
  key: string;
  name: string;
  count: number;
  needsYou: boolean;
  identity: BentoAppIdentity;
};

/** The key one source card uses: texts always share one card, apps group by package. */
export function todaySourceKey(
  sourceKind: string,
  applicationId: string | undefined | null,
): string {
  return sourceKind === "sms" ? "sms" : (applicationId ?? `unknown:${sourceKind}`);
}

/** Sources with a message captured today that still needs a person. */
export function todaySourcesNeedingYou(
  needsYouItems: readonly ArchiveInboxItem[],
  bounds: { fromCapturedAt: number; toCapturedAt: number },
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const item of needsYouItems) {
    if (!item.needsYou) continue;
    if (item.capturedAt < bounds.fromCapturedAt || item.capturedAt >= bounds.toCapturedAt) continue;
    keys.add(todaySourceKey(item.sourceKind, item.applicationId));
  }
  return keys;
}

/**
 * Today's top sources, counted from every message that arrived today (one message at a time).
 *
 * Texts group under one Texts card whatever the sender; every other source groups by its package.
 * The card carries a bell when any of that source's messages today needs a person.
 */
export function todaySources(
  appTotals: readonly ArchiveAppTotal[],
  needsYouKeys: ReadonlySet<string>,
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
  limit: number = TODAY_TOP_SOURCES,
): TodaySource[] {
  const byKey = new Map<string, TodaySource>();
  for (const app of appTotals) {
    if (app.count <= 0) continue;
    const key = todaySourceKey(app.sourceKind, app.applicationId);
    const isSms = app.sourceKind === "sms";
    const applicationId = app.applicationId ?? undefined;
    const identity = archiveAppIdentity(
      {
        sourceKind: app.sourceKind,
        applicationId,
        appLabel: isSms || applicationId === undefined ? "" : (labels.get(applicationId) ?? ""),
        sender: undefined,
        category: null,
      },
      labels,
      smsPackage,
    );
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        key,
        name: isSms ? "Texts" : identity.name,
        count: app.count,
        needsYou: needsYouKeys.has(key),
        identity: { ...identity, key },
      });
    } else {
      existing.count += app.count;
      if (needsYouKeys.has(key)) existing.needsYou = true;
    }
  }
  return [...byKey.values()]
    .sort((left, right) => {
      if (right.count !== left.count) return right.count - left.count;
      const byName = left.name.localeCompare(right.name);
      if (byName !== 0) return byName;
      return left.key.localeCompare(right.key);
    })
    .slice(0, limit);
}
