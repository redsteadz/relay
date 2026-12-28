/**
 * Tells mounted archive readers that the permanent archive may have changed.
 *
 * A capture sync, a derivation pass, a quiet resolution, or a local remove/restore changes what the
 * inbox and its totals should show. Those run outside the inbox screen, so they announce completion
 * here rather than asking each screen to poll. Listeners are called synchronously and must not throw.
 */
type ArchiveChangeListener = () => void;

const listeners = new Set<ArchiveChangeListener>();

export function subscribeArchiveChanges(listener: ArchiveChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyArchiveChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // One reader failing to refresh must not stop the others from hearing the same signal.
    }
  }
}
