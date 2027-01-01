import type {
  ArchiveAppTotal,
  ArchiveCategoryTotal,
  ArchiveInboxFilter,
  ArchiveInboxItem,
  ArchiveInboxList,
  ArchiveInboxQuery,
  ArchiveInboxTotals,
  ArchiveReason,
  ArchiveTotalsFilter,
} from "../api/archiveInbox";
import { formatCaptureTime } from "./inboxPresentation";

/** The four lists in the Bento inbox. Categories is a view, not an archive list kind. */
export type BentoInboxList = "all" | "needs-you" | "quiet" | "categories";
export type BentoArchiveList = Exclude<BentoInboxList, "categories">;

export const BENTO_LISTS: readonly { key: BentoInboxList; label: string }[] = [
  { key: "all", label: "All" },
  { key: "needs-you", label: "Needs you" },
  { key: "quiet", label: "Quiet" },
  { key: "categories", label: "Categories" },
];

export type BentoDatePreset = "any" | "today" | "week" | "month";

export const BENTO_DATE_PRESETS: readonly { key: BentoDatePreset; label: string }[] = [
  { key: "any", label: "Any time" },
  { key: "today", label: "Today" },
  { key: "week", label: "This week" },
  { key: "month", label: "This month" },
];

export type BentoFilterState = {
  applicationId?: string;
  sourceKind?: string;
  categoryId?: string;
  reason?: ArchiveReason;
  date?: BentoDatePreset;
};

export type BentoFilterKey = "app" | "category" | "date" | "reason";

export type BentoActiveFilter = { key: BentoFilterKey; label: string };

export function activeFilterCount(filter: BentoFilterState): number {
  let count = 0;
  if (filter.applicationId !== undefined || filter.sourceKind !== undefined) count += 1;
  if (filter.categoryId !== undefined) count += 1;
  if (filter.date !== undefined && filter.date !== "any") count += 1;
  if (filter.reason !== undefined) count += 1;
  return count;
}

export function activeFilterChips(
  filter: BentoFilterState,
  names: { appName?: string | undefined; categoryName?: string | undefined },
): BentoActiveFilter[] {
  const chips: BentoActiveFilter[] = [];
  if (filter.applicationId !== undefined || filter.sourceKind !== undefined) {
    chips.push({ key: "app", label: names.appName ?? "App" });
  }
  if (filter.categoryId !== undefined) {
    chips.push({ key: "category", label: names.categoryName ?? "Category" });
  }
  if (filter.date !== undefined && filter.date !== "any") {
    chips.push({
      key: "date",
      label: BENTO_DATE_PRESETS.find((preset) => preset.key === filter.date)?.label ?? "Date",
    });
  }
  if (filter.reason !== undefined) {
    chips.push({ key: "reason", label: reasonFilterLabel(filter.reason) });
  }
  return chips;
}

export function reasonFilterLabel(reason: ArchiveReason): string {
  return reason === "has-date" ? "Has a date" : "Relay is unsure";
}

/** Clears one active filter while leaving the others in place. */
export function removeActiveFilter(
  filter: BentoFilterState,
  key: BentoFilterKey,
): BentoFilterState {
  const next: BentoFilterState = { ...filter };
  if (key === "app") {
    delete next.applicationId;
    delete next.sourceKind;
  } else if (key === "category") {
    delete next.categoryId;
  } else if (key === "date") {
    delete next.date;
  } else {
    delete next.reason;
  }
  return next;
}

/**
 * Local calendar bounds for a date preset.
 *
 * `fromCapturedAt` is inclusive and `toCapturedAt` is exclusive, matching the archive filter's
 * contract. Week starts on Monday in the reader's own time zone; month starts on the first.
 */
export function dateRangeFor(
  preset: BentoDatePreset | undefined,
  now: Date,
): { fromCapturedAt?: number; toCapturedAt?: number } {
  if (preset === undefined || preset === "any") return {};
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  if (preset === "today") {
    return {
      fromCapturedAt: new Date(year, month, day).getTime(),
      toCapturedAt: new Date(year, month, day + 1).getTime(),
    };
  }
  if (preset === "week") {
    const mondayOffset = (now.getDay() + 6) % 7;
    const monday = new Date(year, month, day - mondayOffset);
    const nextMonday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7);
    return { fromCapturedAt: monday.getTime(), toCapturedAt: nextMonday.getTime() };
  }
  return {
    fromCapturedAt: new Date(year, month, 1).getTime(),
    toCapturedAt: new Date(year, month + 1, 1).getTime(),
  };
}

/** The filter sent to `listArchiveInbox`, with Reason applied only on the Needs you list. */
export function archiveFilterFor(
  list: BentoInboxList,
  filter: BentoFilterState,
  query: string,
  now: Date,
): ArchiveInboxFilter | undefined {
  const date = dateRangeFor(filter.date, now);
  const result: ArchiveInboxFilter = {
    ...(filter.applicationId === undefined ? {} : { applicationId: filter.applicationId }),
    ...(filter.sourceKind === undefined ? {} : { sourceKind: filter.sourceKind }),
    ...(filter.categoryId === undefined ? {} : { categoryId: filter.categoryId }),
    ...(list === "needs-you" && filter.reason !== undefined ? { reason: filter.reason } : {}),
    ...date,
  };
  const trimmed = query.trim();
  if (trimmed.length > 0) result.query = trimmed;
  return Object.keys(result).length === 0 ? undefined : result;
}

export function archiveQueryFor(
  list: BentoInboxList,
  filter: BentoFilterState,
  query: string,
  cursor: ArchiveInboxQuery["cursor"],
  now: Date,
  limit?: number,
): ArchiveInboxQuery {
  const archiveList: ArchiveInboxList = list === "categories" ? "all" : list;
  const archiveFilter = archiveFilterFor(list, filter, query, now);
  return {
    list: archiveList,
    cursor: cursor ?? null,
    ...(archiveFilter === undefined ? {} : { filter: archiveFilter }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/** App, source and date limits for whole-archive totals; Category and Reason are not totals scopes. */
export function archiveTotalsFilterFor(filter: BentoFilterState, now: Date): ArchiveTotalsFilter {
  const date = dateRangeFor(filter.date, now);
  return {
    ...(filter.applicationId === undefined ? {} : { applicationId: filter.applicationId }),
    ...(filter.sourceKind === undefined ? {} : { sourceKind: filter.sourceKind }),
    ...date,
  };
}

/** Categories search matches category names only, term by term. */
export function categoryNameMatchesQuery(name: string, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return true;
  const normalized = name.toLowerCase();
  return terms.every((term) => normalized.includes(term));
}

export function hasActiveSearchOrFilter(
  filter: BentoFilterState,
  query: string,
  list: BentoInboxList,
): boolean {
  if (query.trim().length > 0) return true;
  if (list === "categories") return activeFilterCount(filter) > 0;
  return activeFilterCount(filter) > 0;
}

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

function clock12(value: Date): string {
  const hours = value.getHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  const minutes = value.getMinutes();
  const suffix = hours < 12 ? "AM" : "PM";
  return minutes === 0
    ? `${String(hour12)} ${suffix}`
    : `${String(hour12)}:${String(minutes).padStart(2, "0")} ${suffix}`;
}

/**
 * The reason a row sits in Needs you, in a few words.
 *
 * Has a date names the deadline when Relay read one, with the day added when it is not today.
 * Unsure says what needs looking at rather than repeating a wall of review prose.
 */
export function needsYouReason(item: ArchiveInboxItem, now: Date): string {
  if (item.reason === "unsure") return "Date unclear";
  if (item.reason !== "has-date") return "";
  if (item.scheduledAt === null || item.scheduledAt === undefined) return "Has a date";
  const at = new Date(item.scheduledAt);
  if (Number.isNaN(at.getTime())) return "Has a date";
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  if (sameDay) return `Due ${clock12(at)}`;
  const day = `${String(at.getDate())} ${MONTHS[at.getMonth()] ?? ""}`;
  const date = at.getFullYear() === now.getFullYear() ? day : `${day} ${String(at.getFullYear())}`;
  return `Due ${date}, ${clock12(at)}`;
}

export function formatRowTime(capturedAt: number, now: Date): string {
  if (!Number.isFinite(capturedAt) || capturedAt <= 0) return "Unknown time";
  const time = formatCaptureTime(new Date(capturedAt).toISOString(), now);
  return time.length === 0 ? "Unknown time" : time;
}

const PACKAGE_ID = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i;

function isPackageId(value: string): boolean {
  return PACKAGE_ID.test(value);
}

export type BentoAppTone = "butter" | "mint" | "sky" | "lilac" | "rose" | "coral";

export type BentoCategoryTone = "butter" | "mint" | "sky" | "lilac" | "rose";

const CATEGORY_TONES: readonly BentoCategoryTone[] = ["butter", "mint", "sky", "lilac", "rose"];

function toneHash(seed: string): BentoCategoryTone {
  let hash = 0;
  for (const character of seed) hash = (hash * 31 + character.codePointAt(0)!) % 1_000_003;
  return CATEGORY_TONES[hash % CATEGORY_TONES.length] ?? "butter";
}

/** Approved category colours, kept consistent everywhere a category appears. */
export function categoryTone(
  category: { name: string; slug?: string | undefined } | null | undefined,
): BentoCategoryTone {
  if (category === null || category === undefined) return toneHash("other");
  const key = `${category.slug ?? ""} ${category.name}`.toLowerCase();
  if (key.includes("deliver")) return "butter";
  if (key.includes("promotion") || key.includes("offer")) return "mint";
  if (key.includes("transaction") || key.includes("money")) return "sky";
  if (key.includes("travel") || key.includes("trip")) return "lilac";
  if (key.includes("personal") || key.includes("communication") || key.includes("chat")) {
    return "rose";
  }
  return toneHash(key.trim() || category.name.toLowerCase());
}

export type BentoAppIdentity = {
  key: string;
  name: string;
  packageName: string | undefined;
  isSms: boolean;
  letter: string;
  tone: BentoAppTone | "neutral";
};

/**
 * How one archived message names and marks its app.
 *
 * Installed apps use the phone's own label and icon; Texts is named by its sender and uses the
 * phone's SMS app icon. An app that cannot be named or has no icon keeps its first letter on a
 * coloured tile, and an unknown source says "Unknown app" rather than showing a package id.
 */
export type ArchiveAppIdentityInput = {
  sourceKind: string;
  applicationId?: string | undefined;
  appLabel: string;
  sender?: string | undefined;
  category: ArchiveInboxItem["category"];
};

export function archiveAppIdentity(
  item: ArchiveAppIdentityInput,
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
): BentoAppIdentity {
  const isSms = item.sourceKind === "sms";
  const packageName = isSms ? smsPackage : item.applicationId;
  const packageLabel = packageName === undefined ? undefined : labels.get(packageName);
  const rawLabel = item.appLabel.trim();
  const named = rawLabel.length > 0 && !isPackageId(rawLabel) ? rawLabel : undefined;
  let name: string;
  if (isSms && item.sender !== undefined && item.sender.trim().length > 0) {
    name = item.sender.trim();
  } else if (named !== undefined) {
    name = named;
  } else if (packageLabel !== undefined) {
    name = packageLabel;
  } else if (item.sender !== undefined && item.sender.trim().length > 0) {
    name = item.sender.trim();
  } else {
    name = "Unknown app";
  }
  const tone: BentoAppTone | "neutral" =
    name === "Unknown app"
      ? "neutral"
      : item.category === null
        ? toneHash(packageName ?? name)
        : categoryTone(item.category);
  const letter =
    name === "Unknown app"
      ? "?"
      : ([...name].find((character) => /[a-z0-9]/i.test(character)) ?? "?").toUpperCase();
  return {
    key: isSms ? "sms" : (item.applicationId ?? `unknown:${name}`),
    name,
    packageName,
    isSms,
    letter,
    tone,
  };
}

export type BentoTagTone = "coral" | "mint" | "sky" | "neutral" | "butter" | "lilac" | "rose";

export type BentoRowTag = {
  icon: string;
  label: string;
  tone: BentoTagTone;
  key: string;
};

export type BentoRowView = {
  key: string;
  profileId: string;
  archiveId: string;
  app: BentoAppIdentity;
  /** The row heading: group name, sender, headline, then app name. */
  title: string;
  /** Who wrote a group chat message when the group name is the heading, or every author of a repeat group. */
  author?: string | undefined;
  message: string;
  time: string;
  tags: readonly BentoRowTag[];
  note?: string | undefined;
  eventId?: string | undefined;
  unreadable: boolean;
  skeleton: false;
  /** Copies represented by this row in the current list and filter; 1 for a single message. */
  repeatCount: number;
  /** Distinct real authors across a repeated group, newest first. */
  repeatAuthors?: readonly string[] | undefined;
  /** Opaque grouping key of the archive row, so a refreshed group can be followed. */
  repeatKey?: string | undefined;
};

function cleanRowLabel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || isPackageId(trimmed)) return undefined;
  return trimmed;
}

/**
 * The heading for one inbox row.
 *
 * The app name is never the first answer when the capture knows who or what the message is about:
 * a conversation or group name wins over the sender, who wins over the notification headline, and
 * the app name is the last fallback. A group chat keeps the group as its heading and carries the
 * author separately so the message still says who wrote it.
 */
export function archiveRowHeading(
  item: Pick<ArchiveInboxItem, "conversationTitle" | "sender" | "subject" | "derived">,
  appName: string,
): { title: string; author?: string | undefined } {
  const app = appName.trim().length > 0 ? appName.trim() : "Unknown app";
  const conversation = cleanRowLabel(item.conversationTitle);
  const sender = cleanRowLabel(item.sender);
  const headline = cleanRowLabel(item.subject) ?? cleanRowLabel(item.derived?.title);
  const title = conversation ?? sender ?? headline ?? app;
  const author =
    conversation !== undefined &&
    sender !== undefined &&
    sender.toLowerCase() !== conversation.toLowerCase()
      ? sender
      : undefined;
  return author === undefined ? { title } : { title, author };
}

function normalizedRowText(value: string): string {
  return value
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[.!?…]+$/u, "")
    .toLowerCase();
}

/**
 * True when the message body only repeats the heading, which happens when a notification carries
 * a headline and no separate text. The row shows the heading once instead of printing it twice.
 */
export function rowMessageDuplicatesTitle(title: string, message: string): boolean {
  const heading = normalizedRowText(title);
  return heading.length > 0 && heading === normalizedRowText(message);
}

/** Joins author names the way the row speaks them: "Linus and Grace", "Ada, Grace and Linus". */
export function formatAuthorList(authors: readonly string[]): string {
  const names = authors.map((name) => name.trim()).filter((name) => name.length > 0);
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0] ?? ""} and ${names[1] ?? ""}`;
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

/** The spoken name of one inbox row: app first, then who and what, then when and how it is filed. */
export function archiveRowAccessibilityLabel(row: BentoRowView): string {
  const tagsLabel = row.tags.map((tag) => tag.label).join(", ");
  const copiesLabel = row.repeatCount > 1 ? `${String(row.repeatCount)} copies` : "";
  const seen = new Set<string>();
  const parts = [
    row.app.name,
    row.title,
    row.author,
    row.message,
    copiesLabel,
    row.time,
    tagsLabel,
  ].filter((part): part is string => {
    if (part === undefined || part.length === 0) return false;
    const key = normalizedRowText(part) || part.trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return parts.reduce(
    (label, part) =>
      label.length === 0 ? part : `${label}${/[.!?…]$/u.test(label) ? " " : ". "}${part}`,
    "",
  );
}

export function presentArchiveRow(
  item: ArchiveInboxItem,
  options: { now: Date; labels: ReadonlyMap<string, string>; smsPackage?: string | undefined },
): BentoRowView {
  const app = archiveAppIdentity(item, options.labels, options.smsPackage);
  const heading = archiveRowHeading(item, app.name);
  const repeatCount = item.repeatCount !== undefined && item.repeatCount > 0 ? item.repeatCount : 1;
  const repeatAuthors = (item.repeatAuthors ?? [])
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && name.toLowerCase() !== "you");
  const author = repeatAuthors.length > 1 ? formatAuthorList(repeatAuthors) : heading.author;
  const tags: BentoRowTag[] = [];
  if (item.needsYou) {
    tags.push({ key: "needs-you", label: "Needs you", tone: "coral", icon: "bell-outline" });
    const reason = needsYouReason(item, options.now);
    if (reason.length > 0) {
      tags.push({
        key: "reason",
        label: reason,
        tone: "neutral",
        icon: item.reason === "unsure" ? "alert-outline" : "clock-outline",
      });
    }
  }
  if (item.quiet) {
    tags.push({ key: "quiet", label: "Quiet", tone: "mint", icon: "bell-off-outline" });
  }
  if (item.status === "unreadable") {
    tags.push({ key: "unreadable", label: "Unreadable", tone: "coral", icon: "alert-outline" });
  } else if (item.status === "incomplete") {
    tags.push({
      key: "incomplete",
      label: "Incomplete",
      tone: "neutral",
      icon: "information-outline",
    });
  } else if (item.status === "derived-only") {
    tags.push({
      key: "facts-only",
      label: "Facts only",
      tone: "neutral",
      icon: "information-outline",
    });
  } else if (item.status === "too-large") {
    tags.push({ key: "too-large", label: "Too large", tone: "neutral", icon: "arrow-expand" });
  } else if (item.status === "complete" && !item.needsYou && !item.quiet) {
    tags.push({ key: "filed", label: "Filed", tone: "sky", icon: "check" });
  }
  if (item.category !== null) {
    tags.push({
      key: "category",
      label: item.category.name,
      tone: categoryTone(item.category),
      icon: "folder-outline",
    });
  }

  let message: string;
  let note: string | undefined;
  if (item.status === "unreadable") {
    message = "Couldn't read this message.";
    note = "Saved. Relay tries again.";
  } else if (item.status === "derived-only") {
    message = "Original text wasn't saved";
    const facts = item.title.trim();
    if (facts.length > 0 && facts !== app.name && !isPackageId(facts)) {
      note = `Facts kept: ${facts}`;
    }
  } else if (item.status === "too-large") {
    message = "Saved, too large to display.";
  } else if (item.status === "incomplete") {
    message =
      item.preview?.trim() ||
      (item.title.trim().length > 0 && !isPackageId(item.title) ? item.title.trim() : "") ||
      "Unknown";
  } else {
    message =
      item.preview?.trim() ||
      (item.title.trim().length > 0 && !isPackageId(item.title) ? item.title.trim() : "") ||
      "No text saved";
  }

  const eventId = item.eventId ?? item.derived?.id ?? undefined;
  return {
    key: `${item.profileId}:${item.id}`,
    profileId: item.profileId,
    archiveId: item.id,
    app,
    title: heading.title,
    ...(author === undefined ? {} : { author }),
    message,
    time: formatRowTime(item.capturedAt, options.now),
    tags,
    ...(note === undefined ? {} : { note }),
    ...(eventId === undefined ? {} : { eventId }),
    unreadable: item.status === "unreadable",
    skeleton: false,
    repeatCount,
    ...(repeatAuthors.length === 0 ? {} : { repeatAuthors }),
    ...(item.repeatKey === undefined ? {} : { repeatKey: item.repeatKey }),
  };
}

export type BentoCategoryOption = { id: string; name: string; slug: string };

export type BentoCategorySummary = {
  key: string;
  id?: string | undefined;
  name: string;
  slug: string;
  count: number;
  subtitle: string;
  appNames: readonly string[];
  tone: BentoCategoryTone;
};

function categoryKey(category: { id?: string | undefined; slug: string }): string {
  return category.slug.length > 0 ? category.slug : (category.id ?? category.slug);
}

export function summariseBentoCategories(
  items: readonly ArchiveInboxItem[],
  known: readonly BentoCategoryOption[],
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
): BentoCategorySummary[] {
  const byKey = new Map<string, { id?: string; name: string; slug: string }>();
  for (const category of known) {
    byKey.set(categoryKey(category), {
      ...(category.id === "" ? {} : { id: category.id }),
      name: category.name,
      slug: category.slug,
    });
  }
  for (const item of items) {
    if (item.category === null) continue;
    const key = categoryKey(item.category);
    if (!byKey.has(key)) byKey.set(key, { ...item.category });
  }
  const summaries: BentoCategorySummary[] = [];
  for (const [key, category] of byKey) {
    const matching = items.filter(
      (item) =>
        item.category !== null &&
        (categoryKey(item.category) === key ||
          (category.id !== undefined && item.category.id === category.id)),
    );
    const appNames = [
      ...new Set(matching.map((item) => archiveAppIdentity(item, labels, smsPackage).name)),
    ];
    const count = matching.length;
    const from = appNames.length === 1 ? appNames[0] : undefined;
    const subtitle =
      count === 0
        ? "No messages yet"
        : from === undefined
          ? `${String(count)} ${count === 1 ? "message" : "messages"}`
          : `${String(count)} ${count === 1 ? "message" : "messages"} · from ${from}`;
    summaries.push({
      key,
      ...(category.id === undefined ? {} : { id: category.id }),
      name: category.name,
      slug: category.slug,
      count,
      appNames,
      subtitle,
      tone: categoryTone(category),
    });
  }
  return summaries.sort((left, right) => {
    if (right.count !== left.count) return right.count - left.count;
    return left.name.localeCompare(right.name);
  });
}

/** Categories list built from exact archive totals rather than only the loaded page. */
export function summariseBentoCategoriesFromTotals(
  totals: ArchiveInboxTotals,
  items: readonly ArchiveInboxItem[],
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
): BentoCategorySummary[] {
  const summaries: BentoCategorySummary[] = [];
  for (const category of totals.categories) {
    const matching = items.filter(
      (item) => item.category !== null && item.category.id === category.id,
    );
    const appNames = [
      ...new Set(matching.map((item) => archiveAppIdentity(item, labels, smsPackage).name)),
    ];
    const count = category.count;
    const from =
      count > 0 && matching.length === count && appNames.length === 1 ? appNames[0] : undefined;
    const subtitle =
      count === 0
        ? "No messages yet"
        : from === undefined
          ? `${String(count)} ${count === 1 ? "message" : "messages"}`
          : `${String(count)} ${count === 1 ? "message" : "messages"} · from ${from}`;
    summaries.push({
      key: categoryKey(category),
      id: category.id,
      name: category.name,
      slug: category.slug,
      count,
      appNames,
      subtitle,
      tone: categoryTone(category),
    });
  }
  // The archive totals already come in the saved category order (custom, archived custom, then
  // built-in), which is the order Manage categories sets and the Inbox Categories list keeps.
  return summaries;
}

export type BentoAppOption = {
  key: string;
  label: string;
  applicationId?: string | undefined;
  sourceKind?: string | undefined;
  packageName?: string | undefined;
  isSms: boolean;
  letter: string;
  tone: BentoAppTone | "neutral";
};

export function applicationOptionsFor(
  items: readonly ArchiveInboxItem[],
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
): BentoAppOption[] {
  const options = new Map<string, BentoAppOption>();
  for (const item of items) {
    if (item.status === "unreadable") continue;
    const app = archiveAppIdentity(item, labels, smsPackage);
    if (app.name === "Unknown app" || options.has(app.key)) continue;
    if (app.isSms) {
      const smsLabel =
        (smsPackage === undefined ? undefined : labels.get(smsPackage)) ?? "Messages";
      options.set("sms", {
        key: "sms",
        label: smsLabel,
        sourceKind: "sms",
        ...(smsPackage === undefined ? {} : { packageName: smsPackage }),
        isSms: true,
        letter: smsLabel.slice(0, 1).toUpperCase() || "?",
        tone: "lilac",
      });
      continue;
    }
    options.set(app.key, {
      key: app.key,
      label: app.name,
      ...(item.applicationId === undefined ? {} : { applicationId: item.applicationId }),
      ...(app.packageName === undefined ? {} : { packageName: app.packageName }),
      isSms: false,
      letter: app.letter,
      tone: app.tone,
    });
  }
  if (smsPackage !== undefined && !options.has("sms")) {
    const label = labels.get(smsPackage) ?? "Messages";
    options.set("sms", {
      key: "sms",
      label,
      sourceKind: "sms",
      packageName: smsPackage,
      isSms: true,
      letter: label.slice(0, 1).toUpperCase() || "?",
      tone: "lilac",
    });
  }
  return [...options.values()].sort((left, right) => left.label.localeCompare(right.label));
}

/**
 * Builds category options for the filter sheet, from categories on loaded rows and any local
 * category definitions the archive could name.
 */
export function categoryOptionsFor(
  items: readonly ArchiveInboxItem[],
  known: readonly BentoCategoryOption[],
): { id: string; label: string; slug: string }[] {
  const options = new Map<string, { id: string; label: string; slug: string }>();
  for (const category of known) {
    if (category.id.length === 0) continue;
    options.set(category.id, { id: category.id, label: category.name, slug: category.slug });
  }
  for (const item of items) {
    if (item.category === null) continue;
    if (!options.has(item.category.id)) {
      options.set(item.category.id, {
        id: item.category.id,
        label: item.category.name,
        slug: item.category.slug,
      });
    }
  }
  return [...options.values()].sort((left, right) => left.label.localeCompare(right.label));
}

function localDayForMerge(capturedAt: number): string {
  const value = new Date(capturedAt);
  return `${String(value.getFullYear())}-${String(value.getMonth())}-${String(value.getDate())}`;
}

function repeatGroupIdentity(item: ArchiveInboxItem): string | undefined {
  if (item.repeatKey === undefined || item.repeatKey.length === 0) return undefined;
  return `${item.repeatKey}\u0000${localDayForMerge(item.capturedAt)}`;
}

function combineRefreshedGroup(
  refreshed: ArchiveInboxItem,
  olderMatches: readonly ArchiveInboxItem[],
): ArchiveInboxItem {
  let count = refreshed.repeatCount ?? 1;
  let quietCount =
    refreshed.repeatQuietCount ?? (refreshed.quiet ? (refreshed.repeatCount ?? 1) : 0);
  let needsYouCount =
    refreshed.repeatNeedsYouCount ?? (refreshed.needsYou ? (refreshed.repeatCount ?? 1) : 0);
  const authors: string[] = [...(refreshed.repeatAuthors ?? [])];
  const addAuthor = (name: string | undefined) => {
    const value = name?.trim();
    if (value === undefined || value.length === 0 || value.toLowerCase() === "you") return;
    if (!authors.includes(value)) authors.push(value);
  };
  addAuthor(refreshed.sender);
  for (const older of olderMatches) {
    const olderCount = older.repeatCount ?? 1;
    count += olderCount;
    quietCount += older.repeatQuietCount ?? (older.quiet ? olderCount : 0);
    needsYouCount += older.repeatNeedsYouCount ?? (older.needsYou ? olderCount : 0);
    for (const author of older.repeatAuthors ?? []) addAuthor(author);
    addAuthor(older.sender);
  }
  return {
    ...refreshed,
    repeatCount: count,
    repeatQuietCount: quietCount,
    repeatNeedsYouCount: needsYouCount,
    quiet: count > 0 && quietCount === count,
    needsYou: needsYouCount > 0,
    reason: refreshed.reason ?? olderMatches[0]?.reason ?? null,
    ...(authors.length === 0 ? {} : { repeatAuthors: authors }),
  };
}

/**
 * Builds the loaded list after a refresh read rows from `fromCapturedAt` onward. The re-read rows
 * are authoritative for that range: newly matching rows appear in archive order, refreshed rows
 * replace what was on screen, and rows that no longer match are dropped. Loaded rows older than
 * `fromCapturedAt` were not re-read and stay below the re-read rows.
 *
 * A repeated group can straddle the refresh boundary: its new copy is re-read while older copies
 * stay loaded. Counts from the two ranges are combined under the same repeat key and local day so
 * the group updates in place instead of appearing twice or shrinking to the new copies alone.
 */
export function mergeRefreshedArchiveRows(
  current: readonly ArchiveInboxItem[],
  refreshed: readonly ArchiveInboxItem[],
  fromCapturedAt: number,
): ArchiveInboxItem[] {
  const older = current.filter((item) => item.capturedAt < fromCapturedAt);
  if (refreshed.length === 0 || older.length === 0) return [...refreshed, ...older];
  const olderByIdentity = new Map<string, ArchiveInboxItem[]>();
  const remainingOlder: ArchiveInboxItem[] = [];
  for (const item of older) {
    const identity = repeatGroupIdentity(item);
    if (identity === undefined) {
      remainingOlder.push(item);
      continue;
    }
    const matches = olderByIdentity.get(identity);
    if (matches === undefined) olderByIdentity.set(identity, [item]);
    else matches.push(item);
  }
  const combined = refreshed.map((item) => {
    const identity = repeatGroupIdentity(item);
    const matches = identity === undefined ? undefined : olderByIdentity.get(identity);
    if (matches === undefined) return item;
    olderByIdentity.delete(identity as string);
    return combineRefreshedGroup(item, matches);
  });
  for (const matches of olderByIdentity.values()) remainingOlder.push(...matches);
  return [...combined, ...remainingOlder];
}
/** Appends a page, dropping any row already present under the same profile and archive id. */
export function mergeArchiveRows(
  current: readonly ArchiveInboxItem[],
  incoming: readonly ArchiveInboxItem[],
): ArchiveInboxItem[] {
  if (current.length === 0) return [...incoming];
  const seen = new Set(current.map((item) => `${item.profileId}:${item.id}`));
  const merged = [...current];
  for (const item of incoming) {
    const key = `${item.profileId}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

export function sameArchiveItem(left: ArchiveInboxItem, right: ArchiveInboxItem): boolean {
  return left.profileId === right.profileId && left.id === right.id;
}

/**
 * Filter app choices from the whole-archive app list, with labels from the phone or a loaded row.
 *
 * Text messages share one choice named after the phone's SMS app. An app whose name is still unknown
 * is left out rather than showing a package identifier, matching how rows name unknown apps.
 */
export function applicationOptionsFromTotals(
  apps: readonly ArchiveAppTotal[],
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
  knownItems: readonly ArchiveInboxItem[] = [],
): BentoAppOption[] {
  const knownLabels = new Map<string, string>();
  const knownTones = new Map<string, BentoAppTone | "neutral">();
  const knownLetters = new Map<string, string>();
  for (const item of knownItems) {
    if (item.applicationId === undefined || knownLabels.has(item.applicationId)) continue;
    const identity = archiveAppIdentity(item, labels, smsPackage);
    if (identity.name === "Unknown app") continue;
    knownLabels.set(item.applicationId, identity.name);
    knownTones.set(item.applicationId, identity.tone);
    knownLetters.set(item.applicationId, identity.letter);
  }

  const options = new Map<string, BentoAppOption>();
  const addSms = () => {
    if (options.has("sms")) return;
    const label = (smsPackage === undefined ? undefined : labels.get(smsPackage)) ?? "Messages";
    options.set("sms", {
      key: "sms",
      label,
      sourceKind: "sms",
      ...(smsPackage === undefined ? {} : { packageName: smsPackage }),
      isSms: true,
      letter: label.slice(0, 1).toUpperCase() || "?",
      tone: "lilac",
    });
  };

  for (const app of apps) {
    if (app.sourceKind === "sms") {
      addSms();
      continue;
    }
    const applicationId = app.applicationId;
    if (applicationId === null || applicationId.length === 0) continue;
    const label = labels.get(applicationId) ?? knownLabels.get(applicationId);
    if (label === undefined || label.length === 0) continue;
    if (options.has(applicationId)) continue;
    const tone =
      knownTones.get(applicationId) ??
      (isPackageId(applicationId) ? toneHash(applicationId) : toneHash(label));
    const letter =
      knownLetters.get(applicationId) ??
      ([...label].find((character) => /[a-z0-9]/i.test(character)) ?? "?").toUpperCase();
    options.set(applicationId, {
      key: applicationId,
      label,
      applicationId,
      packageName: applicationId,
      isSms: false,
      letter,
      tone,
    });
  }
  if (smsPackage !== undefined) addSms();
  return [...options.values()].sort((left, right) => left.label.localeCompare(right.label));
}

/** Filter category choices from exact archive totals, including categories with no loaded rows. */
export function categoryOptionsFromTotals(
  categories: readonly ArchiveCategoryTotal[],
  knownItems: readonly ArchiveInboxItem[] = [],
): { id: string; label: string; slug: string }[] {
  const options = new Map<string, { id: string; label: string; slug: string }>();
  // Archived categories keep their messages but are no longer a filter choice, including when
  // one is still attached to a loaded message.
  const archived = categories.filter((category) => category.archived === true);
  const archivedIds = new Set(archived.map((category) => category.id));
  const archivedSlugs = new Set(archived.map((category) => category.slug));
  for (const category of categories) {
    if (category.id.length === 0) continue;
    if (category.archived === true) continue;
    options.set(category.id, { id: category.id, label: category.name, slug: category.slug });
  }
  for (const item of knownItems) {
    if (item.category === null) continue;
    if (archivedIds.has(item.category.id) || archivedSlugs.has(item.category.slug)) continue;
    if (!options.has(item.category.id)) {
      options.set(item.category.id, {
        id: item.category.id,
        label: item.category.name,
        slug: item.category.slug,
      });
    }
  }
  return [...options.values()];
}
