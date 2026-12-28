import { describe, expect, it } from "vitest";

import { notifyArchiveChanged, subscribeArchiveChanges } from "./archive-change-signal";

describe("archive change signal", () => {
  it("announces newer captures by default and all-change scopes when asked", () => {
    const scopes: string[] = [];
    const unsubscribe = subscribeArchiveChanges((scope) => scopes.push(scope));
    try {
      notifyArchiveChanged();
      notifyArchiveChanged("all");
    } finally {
      unsubscribe();
    }
    expect(scopes).toEqual(["newer", "all"]);
  });
});
