/**
 * Deriving every capture the archive holds into the local store.
 *
 * The archive is the source of truth and is readable across every account on the phone and with no
 * account at all, so derivation no longer depends on the upload queue, a session, or a fifty-row
 * pass limit. Pages are walked newest first; each capture is derived under its own profile id.
 *
 * The pass is advisory. It reports what it did and never throws into its caller, because a capture
 * that stays underived is derived on the next pass, and failing the caller would stop work that
 * does not depend on derivation.
 */

import { ingressEnvelopeSchema } from "@relay/contracts";
import { SOURCE_EVENT_EXTRACTOR_VERSION, SOURCE_FACT_NORMALIZER_VERSION } from "@relay/domain";

import RelayDeviceIngress, { type ArchiveCursor } from "../modules/relay-device-ingress";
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
};

const EMPTY_PASS: DerivationPassResult = { derived: 0, notDerivable: 0, skipped: 0 };
const ARCHIVE_DERIVATION_BATCH = 200;

let runningPass: Promise<DerivationPassResult> | undefined;

async function runDerivationPass(): Promise<DerivationPassResult> {
  if (!localStoreSupported()) return EMPTY_PASS;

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
      const page = await RelayDeviceIngress.getArchiveEnvelopePage(
        cursor,
        ARCHIVE_DERIVATION_BATCH,
      );
      for (const entry of page.items) {
        if (entry.envelopeJson === undefined) continue;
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
        await persistDerivedCapture(store, entry.profileId, envelope, derivation.derived);
        already.add(entry.id);
        result.derived += 1;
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

    return result;
  } catch (error: unknown) {
    // Counts only. No envelope id, no capture content, no SQL reaches the log.
    logMobileError("background.capture_derivation_failed", error, {
      code: "CAPTURE_DERIVATION_FAILED",
      integration: "relay-device-ingress",
      operation: "deriveArchivedCaptures",
    });
    return EMPTY_PASS;
  }
}

/**
 * Derives every archived capture across every profile that is not yet derived at the current
 * versions. Concurrent callers share one in-flight pass rather than deriving the same rows twice.
 */
export function deriveArchivedCaptures(): Promise<DerivationPassResult> {
  if (runningPass !== undefined) return runningPass;
  runningPass = runDerivationPass().finally(() => {
    runningPass = undefined;
  });
  return runningPass;
}
