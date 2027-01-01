import type { Category } from "@relay/contracts";

import { CategoryError } from "@/lib/categories";

export type CategoryManagementPhase = "loading" | "error" | "empty" | "ready";

export type CategoryAction = "archive" | "delete" | "move" | "restore" | "save";

type CategoryCountTotal = {
  count: number;
  id: string;
  slug: string;
};

/**
 * Which body the Manage categories screen draws.
 *
 * Saved rows win over a failed refresh: once categories have been read, a later read failure keeps
 * them on screen rather than replacing them with the error state. Only a first read that fails
 * shows the retry state, and an account or build without a category store is treated as failed.
 */
export function categoryManagementPhase(input: {
  activeCustomCount: number;
  available: boolean;
  hasData: boolean;
  loadError: unknown;
}): CategoryManagementPhase {
  if (!input.available) return "error";
  if (input.hasData) return input.activeCustomCount === 0 ? "empty" : "ready";
  if (input.loadError !== null && input.loadError !== undefined) return "error";
  return "loading";
}

export function messageCountLabel(count: number): string {
  return `${String(count)} ${count === 1 ? "message" : "messages"}`;
}

/**
 * Where a new custom category lands: after every custom category that already has a saved position,
 * including archived ones. Keeping archived positions means restoring an archived category never
 * collides with a newly created one.
 */
export function nextCategorySortOrder(
  categories: readonly Pick<Category, "isSystem" | "sortOrder">[],
): number {
  let highest = -1;
  for (const category of categories) {
    if (category.isSystem) continue;
    if (category.sortOrder > highest) highest = category.sortOrder;
  }
  return highest + 1;
}

/**
 * How many archived messages are filed under one local category.
 *
 * The archive totals usually carry the same category id; a demo or imported category can carry a
 * different id for the same slug, so the slug is the fallback and never added on top of an id match.
 */
export function categoryMessageCount(
  category: Category,
  totals: readonly CategoryCountTotal[],
): number {
  const byId = totals.filter((total) => total.id === category.id);
  const matches = byId.length > 0 ? byId : totals.filter((total) => total.slug === category.slug);
  return matches.reduce((sum, total) => sum + total.count, 0);
}

export function systemCategoriesSubtitle(count: number): string {
  return `${String(count)} built in · always available`;
}

export function archivedCategoriesSubtitle(count: number): string {
  if (count === 0) return "No archived categories";
  if (count === 1) return "1 category · restore or delete";
  return `${String(count)} categories · restore or delete`;
}

export function deleteCategoryConfirmation(
  name: string,
  messageCount: number | undefined,
): { detail: string; title: string } {
  if (messageCount === undefined) {
    return {
      detail:
        "Its messages will move to Unfiled. This can't be undone. Archive instead to keep them filed.",
      title: `Delete ${name}?`,
    };
  }
  if (messageCount === 0) {
    return {
      detail: "No messages are filed here. This can't be undone.",
      title: `Delete ${name}?`,
    };
  }
  const filed =
    messageCount === 1
      ? "1 message filed here will move"
      : `${String(messageCount)} messages filed here will move`;
  return {
    detail: `${filed} to Unfiled. This can't be undone. Archive instead to keep ${
      messageCount === 1 ? "it" : "them"
    } filed.`,
    title: `Delete ${name}?`,
  };
}

export function categoryPositionLabel(index: number, total: number): string {
  return `${String(index + 1)} of ${String(total)} in Your categories.`;
}

export function canMoveCategory(index: number, total: number, direction: -1 | 1): boolean {
  const target = index + direction;
  return index >= 0 && target >= 0 && target < total;
}

function slugBase(name: string): string {
  const folded = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase();
  const slug = folded
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  return slug.length > 0 ? slug : "category";
}

/** A stable kebab-case slug for a new category, unique among the slugs already on the phone. */
export function uniqueCategorySlug(name: string, takenSlugs: Iterable<string>): string {
  const taken = new Set(takenSlugs);
  const base = slugBase(name);
  if (!taken.has(base)) return base;
  let suffix = 2;
  for (;;) {
    const tail = `-${String(suffix)}`;
    const candidate = `${base.slice(0, 64 - tail.length).replace(/-+$/u, "")}${tail}`;
    if (!taken.has(candidate)) return candidate;
    suffix += 1;
  }
}

export function categoryNameError(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "Enter a category name.";
  if (trimmed.length > 60) return "Keep the name to 60 characters or fewer.";
  return undefined;
}

export function categoryNoteError(note: string): string | undefined {
  if (note.trim().length > 280) return "Keep the note to 280 characters or fewer.";
  return undefined;
}

/** A fixed message for what went wrong, never the storage engine's own text. */
export function categoryActionErrorMessage(action: CategoryAction, error: unknown): string {
  const reason = error instanceof CategoryError ? error.reason : undefined;
  if (action === "save") {
    if (reason === "duplicate-name") return "A category with that name already exists.";
    if (reason === "protected-system-category") return "System categories can't be changed.";
    return "Couldn't save this category. Try again.";
  }
  if (reason === "protected-system-category") return "System categories can't be changed.";
  if (action === "archive") return "Couldn't archive this category. Try again.";
  if (action === "delete") {
    if (reason === "archive-required") return "This category can't be deleted. Archive it instead.";
    return "Couldn't delete this category. Try again.";
  }
  if (action === "restore") return "Couldn't restore this category. Try again.";
  return "Couldn't reorder categories. Try again.";
}
