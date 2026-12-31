import type { ArchiveInboxItem } from "../api/archiveInbox";
import {
  needsYouReason,
  rowMessageDuplicatesTitle,
  type BentoRowView,
} from "./archiveInboxPresentation";

/**
 * What one archived message says on the message screen.
 *
 * The row only carries a short preview, so the screen prefers the saved body, which the archive
 * read keeps whole. Damaged rows (unreadable, too large, derived-only) have no body to show and
 * keep the row's honest placeholder instead. A headline-only capture whose heading is already the
 * message is marked as a duplicate so the screen does not print it twice.
 */
export type ArchiveDetailMessage = {
  text: string;
  note?: string | undefined;
  duplicate: boolean;
};

export function archiveDetailMessage(
  item: ArchiveInboxItem,
  row: BentoRowView,
): ArchiveDetailMessage {
  const body = item.body?.trim();
  const showBody =
    (item.status === "complete" || item.status === "incomplete") &&
    body !== undefined &&
    body.length > 0;
  const text = showBody ? body : row.message;
  return {
    text,
    ...(row.note === undefined ? {} : { note: row.note }),
    duplicate: rowMessageDuplicatesTitle(row.title, text),
  };
}

const PACKAGE_ID = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i;

/** The app named beside the sender: texts use the phone's SMS app name, not the sender again. */
export function archiveDetailAppName(
  row: BentoRowView,
  labels: ReadonlyMap<string, string>,
  smsPackage: string | undefined,
): string {
  if (!row.app.isSms) return row.app.name;
  const label = smsPackage === undefined ? undefined : labels.get(smsPackage)?.trim();
  return label !== undefined && label.length > 0 && !PACKAGE_ID.test(label) ? label : "Texts";
}

function normalizedText(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

/**
 * The muted line under a message heading: author, app and time, in that order.
 *
 * Any part that would only repeat the heading (or an earlier part) is left out, so a text from
 * Sam reads "Texts · 09:40" rather than "Sam · Sam · 09:40", and a headline that is also the app
 * name does not appear twice.
 */
export function archiveDetailSubtitle(row: BentoRowView, appName: string): string {
  const seen = new Set<string>();
  const heading = normalizedText(row.title).replace(/[.!?…]+$/u, "");
  if (heading.length > 0) seen.add(heading);
  const parts: string[] = [];
  for (const candidate of [row.author, appName, row.time]) {
    if (candidate === undefined) continue;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    const key = normalizedText(trimmed).replace(/[.!?…]+$/u, "");
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(trimmed);
  }
  return parts.join(" · ");
}

export type ArchiveWhyLine = { key: string; label: string; text: string };

const DETERMINISTIC_NOTE = "Relay matched the fields a rule names and nothing left this account.";
const MANUAL_NOTE = "You filed this yourself. No rule and no model decided it.";
const SEMANTIC_NOTE =
  "No deterministic rule matched, so allowlisted fields were sent to your configured model. The raw body was not among them.";
const UNKNOWN_METHOD_NOTE =
  "Relay recorded this filing method but cannot describe it in this build.";

/**
 * What "Why Relay did this" says, built only from the record: category, quiet, needs-you and how
 * the filing was made. Nothing here infers a rule name Relay does not hold.
 */
export function archiveWhyLines(item: ArchiveInboxItem, now: Date): ArchiveWhyLine[] {
  const lines: ArchiveWhyLine[] = [];
  if (item.category === null) {
    lines.push({ key: "category", label: "Category", text: "Not filed yet" });
  } else {
    lines.push({ key: "category", label: "Category", text: item.category.name });
  }
  if (item.quiet) {
    lines.push({
      key: "quiet",
      label: "Quiet",
      text: "A rule you turned on cleared this notification.",
    });
  }
  if (item.needsYou) {
    const reason = needsYouReason(item, now);
    if (reason.length > 0) {
      lines.push({ key: "needs-you", label: "Needs you", text: reason });
    }
  }
  for (const [index, review] of item.reviewReasons.entries()) {
    const text = review.trim();
    if (text.length > 0) {
      lines.push({ key: `unsure-${String(index)}`, label: "Unsure", text });
    }
  }
  const filing = item.derived?.category;
  const method = filing?.method;
  if (method === "deterministic") {
    lines.push({
      key: "method",
      label: filing?.origin === "device" ? "On this phone" : "No model was asked",
      text: DETERMINISTIC_NOTE,
    });
  } else if (method === "manual") {
    lines.push({ key: "method", label: "Set by you", text: MANUAL_NOTE });
  } else if (method === "semantic") {
    lines.push({ key: "method", label: "Sent to a model", text: SEMANTIC_NOTE });
  } else if (method !== undefined) {
    lines.push({ key: "method", label: "Filing", text: UNKNOWN_METHOD_NOTE });
  }
  return lines;
}

/** True when the why card should offer the field-disclosure list for a semantic filing. */
export function archiveWhyDiscloses(item: ArchiveInboxItem): boolean {
  return item.derived?.category?.method === "semantic";
}

export type OpenAppFailureReason =
  | "unsupported-source"
  | "missing-app"
  | "no-launch-screen"
  | "launch-failed"
  | "unsupported-platform";

/** A short plain-language line for an "Open app" press that could not open anything. */
export function openAppFailureMessage(reason: OpenAppFailureReason): string {
  switch (reason) {
    case "missing-app":
      return "That app isn't installed on this phone. Relay can't open it.";
    case "no-launch-screen":
      return "That app has no screen Relay can open.";
    case "unsupported-platform":
      return "This phone can't open apps from Relay.";
    case "unsupported-source":
      return "Relay can't open this kind of message in an app.";
    case "launch-failed":
    default:
      return "Relay couldn't open that app. Try again.";
  }
}
