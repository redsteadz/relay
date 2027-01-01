/**
 * A deadline that covers a whole model request, headers and body alike.
 *
 * `fetch` resolves when the response headers arrive. Clearing the timeout there let a slow reply
 * stream for as long as the server kept sending, so a model configured with an 8-second deadline
 * could still hold a filing pass for minutes. This keeps one abort signal alive through the body
 * read and races both halves against the same timeout.
 */
import { logMobileError } from "./observability";

export type DeadlineRace<T> =
  { kind: "ok"; value: T } | { kind: "error"; error: unknown } | { kind: "aborted" };

export class ModelDeadline {
  readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly abortedPromise: Promise<void>;

  constructor(timeoutMs: number) {
    this.abortedPromise = new Promise<void>((resolve) => {
      if (this.controller.signal.aborted) {
        resolve();
        return;
      }
      this.controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.timer = setTimeout(() => this.controller.abort(), timeoutMs);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get aborted(): boolean {
    return this.controller.signal.aborted;
  }

  /** Runs one promise against the deadline, catching both synchronous throws and rejections. */
  async race<T>(task: () => Promise<T>): Promise<DeadlineRace<T>> {
    const pending = Promise.resolve()
      .then(task)
      .then(
        (value) => ({ kind: "ok" as const, value }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
    return Promise.race([pending, this.abortedPromise.then(() => ({ kind: "aborted" as const }))]);
  }

  /** Releases a response body if the deadline fires while its reply is still being read. */
  watchBody(response: Response): void {
    if (this.aborted) {
      this.cancel(response);
      return;
    }
    this.signal.addEventListener("abort", () => this.cancel(response), { once: true });
  }

  cancel(response: Response): void {
    const body = response.body;
    // No body means nothing to release, which is a normal outcome, not a failure.
    if (body === null) return;
    const failure = (error: unknown): void => {
      // Cancel can fail when the body was already consumed or locked. Nothing can be recovered
      // from a body being thrown away after an abort, but its rejection must stay observable rather
      // than vanishing into an empty catch.
      logMobileError("model.response_body_cancel_failed", error, {
        code: "MODEL_BODY_CANCEL_FAILED",
        integration: "device-semantic",
        operation: "cancelResponseBody",
      });
    };
    try {
      void body.cancel().then(() => undefined, failure);
    } catch (error: unknown) {
      failure(error);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}
