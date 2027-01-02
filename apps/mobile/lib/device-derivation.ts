/**
 * Deriving every capture the archive holds into the local store.
 *
 * The archive is the source of truth and is readable across every account on the phone and with no
 * account at all, so derivation no longer depends on the upload queue or a session. Pages are
 * walked newest first; each capture is derived under its own profile id.
 *
 * Metadata pages are read without decrypting anything. Rows already derived at the current
 * normalizer and extractor versions are skipped before an envelope is asked for, so a sync with
 * nothing new does no decryption at all.
 *
 * The pass is advisory. It reports what it did and never throws into its caller, because a capture
 * that stays underived is derived on the next pass, and failing the caller would stop work that
 * does not depend on derivation.
 */

import { ingressEnvelopeSchema } from "@relay/contracts";
import { SOURCE_EVENT_EXTRACTOR_VERSION, SOURCE_FACT_NORMALIZER_VERSION } from "@relay/domain";

import RelayDeviceIngress, {
  type ArchiveCursor,
  type ArchiveMetadataItem,
} from "../modules/relay-device-ingress";
import { notifyArchiveChanged } from "./archive-change-signal";
import { deriveCapture } from "./capture-derivation";
import {
  derivedCaptureIds,
  localStoreSupported,
  openLocalStore,
  persistDerivedCapture,
  type LocalStore,
} from "./local-store";
import { logMobileError } from "./observability";

export type DerivationPassResult = {
  /** Captures whose facts and event were written. */
  derived: number;
  /** Captures that yielded no facts or had an invalid envelope, so nothing was written. */
  notDerivable: number;
  /** Captures already derived at the current normalizer and extractor versions. */
  skipped: number;
  /**
   * Oldest capture whose facts or event this pass wrote, so readers can re-read from there and
   * replace rows they listed before sorting finished.
   */
  oldestDerivedCapturedAt?: number;
};

const EMPTY_PASS: DerivationPassResult = { derived: 0, notDerivable: 0, skipped: 0 };
const ARCHIVE_DERIVATION_BATCH = 200;

export type DeriveArchivedCapturesOptions = {
  /**
   * Background wakes stop at the first metadata page whose rows are all already derived, instead of
   * walking the whole archive. The full walk stays on app open to catch older rows a version bump
   * or a previous failure left behind.
   */
  stopAtFirstUnchangedPage?: boolean;
};

type DerivationRequest = { fullWalk: boolean };
let runningPass: Promise<DerivationPassResult> | undefined;
let queuedPass: DerivationRequest | undefined;

function combinePassResults(
  total: DerivationPassResult,
  next: DerivationPassResult,
): DerivationPassResult {
  const oldestDerivedCapturedAt =
    total.oldestDerivedCapturedAt === undefined
      ? next.oldestDerivedCapturedAt
      : next.oldestDerivedCapturedAt === undefined
        ? total.oldestDerivedCapturedAt
        : Math.min(total.oldestDerivedCapturedAt, next.oldestDerivedCapturedAt);
  return {
    derived: total.derived + next.derived,
    notDerivable: total.notDerivable + next.notDerivable,
    skipped: total.skipped + next.skipped,
    ...(oldestDerivedCapturedAt === undefined ? {} : { oldestDerivedCapturedAt }),
  };
}

async function runDerivationPass(
  options: { stopAtFirstUnchangedPage?: boolean } = {},
): Promise<DerivationPassResult> {
  if (!localStoreSupported()) return EMPTY_PASS;

  let oldestDerivedCapturedAt: number | undefined;
  try {
    let database: LocalStore | undefined;
    const openDatabase = async (): Promise<LocalStore> => {
      database ??= await openLocalStore();
      return database;
    };
    const alreadyByProfile = new Map<string, Set<string>>();
    const result: DerivationPassResult = { ...EMPTY_PASS };
    let cursor: ArchiveCursor | null = null;

    while (true) {
      const page = await RelayDeviceIngress.getArchiveMetadataPage(
        cursor,
        ARCHIVE_DERIVATION_BATCH,
      );
      const pending: ArchiveMetadataItem[] = [];
      for (const entry of page.items) {
        // Rows with no readable envelope never need a local-store open or a decrypt.
        if (entry.status === "derived-only" || entry.status === "too-large") continue;
        const store = await openDatabase();
        let already = alreadyByProfile.get(entry.profileId);
        if (already === undefined) {
          already = await derivedCaptureIds(
            store,
            entry.profileId,
            SOURCE_FACT_NORMALIZER_VERSION,
            SOURCE_EVENT_EXTRACTOR_VERSION,
          );
          alreadyByProfile.set(entry.profileId, already);
        }
        if (already.has(entry.id)) {
          result.skipped += 1;
          continue;
        }
        pending.push(entry);
      }

      // A background wake only pays for what arrived: every row on this page was already derived,
      // so older pages are left for the full walk on app open.
      if (options.stopAtFirstUnchangedPage === true && pending.length === 0) break;

      // Only rows not already derived at the current versions are decrypted.
      const envelopes =
        pending.length === 0
          ? []
          : await RelayDeviceIngress.getArchiveEnvelopes(
              pending.map((entry) => ({ id: entry.id, profileId: entry.profileId })),
            );
      const envelopeByKey = new Map(
        envelopes.map((entry) => [`${entry.profileId}\u0000${entry.id}`, entry]),
      );
      for (const candidate of pending) {
        const entry = envelopeByKey.get(`${candidate.profileId}\u0000${candidate.id}`);
        if (entry?.envelopeJson === undefined) continue;
        let envelope;
        try {
          envelope = ingressEnvelopeSchema.parse(JSON.parse(entry.envelopeJson));
        } catch {
          result.notDerivable += 1;
          continue;
        }
        const derivation = await deriveCapture(envelope);
        if (derivation.status === "not-derivable") {
          result.notDerivable += 1;
          continue;
        }
        const store = await openDatabase();
        await persistDerivedCapture(store, candidate.profileId, envelope, derivation.derived);
        alreadyByProfile.get(candidate.profileId)?.add(candidate.id);
        result.derived += 1;
        if (
          oldestDerivedCapturedAt === undefined ||
          candidate.capturedAt < oldestDerivedCapturedAt
        ) {
          oldestDerivedCapturedAt = candidate.capturedAt;
        }
      }

      if (
        cursor !== null &&
        page.nextCursor !== null &&
        page.nextCursor.beforeCapturedAt === cursor.beforeCapturedAt &&
        page.nextCursor.beforeProfileId === cursor.beforeProfileId &&
        page.nextCursor.beforeId === cursor.beforeId
      ) {
        // Defensive: a cursor that does not advance must not trap the pass in a loop.
        break;
      }
      if (page.nextCursor === null || !page.hasMore) break;
      cursor = page.nextCursor;
    }

    return oldestDerivedCapturedAt === undefined ? result : { ...result, oldestDerivedCapturedAt };
  } catch (error: unknown) {
    // Counts only. No envelope id, no capture content, no SQL reaches the log.
    logMobileError("background.capture_derivation_failed", error, {
      code: "CAPTURE_DERIVATION_FAILED",
      integration: "relay-device-ingress",
      operation: "deriveArchivedCaptures",
    });
    return oldestDerivedCapturedAt === undefined
      ? EMPTY_PASS
      : { ...EMPTY_PASS, oldestDerivedCapturedAt };
  }
}

/**
 * Derives every archived capture across every profile that is not yet derived at the current
 * versions. Concurrent callers share an in-flight pass and ask for one follow-up pass, and their
 * returned promise resolves only after that follow-up, so a task awaiting this does not report done
 * while a capture saved during the first pass is still underived.
 */
export function deriveArchivedCaptures(
  options: DeriveArchivedCapturesOptions = {},
): Promise<DerivationPassResult> {
  const request: DerivationRequest = { fullWalk: options.stopAtFirstUnchangedPage !== true };
  if (runningPass !== undefined) {
    queuedPass =
      queuedPass === undefined ? request : { fullWalk: queuedPass.fullWalk || request.fullWalk };
    return runningPass;
  }
  const run = async (): Promise<DerivationPassResult> => {
    let nextRequest: DerivationRequest | undefined = request;
    let combined: DerivationPassResult = { ...EMPTY_PASS };
    try {
      while (nextRequest !== undefined) {
        const result = await runDerivationPass({
          stopAtFirstUnchangedPage: !nextRequest.fullWalk,
        });
        if (result.oldestDerivedCapturedAt !== undefined) {
          notifyArchiveChanged({
            scope: "newer",
            fromCapturedAt: result.oldestDerivedCapturedAt,
          });
        }
        combined = combinePassResults(combined, result);
        nextRequest = queuedPass;
        queuedPass = undefined;
      }
      return combined;
    } finally {
      runningPass = undefined;
      queuedPass = undefined;
    }
  };
  runningPass = run();
  return runningPass;
}
