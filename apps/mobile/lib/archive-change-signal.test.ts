import { describe, expect, it } from "vitest";

import {
  notifyArchiveChanged,
  subscribeArchiveChanges,
  type ArchiveChange,
} from "./archive-change-signal";

describe("archive change signal", () => {
  it("announces untagged changes as full, newer captures, full changes and a re-read boundary", () => {
    const changes: ArchiveChange[] = [];
    const unsubscribe = subscribeArchiveChanges((change) => changes.push(change));
    try {
      notifyArchiveChanged();
      notifyArchiveChanged("newer");
      notifyArchiveChanged("all");
      notifyArchiveChanged({ scope: "newer", fromCapturedAt: 123 });
    } finally {
      unsubscribe();
    }
    expect(changes).toEqual([
      { scope: "all" },
      { scope: "newer" },
      { scope: "all" },
      { scope: "newer", fromCapturedAt: 123 },
    ]);
  });
});
