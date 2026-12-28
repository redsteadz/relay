/**
 * Legacy retention arithmetic, kept only as pure helpers for the old tests.
 *
 * Step 1 disabled automatic pruning entirely: `pruneLocalStore` is a no-op and only an explicit
 * action by the person deletes derived rows or captures. The constants remain so the historical
 * boundary tests stay readable while slices 2 and 3 finish moving reads to the permanent archive.
 */

/** Thirty days, matching `CAPTURE_CONTENT_MAX_AGE_MS`. */
export const LOCAL_STORE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Two thousand captures, matching `CAPTURE_CONTENT_MAX_ITEMS`. */
export const LOCAL_STORE_MAX_CAPTURES = 2000;

/** The minimum a retention pass needs to know about a capture to decide its fate. */
export type PrunableCapture = {
  /** ISO-8601, as stored. */
  capturedAt: string;
  sourceItemId: string;
};

export type PruneBounds = {
  maxAgeMs?: number;
  maxCaptures?: number;
};

/**
 * Which captures a retention pass should drop, oldest first.
 *
 * Age is applied before count, so a pass never evicts a capture that was inside the window in order
 * to make room for one that was already outside it.
 *
 * An unparseable `capturedAt` is dropped rather than kept. A row whose age cannot be established
 * cannot be shown to be inside the retention window, and keeping it would mean retaining source-derived
 * data for an unbounded time on the strength of a value the device failed to read.
 *
 * The order is total: capture time ascending, then `sourceItemId`. Two captures sharing a timestamp
 * therefore resolve the same way on every pass, so a full store does not evict a different row each
 * time it is swept.
 */
export function capturesToPrune(
  captures: readonly PrunableCapture[],
  now: number,
  bounds: PruneBounds = {},
): string[] {
  const maxAgeMs = bounds.maxAgeMs ?? LOCAL_STORE_MAX_AGE_MS;
  const maxCaptures = bounds.maxCaptures ?? LOCAL_STORE_MAX_CAPTURES;

  const doomed: string[] = [];
  const surviving: { at: number; id: string }[] = [];

  for (const capture of captures) {
    const at = Date.parse(capture.capturedAt);
    if (Number.isNaN(at) || at + maxAgeMs <= now) {
      doomed.push(capture.sourceItemId);
      continue;
    }
    surviving.push({ at, id: capture.sourceItemId });
  }

  const excess = surviving.length - maxCaptures;
  if (excess <= 0) return doomed;

  surviving.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
  for (const capture of surviving.slice(0, excess)) doomed.push(capture.id);
  return doomed;
}

/** Whether a capture is old enough that retention would drop it. Shares one definition of age. */
export function isLocalCaptureExpired(
  capturedAt: string,
  now: number,
  maxAgeMs = LOCAL_STORE_MAX_AGE_MS,
): boolean {
  const at = Date.parse(capturedAt);
  return Number.isNaN(at) || at + maxAgeMs <= now;
}
