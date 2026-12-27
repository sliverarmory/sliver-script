import type { HostMetricsQueryOptions, HostMetricsStreamOptions } from "../hostMetrics";
import { HostMetricsKind, type HostMetricsQuery } from "../pb/clientpb/hostmetrics";
import { validateTimeoutSeconds } from "./timeout";

export function hostMetricsQuery(options: HostMetricsQueryOptions): HostMetricsQuery {
  const kinds = [...(options.kinds ?? [])];
  if (kinds.some((kind) => ![
    HostMetricsKind.HOST_METRICS_UNSPECIFIED,
    HostMetricsKind.SERVER,
    HostMetricsKind.BUILDER,
    HostMetricsKind.CRACKSTATION,
  ].includes(kind))) {
    throw new RangeError("Unknown host metrics kind");
  }
  const sourceIds = [...(options.sourceIds ?? [])];
  if (sourceIds.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error("Host metrics source ids must not be empty");
  }
  return {
    Kinds: kinds,
    SourceIDs: sourceIds,
    IncludeHistory: options.includeHistory ?? false,
    IncludeGPU: options.includeGPU ?? false,
  };
}

/** Owns cancellation listeners and the optional deadline for one stream. */
export class HostMetricsOperation {
  readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly abortFromOwner = () => this.abort(this.options.signal?.reason);

  constructor(
    private readonly options: HostMetricsStreamOptions,
    private readonly onDispose: (operation: HostMetricsOperation) => void,
  ) {
    const seconds = validateTimeoutSeconds(options.timeoutSeconds ?? 0);
    if (options.signal?.aborted) this.abortFromOwner();
    else options.signal?.addEventListener("abort", this.abortFromOwner, { once: true });
    if (!this.signal.aborted && seconds > 0) this.timer = setTimeout(() => this.abort(), seconds * 1_000);
  }

  abort(reason?: unknown): void {
    this.controller.abort(reason);
    this.dispose();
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
export function hostMetricsIterator<T>(
  stream: AsyncIterable<T>,
  operation: HostMetricsOperation,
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
        const result = await iterator.next();
        if (result.done) {
          finished = true;
          operation.dispose();
        }
        return result;
      } catch (error) {
        finished = true;
        operation.dispose();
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

/** Release the gRPC producer even when a caller's iterator is waiting for its next sample. */
export async function* hostMetricsReadings<T>(readings: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T> {
  const iterator = readings[Symbol.asyncIterator]();
  try {
    while (!signal.aborted) {
      let abort!: () => void;
      const cancelled = new Promise<IteratorResult<T>>((resolve) => {
        abort = () => resolve({ done: true, value: undefined });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      let result: IteratorResult<T>;
      try {
        result = await Promise.race([iterator.next(), cancelled]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
      if (signal.aborted || result.done) return;
      yield result.value;
    }
  } finally {
    // A caller-owned generator may itself be waiting on I/O. Request closure,
    // but do not keep the cancelled gRPC stream alive waiting for that I/O.
    if (signal.aborted) void Promise.resolve().then(() => iterator.return?.()).catch(() => undefined);
    else await iterator.return?.();
  }
}
