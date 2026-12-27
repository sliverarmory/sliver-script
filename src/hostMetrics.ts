import type { HostMetricsKind } from "./pb/clientpb/hostmetrics";

/** Filters for whole-host measurements; empty arrays select all matching sources. */
export interface HostMetricsQueryOptions {
  readonly kinds?: readonly HostMetricsKind[];
  readonly sourceIds?: readonly string[];
  readonly includeHistory?: boolean;
  readonly includeGPU?: boolean;
}

/** Streams have no deadline by default and are cancelled when the client disconnects. */
export interface HostMetricsStreamOptions {
  readonly signal?: AbortSignal;
  readonly timeoutSeconds?: number;
}

/** Send this header with value `v1` on BuilderRegister or CrackstationRegister. */
export const HOST_METRICS_CAPABILITY_HEADER = "sliver-host-metrics";
/** Registration response header required by ReportHostMetrics. */
export const HOST_METRICS_REGISTRATION_HEADER = "sliver-host-metrics-registration";
