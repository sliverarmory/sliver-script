import type { HostMetricsQueryOptions } from "../hostMetrics";
import { HostMetricsKind, type HostMetricsQuery } from "../pb/clientpb/hostmetrics";
export { RpcStreamOperation as HostMetricsOperation, rpcStreamIterator as hostMetricsIterator } from "./rpcStream";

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
