import { AppError } from "@relay/observability";

/**
 * Fixed category failure reasons a screen can explain.
 *
 * `archive-required` still describes the hosted server's refusal to delete a category with history.
 * The local store deletes instead and moves the messages to Unfiled, so only the server path
 * produces it now.
 */
export type CategoryFailure =
  "archive-required" | "duplicate-name" | "protected-system-category" | "unavailable";

export class CategoryError extends AppError {
  constructor(
    readonly reason: CategoryFailure,
    cause?: unknown,
    operation?: string,
    integration = "supabase-postgrest",
  ) {
    super("Category request failed", {
      category:
        reason === "duplicate-name" || reason === "archive-required"
          ? "validation"
          : reason === "protected-system-category"
            ? "forbidden"
            : "database",
      cause,
      code: `CATEGORY_${reason.replaceAll("-", "_").toUpperCase()}`,
      integration,
      operation,
      retryable: reason === "unavailable",
    });
    this.name = "CategoryError";
  }
}
