import { validateTimeoutSeconds, type OperationOptions } from "./timeout";

/** Owns cancellation listeners and the optional deadline for one stream. */
export class RpcStreamOperation {
  readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private abortReason: unknown;
  private readonly abortFromOwner = () => this.abort(this.options.signal?.reason);

  constructor(
    private readonly options: OperationOptions,
    private readonly onDispose: (operation: RpcStreamOperation) => void,
  ) {
    const seconds = validateTimeoutSeconds(options.timeoutSeconds ?? 0);
    if (options.signal?.aborted) this.abortFromOwner();
    else options.signal?.addEventListener("abort", this.abortFromOwner, { once: true });
    if (!this.signal.aborted && seconds > 0) this.timer = setTimeout(() => this.abort(), seconds * 1_000);
  }

  abort(reason?: unknown): void {
    if (!this.signal.aborted) this.abortReason = reason;
    this.controller.abort(reason);
    this.dispose();
  }

  get reason(): unknown {
    return this.abortReason;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.options.signal?.removeEventListener("abort", this.abortFromOwner);
    this.onDispose(this);
  }
}

/** Cancels a pending read immediately when consumers call return() or throw(). */
export function rpcStreamIterator<T>(
  stream: AsyncIterable<T>,
  operation: RpcStreamOperation,
): AsyncIterableIterator<T> {
  const iterator = stream[Symbol.asyncIterator]();
  let finished = false;
  const close = async () => {
    finished = true;
    operation.abort();
    try {
      await iterator.return?.();
    } catch (error) {
      // nice-grpc checks the signal in its generator's finally block, so
      // closing a paused iterator surfaces the cancellation we just requested.
      // Pending next() calls still receive that cancellation independently.
      if (typeof error !== "object" || error === null || !("name" in error) || error.name !== "AbortError") {
        throw error;
      }
    }
  };
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (finished) return { done: true, value: undefined };
      try {
        operation.signal.throwIfAborted();
        const result = await iterator.next();
        if (result.done) {
          finished = true;
          operation.dispose();
        }
        return result;
      } catch (error) {
        finished = true;
        operation.dispose();
        if (operation.reason !== undefined) throw operation.reason;
        throw error;
      }
    },
    async return() {
      await close();
      return { done: true, value: undefined };
    },
    async throw(error?: unknown) {
      await close();
      throw error;
    },
  };
}
