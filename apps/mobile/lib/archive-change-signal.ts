/**
 * Tells mounted archive readers that the permanent archive may have changed.
 *
 * A capture sync, a derivation pass, a quiet resolution, or a local remove/restore changes what the
 * inbox and its totals should show. Those run outside the inbox screen, so they announce completion
 * here rather than asking each screen to poll. Listeners are called synchronously and must not throw.
 */
export type ArchiveChangeScope = "newer" | "all";

export type ArchiveChange = {
  scope: ArchiveChangeScope;
  /**
   * Oldest capture whose stored details may have changed. A "newer" reader re-reads from here and
   * replaces rows it already has instead of only adding rows newer than its refresh boundary.
   */
  fromCapturedAt?: number;
};

export type ArchiveChangeInput = ArchiveChangeScope | ArchiveChange;

type ArchiveChangeListener = (change: ArchiveChange) => void;

const listeners = new Set<ArchiveChangeListener>();

export function subscribeArchiveChanges(listener: ArchiveChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function normalizeChange(change: ArchiveChangeInput): ArchiveChange {
  if (typeof change === "string") return { scope: change };
  return change;
}

/**
 * Announces a change. "newer" means new captures may have arrived so readers can fetch only rows
 * newer than the last one seen (optionally from a capture time when older rows were re-sorted);
 * "all" means rows already seen may have moved or been removed.
 */
export function notifyArchiveChanged(change: ArchiveChangeInput): void {
  const normalized = normalizeChange(change);
  for (const listener of [...listeners]) {
    try {
      listener(normalized);
    } catch {
      // One reader failing to refresh must not stop the others from hearing the same signal.
    }
  }
}
