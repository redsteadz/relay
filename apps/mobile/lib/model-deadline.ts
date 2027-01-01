/**
 * A deadline that covers a whole model request, headers and body alike.
 *
 * `fetch` resolves when the response headers arrive. Clearing the timeout there let a slow reply
 * stream for as long as the server kept sending, so a model configured with an 8-second deadline
 * could still hold a filing pass for minutes. This keeps one abort signal alive through the body
 * read and races both halves against the same timeout.
 */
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
    try {
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // A body already consumed or locked has nothing left to release.
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}
