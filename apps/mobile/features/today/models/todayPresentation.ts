import type { ArchiveInboxItem } from "@/features/inbox/api/archiveInbox";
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

/**
 * Rows Relay can account for today.
 *
 * An oversized row is saved intact but cannot be read or processed on the phone, so it stays
 * listed in Inbox without inflating today's captured count or its source totals.
 */
export function isTodayCountable(item: ArchiveInboxItem): boolean {
  return item.status !== "too-large";
}

function isFiled(item: ArchiveInboxItem): boolean {
  return item.status === "complete" && !item.needsYou && !item.quiet;
}

export type TodayCounts = {
  captured: number;
  needsYou: number;
  filed: number;
};

/** The three tiles: what arrived today, what still needs a person, and what Relay filed today. */
export function todayCounts(
  todayItems: readonly ArchiveInboxItem[],
  needsYouItems: readonly ArchiveInboxItem[],
): TodayCounts {
  const countable = todayItems.filter(isTodayCountable);
  return {
    captured: countable.length,
    needsYou: needsYouItems.filter((item) => item.needsYou).length,
    filed: countable.filter(isFiled).length,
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

/** Five bars across the reader's day, each the count of countable messages in that day part. */
export function todayArrivalBars(
  todayItems: readonly ArchiveInboxItem[],
  count: number = TODAY_BAR_COUNT,
): number[] {
  const bars = Array.from({ length: Math.max(1, count) }, () => 0);
  for (const item of todayItems) {
    if (!isTodayCountable(item)) continue;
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

/**
 * Today's top sources, counted from the messages that arrived today.
 *
 * Texts group under one Texts card whatever the sender; every other source groups by its app key.
 * The card carries a bell when any of that source's messages today needs a person.
 */
export function todaySources(
  todayItems: readonly ArchiveInboxItem[],
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
  limit: number = TODAY_TOP_SOURCES,
): TodaySource[] {
  const byKey = new Map<string, TodaySource>();
  for (const item of todayItems) {
    if (!isTodayCountable(item)) continue;
    const identity = archiveAppIdentity(item, labels, smsPackage);
    const existing = byKey.get(identity.key);
    if (existing === undefined) {
      byKey.set(identity.key, {
        key: identity.key,
        name: identity.isSms ? "Texts" : identity.name,
        count: 1,
        needsYou: item.needsYou,
        identity,
      });
    } else {
      existing.count += 1;
      if (item.needsYou) existing.needsYou = true;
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
