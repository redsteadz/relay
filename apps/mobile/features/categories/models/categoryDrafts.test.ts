import { beforeEach, describe, expect, it } from "vitest";

import {
  categoryDraftKey,
  clearAllCategoryDrafts,
  clearCategoryDraft,
  NEW_CATEGORY_DRAFT_KEY,
  readCategoryDraft,
  writeCategoryDraft,
} from "./categoryDrafts";

beforeEach(() => {
  clearAllCategoryDrafts();
});

describe("category drafts", () => {
  it("keeps the New form's text and an edit form's text apart", () => {
    expect(categoryDraftKey(undefined)).toBe(NEW_CATEGORY_DRAFT_KEY);
    expect(categoryDraftKey("cat-1")).toBe("cat-1");

    writeCategoryDraft(NEW_CATEGORY_DRAFT_KEY, { name: "School", note: "Term dates" });
    writeCategoryDraft("cat-1", { name: "Weekend Trip", note: "Bookings" });

    expect(readCategoryDraft(NEW_CATEGORY_DRAFT_KEY)).toEqual({
      name: "School",
      note: "Term dates",
    });
    expect(readCategoryDraft("cat-1")).toEqual({ name: "Weekend Trip", note: "Bookings" });
    expect(readCategoryDraft("missing")).toBeUndefined();
  });

  it("returns a copy so a caller cannot edit stored text in place", () => {
    writeCategoryDraft("cat-1", { name: "Bills", note: "Monthly" });
    const draft = readCategoryDraft("cat-1");
    if (draft !== undefined) draft.name = "Changed";
    expect(readCategoryDraft("cat-1")?.name).toBe("Bills");
  });

  it("clears only the saved category and leaves other drafts intact", () => {
    writeCategoryDraft("cat-1", { name: "Bills", note: "Monthly" });
    writeCategoryDraft("cat-2", { name: "Family", note: "" });

    clearCategoryDraft("cat-1");

    expect(readCategoryDraft("cat-1")).toBeUndefined();
    expect(readCategoryDraft("cat-2")).toEqual({ name: "Family", note: "" });
  });
});
