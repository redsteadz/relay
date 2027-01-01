/**
 * Recent archived messages from the apps chosen in the rule builder.
 *
 * The builder shows real messages from the phone so a sentence can be checked against what
 * actually arrives. This read stays entirely local: it pages the archive through the inbox read
 * with an app filter, decrypts only matching rows, and never calls a model or provider. Nothing is
 * disclosed until a person taps Try and the evaluator runs on the chosen messages.
 */

import { filterItem } from "@relay/domain";

import { listArchiveInbox, type ArchiveInboxItem } from "@/features/inbox/api/archiveInbox";
import type { ArchiveCursor } from "@/modules/relay-device-ingress";

import type { PreviewItem } from "../models/filterPresentation";

/** How many recent messages the builder shows by default. */
export const RULE_MESSAGE_LIMIT = 6;
/**
 * How far back through the archive one lookup may look for the chosen apps.
 *
 * The inbox scan checks up to 200 archived rows per call, so the loop runs at most five pages by
 * default. An app with no messages in that recent stretch shows no sample rather than walking a
 * whole archive on every selection.
 */
export const RULE_MESSAGE_SCAN_LIMIT = 1_000;
const ARCHIVE_SCAN_BATCH = 200;
const RULE_MESSAGE_MAX_LIMIT = 50;

/**
 * One real archived message offered to the rule builder.
 *
 * `item` is the exact record `evaluateFilterPlan` and `minimizeSemanticDisclosure` read, built with
 * the same `filterItem` constructor the device filing path uses. `id` is the preview identity
 * (profile and archive id together); `archiveId` and `profileId` keep the archive row addressable.
 */
export type RulePreviewMessage = PreviewItem & {
  archiveId: string;
  profileId: string;
  capturedAt: number;
  sourceKind: string;
  applicationId?: string;
  appLabel: string;
  title: string;
  preview?: string;
  sender?: string;
  subject?: string;
  body?: string;
};

export type RuleMessageLookupOptions = {
  limit?: number;
  /** Upper bound on archived rows examined, rounded up to the inbox scan batch. */
  scanLimit?: number;
};

function previewItemFor(message: ArchiveInboxItem): Record<string, unknown> {
  return filterItem({
    ...(message.category?.slug === undefined ? {} : { category: message.category.slug }),
    source: {
      kind: message.sourceKind.length === 0 ? "unknown" : message.sourceKind,
      ...(message.applicationId === undefined ? {} : { applicationId: message.applicationId }),
    },
    ...(message.sender === undefined ? {} : { sender: message.sender }),
    ...(message.subject === undefined ? {} : { subject: message.subject }),
    ...(message.body === undefined ? {} : { body: message.body }),
  });
}

function isPreviewable(message: ArchiveInboxItem): boolean {
  if (message.status !== "complete" && message.status !== "incomplete") return false;
  return (
    message.sender !== undefined || message.subject !== undefined || message.body !== undefined
  );
}

function previewMessageFromArchive(message: ArchiveInboxItem): RulePreviewMessage {
  return {
    appLabel: message.appLabel,
    archiveId: message.id,
    capturedAt: message.capturedAt,
    id: `${message.profileId}:${message.id}`,
    item: previewItemFor(message),
    label: message.title,
    profileId: message.profileId,
    sourceKind: message.sourceKind,
    synthetic: false,
    title: message.title,
    ...(message.applicationId === undefined ? {} : { applicationId: message.applicationId }),
    ...(message.body === undefined ? {} : { body: message.body }),
    ...(message.preview === undefined ? {} : { preview: message.preview }),
    ...(message.sender === undefined ? {} : { sender: message.sender }),
    ...(message.subject === undefined ? {} : { subject: message.subject }),
  };
}

function sameCursor(left: ArchiveCursor, right: ArchiveCursor): boolean {
  return (
    left.beforeCapturedAt === right.beforeCapturedAt &&
    left.beforeProfileId === right.beforeProfileId &&
    left.beforeId === right.beforeId
  );
}

/**
 * The newest readable archived messages whose notification package is one of the chosen apps.
 *
 * Pages continue until `limit` messages are collected, the archive ends, or the scan bound is
 * reached. Rows with no readable text (unreadable, too large, derived-only) are skipped and do not
 * count toward the limit. A failed archive read rejects so the screen can offer Retry instead of
 * showing an empty list as if there were no messages.
 */
export async function listRecentMessagesForApps(
  applicationIds: readonly string[],
  options: RuleMessageLookupOptions = {},
): Promise<RulePreviewMessage[]> {
  const apps = [...new Set(applicationIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  if (apps.length === 0) return [];

  const requested = Math.trunc(options.limit ?? RULE_MESSAGE_LIMIT);
  const limit = Math.min(Math.max(requested, 1), RULE_MESSAGE_MAX_LIMIT);
  const requestedScan = Math.trunc(options.scanLimit ?? RULE_MESSAGE_SCAN_LIMIT);
  const scanLimit = Math.max(requestedScan, 0);
  if (scanLimit === 0) return [];
  const maxPages = Math.max(1, Math.ceil(scanLimit / ARCHIVE_SCAN_BATCH));

  const messages: RulePreviewMessage[] = [];
  let cursor: ArchiveCursor | null = null;
  for (let pageIndex = 0; pageIndex < maxPages && messages.length < limit; pageIndex += 1) {
    const page = await listArchiveInbox({
      cursor,
      filter: { applicationIds: apps },
      limit: limit - messages.length,
      list: "all",
      visibility: "visible",
    });
    for (const message of page.items) {
      if (!isPreviewable(message)) continue;
      messages.push(previewMessageFromArchive(message));
      if (messages.length >= limit) break;
    }
    if (!page.hasMore || page.nextCursor === null) break;
    if (cursor !== null && sameCursor(cursor, page.nextCursor)) break;
    cursor = page.nextCursor;
  }
  return messages;
}
