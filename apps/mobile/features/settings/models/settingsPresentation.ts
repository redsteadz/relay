const STORAGE_UNITS = ["KB", "MB", "GB", "TB"] as const;

/**
 * A storage amount in the largest unit that reads as a whole number.
 *
 * Values under ten keep one decimal so "1.4 GB" does not collapse to "1 GB"; anything larger is
 * rounded, because the difference between 419 MB and 420 MB does not change a decision.
 */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < STORAGE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${String(rounded)} ${STORAGE_UNITS[unitIndex]}`;
}

/** The one line under the free-space number: how much of the phone Relay is using. */
export function relayUsageLine(relayBytes: number): string {
  return relayBytes > 0
    ? `${formatStorageBytes(relayBytes)} used by Relay`
    : "Nothing saved by Relay yet";
}

/** The phrase that unlocks Delete all data on this phone. */
export const DELETE_ALL_PHRASE = "DELETE";

export function canConfirmDeleteAll(phrase: string): boolean {
  return phrase.trim() === DELETE_ALL_PHRASE;
}
