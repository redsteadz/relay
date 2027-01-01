import { AppError, type ErrorCategory } from "@relay/observability";

/**
 * A rule save or read that failed on the phone instead of at the Relay API.
 *
 * `apiCode` uses the same fixed strings the API returns so the editor's existing messages keep
 * working without a second error vocabulary. It is always one of Relay's own codes, never text from
 * the database or a user.
 */
export type FilterRuleStoreFailure = "conflict" | "invalid" | "unavailable";

const failureCategory: Record<FilterRuleStoreFailure, ErrorCategory> = {
  conflict: "validation",
  invalid: "validation",
  unavailable: "database",
};

export class FilterRuleStoreError extends AppError {
  constructor(
    readonly reason: FilterRuleStoreFailure,
    readonly apiCode: string | undefined,
    options: {
      cause?: unknown;
      code?: string;
      integration: string;
      operation: string;
    },
  ) {
    super(
      reason === "conflict"
        ? "Filter rule revision conflicts with the stored series"
        : "Filter rule operation failed",
      {
        category: failureCategory[reason],
        cause: options.cause,
        code: options.code ?? "FILTER_RULE_SAVE_FAILED",
        integration: options.integration,
        operation: options.operation,
        retryable: reason === "unavailable",
      },
    );
    this.name = "FilterRuleStoreError";
  }
}
