/**
 * Unsaved category form text, kept while the person leaves the form and comes back.
 *
 * The draft is deliberately in-memory only: it is a navigation convenience, not saved data, and
 * must never make an abandoned edit look saved after the process ends. A successful save, archive
 * or delete clears it explicitly.
 */
export type CategoryDraft = {
  name: string;
  note: string;
};

export const NEW_CATEGORY_DRAFT_KEY = "new";

const drafts = new Map<string, CategoryDraft>();

export function categoryDraftKey(categoryId: string | undefined): string {
  return categoryId === undefined || categoryId.length === 0 ? NEW_CATEGORY_DRAFT_KEY : categoryId;
}

export function readCategoryDraft(key: string): CategoryDraft | undefined {
  const draft = drafts.get(key);
  return draft === undefined ? undefined : { ...draft };
}

export function writeCategoryDraft(key: string, draft: CategoryDraft): void {
  drafts.set(key, { ...draft });
}

export function clearCategoryDraft(key: string): void {
  drafts.delete(key);
}

/** Test-only reset so one test cannot leak an unsaved draft into the next. */
export function clearAllCategoryDrafts(): void {
  drafts.clear();
}
