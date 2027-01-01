import type { Category } from "@relay/contracts";
import { describe, expect, it } from "vitest";

import { CategoryError } from "@/lib/categories";

import {
  archivedCategoriesSubtitle,
  canMoveCategory,
  categoryActionErrorMessage,
  categoryManagementPhase,
  categoryMessageCount,
  categoryNameError,
  categoryNoteError,
  categoryPositionLabel,
  deleteCategoryConfirmation,
  messageCountLabel,
  nextCategorySortOrder,
  systemCategoriesSubtitle,
  uniqueCategorySlug,
} from "./categoryManagementPresentation";

function category(overrides: Partial<Category> = {}): Category {
  return {
    id: "5e106d7a-85aa-4a08-9a1f-cb13b42df1f8",
    slug: "weekend-trip",
    name: "Weekend Trip",
    isSystem: false,
    quietByDefault: false,
    sortOrder: 0,
    ...overrides,
  };
}

describe("category management phases", () => {
  it("shows three distinct first-read states and treats an unavailable store as an error", () => {
    expect(
      categoryManagementPhase({
        activeCustomCount: 0,
        available: false,
        hasData: false,
        loadError: undefined,
      }),
    ).toBe("error");
    expect(
      categoryManagementPhase({
        activeCustomCount: 0,
        available: true,
        hasData: false,
        loadError: null,
      }),
    ).toBe("loading");
    expect(
      categoryManagementPhase({
        activeCustomCount: 0,
        available: true,
        hasData: false,
        loadError: new Error("read failed"),
      }),
    ).toBe("error");
  });

  it("keeps saved categories visible when a later refresh fails", () => {
    expect(
      categoryManagementPhase({
        activeCustomCount: 2,
        available: true,
        hasData: true,
        loadError: new Error("refresh failed"),
      }),
    ).toBe("ready");
    expect(
      categoryManagementPhase({
        activeCustomCount: 0,
        available: true,
        hasData: true,
        loadError: new Error("refresh failed"),
      }),
    ).toBe("empty");
  });
});

describe("category copy and counts", () => {
  it("pluralizes message counts", () => {
    expect(messageCountLabel(0)).toBe("0 messages");
    expect(messageCountLabel(1)).toBe("1 message");
    expect(messageCountLabel(12)).toBe("12 messages");
  });

  it("prefers an id match for message counts and falls back to the category slug", () => {
    const trip = category();
    const totals = [
      { id: trip.id, slug: "other-slug", count: 3 },
      { id: "another-id", slug: trip.slug, count: 9 },
      { id: "unrelated", slug: "school", count: 4 },
    ];
    expect(categoryMessageCount(trip, totals)).toBe(3);
    expect(categoryMessageCount(trip, totals.slice(1))).toBe(9);
    expect(categoryMessageCount(trip, [{ id: "another", slug: "unrelated", count: 4 }])).toBe(0);
  });

  it("summarises system and archived footer rows", () => {
    expect(systemCategoriesSubtitle(10)).toBe("10 built in · always available");
    expect(archivedCategoriesSubtitle(0)).toBe("No archived categories");
    expect(archivedCategoriesSubtitle(1)).toBe("1 category · restore or delete");
    expect(archivedCategoriesSubtitle(3)).toBe("3 categories · restore or delete");
  });

  it("writes the delete confirmation for zero, one and many filed messages", () => {
    expect(deleteCategoryConfirmation("Weekend Trip", 3)).toEqual({
      title: "Delete Weekend Trip?",
      detail:
        "3 messages filed here will move to Unfiled. This can't be undone. Archive instead to keep them filed.",
    });
    expect(deleteCategoryConfirmation("Weekend Trip", 1).detail).toBe(
      "1 message filed here will move to Unfiled. This can't be undone. Archive instead to keep it filed.",
    );
    expect(deleteCategoryConfirmation("Weekend Trip", 0)).toEqual({
      title: "Delete Weekend Trip?",
      detail: "No messages are filed here. This can't be undone.",
    });
    expect(deleteCategoryConfirmation("Weekend Trip", undefined).detail).toContain(
      "will move to Unfiled",
    );
  });
});

describe("category ordering, slugs and validation", () => {
  it("describes and limits movement within Your categories", () => {
    expect(categoryPositionLabel(4, 5)).toBe("5 of 5 in Your categories.");
    expect(canMoveCategory(0, 3, -1)).toBe(false);
    expect(canMoveCategory(0, 3, 1)).toBe(true);
    expect(canMoveCategory(2, 3, 1)).toBe(false);
    expect(canMoveCategory(2, 3, -1)).toBe(true);
    expect(canMoveCategory(-1, 3, 1)).toBe(false);
  });

  it("puts a new category after saved custom slots, ignoring built-ins", () => {
    expect(nextCategorySortOrder([])).toBe(0);
    expect(
      nextCategorySortOrder([
        category({ id: "a", sortOrder: 0 }),
        category({ id: "b", sortOrder: 4 }),
        category({ id: "sys", isSystem: true, sortOrder: 99 }),
      ]),
    ).toBe(5);
  });

  it("builds a unique kebab-case slug from a name", () => {
    expect(uniqueCategorySlug("Weekend Trip", [])).toBe("weekend-trip");
    expect(uniqueCategorySlug("Café & Crème", [])).toBe("cafe-creme");
    expect(uniqueCategorySlug("   ", [])).toBe("category");
    expect(uniqueCategorySlug("Weekend Trip", ["weekend-trip"])).toBe("weekend-trip-2");
    expect(uniqueCategorySlug("Weekend Trip", ["weekend-trip", "weekend-trip-2"])).toBe(
      "weekend-trip-3",
    );
    const long = "a".repeat(80);
    const slug = uniqueCategorySlug(long, [long.slice(0, 64)]);
    expect(slug.length).toBeLessThanOrEqual(64);
    expect(slug.endsWith("-2")).toBe(true);
  });

  it("validates the form name and note with fixed messages", () => {
    expect(categoryNameError("")).toBe("Enter a category name.");
    expect(categoryNameError("   ")).toBe("Enter a category name.");
    expect(categoryNameError("Weekend Trip")).toBeUndefined();
    expect(categoryNameError("a".repeat(61))).toBe("Keep the name to 60 characters or fewer.");
    expect(categoryNoteError("a".repeat(281))).toBe("Keep the note to 280 characters or fewer.");
    expect(categoryNoteError("Trips")).toBeUndefined();
  });

  it("maps stored failures to fixed copy instead of surfacing engine text", () => {
    const duplicate = new CategoryError("duplicate-name", new Error("UNIQUE constraint failed"));
    expect(categoryActionErrorMessage("save", duplicate)).toBe(
      "A category with that name already exists.",
    );
    expect(categoryActionErrorMessage("save", duplicate)).not.toContain("UNIQUE");
    expect(categoryActionErrorMessage("archive", new Error("a"))).toBe(
      "Couldn't archive this category. Try again.",
    );
    expect(categoryActionErrorMessage("restore", new Error("a"))).toBe(
      "Couldn't restore this category. Try again.",
    );
    expect(categoryActionErrorMessage("move", new Error("a"))).toBe(
      "Couldn't reorder categories. Try again.",
    );
    expect(categoryActionErrorMessage("delete", new CategoryError("archive-required"))).toBe(
      "This category can't be deleted. Archive it instead.",
    );
    expect(categoryActionErrorMessage("save", new CategoryError("protected-system-category"))).toBe(
      "System categories can't be changed.",
    );
  });
});
