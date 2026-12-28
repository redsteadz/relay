/**
 * Tells mounted archive readers that the permanent archive may have changed.
 *
 * A capture sync, a derivation pass, a quiet resolution, or a local remove/restore changes what the
 * inbox and its totals should show. Those run outside the inbox screen, so they announce completion
 * here rather than asking each screen to poll. Listeners are called synchronously and must not throw.
 */
export type ArchiveChangeScope = "newer" | "all";

type ArchiveChangeListener = (scope: ArchiveChangeScope) => void;

const listeners = new Set<ArchiveChangeListener>();

export function subscribeArchiveChanges(listener: ArchiveChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Announces a change. "newer" means new captures may have arrived so readers can fetch only rows
 * newer than the last one seen; "all" means rows already seen may have moved or been removed.
 */
export function notifyArchiveChanged(scope: ArchiveChangeScope = "newer"): void {
  for (const listener of [...listeners]) {
    try {
      listener(scope);
    } catch {
      // One reader failing to refresh must not stop the others from hearing the same signal.
    }
  }
}
