import { createChannel, createClient, createServer, ServerError, Status, type Channel, type Server, type ServiceImplementation } from "nice-grpc";

import { SliverClient } from "../client";
import { HOST_METRICS_REGISTRATION_HEADER } from "../hostMetrics";
import { hostMetricsReadings } from "../internal/hostMetrics";
import { HostMetricsKind, HostMetricsReading, HostMetricsUpdate } from "../pb/clientpb/hostmetrics";
import { SliverRPCDefinition } from "../pb/rpcpb/services";

const definition = {
  ...SliverRPCDefinition,
  methods: {
    getHostMetrics: SliverRPCDefinition.methods.getHostMetrics,
    watchHostMetrics: SliverRPCDefinition.methods.watchHostMetrics,
    reportHostMetrics: SliverRPCDefinition.methods.reportHostMetrics,
  },
};

const config = {
  operator: "test", token: "token", lhost: "localhost", lport: 31337,
  ca_certificate: "", certificate: "", private_key: "",
};

let server: Server | undefined;
let channel: Channel | undefined;
let client: SliverClient;

beforeEach(() => { client = new SliverClient(config); });
afterEach(async () => {
  await client.disconnect();
  channel?.close();
  await server?.shutdown();
  channel = undefined;
  server = undefined;
  jest.useRealTimers();
});

test("host metrics use the protobuf transport without losing absent, zero or int64 values", async () => {
  const queries: unknown[] = [];
  const updates = [
    HostMetricsUpdate.create({
      ServerTimeUnixMs: "9007199254740993",
      Sources: [{
        SourceID: "server", Kind: HostMetricsKind.SERVER,
        Hardware: { LogicalCPUs: 4, MemoryTotalBytes: "9007199254740995" },
        Current: { CPUPercent: 0, GPUs: [{ ID: "gpu", UtilizationPercent: 0 }] },
      }],
    }),
    HostMetricsUpdate.create({ ServerTimeUnixMs: "9007199254740994", RemovedSourceIDs: ["server"] }),
  ];
  await serve({
    async getHostMetrics(request) { queries.push(request); return updates[0]; },
    async *watchHostMetrics(request) { queries.push(request); yield* updates; },
  });

  const query = { kinds: [HostMetricsKind.SERVER], sourceIds: ["server"], includeHistory: true, includeGPU: true };
  const snapshot = await client.getHostMetrics(query);
  expect(snapshot).toEqual(updates[0]);
  expect(snapshot.Sources[0].Current?.CPUPercent).toBe(0);
  expect(snapshot.Sources[0].Current?.MemoryUsedBytes).toBeUndefined();
  const watched = [];
  for await (const update of client.watchHostMetrics(query)) watched.push(update);
  expect(watched).toEqual(updates);
  expect(queries).toEqual([0, 1].map(() => ({
    Kinds: [HostMetricsKind.SERVER], SourceIDs: ["server"], IncludeHistory: true, IncludeGPU: true,
  })));
  expect((client as any).hostMetricsOperations.size).toBe(0);
});

test("metric snapshots honor cancellable operation options before and during dispatch", async () => {
  const getHostMetrics = jest.fn(() => new Promise<HostMetricsUpdate>(() => undefined));
  (client as any).rpcClients.inventory = { getHostMetrics };
  const cancelled = new AbortController();
  cancelled.abort("cancel query");
  await expect(client.getHostMetrics({}, { signal: cancelled.signal })).rejects.toMatchObject({
    name: "OperationAbortedError", cause: "cancel query",
  });
  expect(getHostMetrics).not.toHaveBeenCalled();
  const owner = new AbortController();
  const pending = expect(client.getHostMetrics({}, { timeoutSeconds: 0, signal: owner.signal }))
    .rejects.toMatchObject({ name: "OperationAbortedError" });
  owner.abort();
  await pending;
  expect(getHostMetrics).toHaveBeenCalledTimes(1);
});

test.each(["return", "owner", "disconnect"] as const)("%s cancels a pending host metrics watch", async (kind) => {
  let markCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => { markCancelled = resolve; });
  await serve({
    async *watchHostMetrics(_request, context) {
      try {
        yield HostMetricsUpdate.create({});
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
          if (context.signal.aborted) resolve();
        });
      } finally { markCancelled(); }
    },
  });
  const owner = new AbortController();
  const iterator = client.watchHostMetrics({}, { signal: owner.signal })[Symbol.asyncIterator]();
  expect((await iterator.next()).done).toBe(false);
  const pending = iterator.next();
  const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  if (kind === "return") await iterator.return?.();
  else if (kind === "owner") owner.abort();
  else await client.disconnect();
  await rejection;
  await cancelled;
  expect((client as any).hostMetricsOperations.size).toBe(0);
});

test.each(["return", "break", "throw"] as const)("%s closes a watch paused after its first gRPC update", async (kind) => {
  let markCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => { markCancelled = resolve; });
  await serve({
    async *watchHostMetrics(_request, context) {
      try {
        yield HostMetricsUpdate.create({ ServerTimeUnixMs: "1" });
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
          if (context.signal.aborted) resolve();
        });
      } finally { markCancelled(); }
    },
  });
  if (kind === "break") {
    let updates = 0;
    for await (const update of client.watchHostMetrics()) {
      expect(update.ServerTimeUnixMs).toBe("1");
      updates += 1;
      break;
    }
    expect(updates).toBe(1);
  } else {
    const iterator = client.watchHostMetrics()[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    if (kind === "return") {
      await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });
    } else {
      const error = new Error("consumer stopped processing");
      await expect(iterator.throw?.(error)).rejects.toBe(error);
    }
  }
  await cancelled;
  expect((client as any).hostMetricsOperations.size).toBe(0);
});

test("consumer closure still propagates non-cancellation iterator failures", async () => {
  const error = new Error("transport cleanup failed");
  (client as any).rpcClients.inventory = {
    watchHostMetrics: () => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ done: false, value: HostMetricsUpdate.create({}) }),
          return: async () => { throw error; },
        };
      },
    }),
  };
  const iterator = client.watchHostMetrics()[Symbol.asyncIterator]();
  await iterator.next();
  await expect(iterator.return?.()).rejects.toBe(error);
  expect((client as any).hostMetricsOperations.size).toBe(0);
});

test("reporting sends the negotiated registration metadata and all readings in order", async () => {
  const received: HostMetricsReading[] = [];
  let registration: unknown;
  await serve({
    async reportHostMetrics(readings, context) {
      registration = context.metadata.get(HOST_METRICS_REGISTRATION_HEADER);
      for await (const reading of readings) received.push(reading);
      return {};
    },
  });
  const readings = [
    HostMetricsReading.create({ Hardware: { LogicalCPUs: 8, MemoryTotalBytes: "9007199254740993" }, Values: { CPUPercent: 0 } }),
    HostMetricsReading.create({ Values: { CPUPercent: 25 } }),
  ];
  await expect(client.reportHostMetrics("registration-id", (async function* () { yield* readings; })())).resolves.toEqual({});
  expect(registration).toBe("registration-id");
  expect(received).toEqual(readings);
  expect((client as any).hostMetricsOperations.size).toBe(0);
});

test("reporting preserves server permission errors and closes the producer", async () => {
  await serve({
    async reportHostMetrics() { throw new ServerError(Status.PERMISSION_DENIED, "registration closed"); },
  });
  const close = jest.fn(async () => ({ done: true as const, value: undefined }));
  const readings: AsyncIterable<HostMetricsReading> = {
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined), return: close }),
  };
  await expect(client.reportHostMetrics("registration-id", readings)).rejects.toMatchObject({
    code: Status.PERMISSION_DENIED, details: "registration closed",
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(close).toHaveBeenCalledTimes(1);
  expect((client as any).hostMetricsOperations.size).toBe(0);
});

test("disconnect cancels an active report and releases a waiting sample producer", async () => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  await serve({
    async reportHostMetrics(readings) {
      for await (const _reading of readings) started();
      return {};
    },
  });
  const close = jest.fn(async () => ({ done: true as const, value: undefined }));
  let sent = false;
  const readings: AsyncIterable<HostMetricsReading> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (sent) return new Promise(() => undefined);
        sent = true;
        return Promise.resolve({ done: false, value: HostMetricsReading.create({}) });
      },
      return: close,
    }),
  };
  const report = client.reportHostMetrics("registration-id", readings);
  const rejection = expect(report).rejects.toMatchObject({ name: "AbortError" });
  await ready;
  await client.disconnect();
  await rejection;
  await new Promise((resolve) => setImmediate(resolve));
  expect(close).toHaveBeenCalledTimes(1);
});

test("stream deadline, pre-abort and invalid options never leave owned operations", async () => {
  jest.useFakeTimers();
  const watch = jest.fn((_query, { signal }: { signal: AbortSignal }) => ({
    [Symbol.asyncIterator]() { return this; },
    next: () => new Promise<IteratorResult<HostMetricsUpdate>>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("deadline cancelled")), { once: true });
    }),
  }));
  (client as any).rpcClients.inventory = { watchHostMetrics: watch };
  const iterator = client.watchHostMetrics({}, { timeoutSeconds: 1 })[Symbol.asyncIterator]();
  const pending = iterator.next();
  const rejection = expect(pending).rejects.toThrow("deadline cancelled");
  await jest.advanceTimersByTimeAsync(1000);
  await rejection;
  const owner = new AbortController();
  owner.abort();
  expect(() => client.watchHostMetrics({}, { signal: owner.signal })[Symbol.asyncIterator]()).toThrow();
  expect(watch).toHaveBeenCalledTimes(1);
  expect((client as any).hostMetricsOperations.size).toBe(0);
  expect(() => client.watchHostMetrics({}, { timeoutSeconds: -1 })).toThrow("Timeout");
  expect(() => client.getHostMetrics({ kinds: [-1] })).toThrow("Unknown host metrics kind");
  expect(() => client.getHostMetrics({ sourceIds: [""] })).toThrow("must not be empty");
});

test("a cancelled sample iterator does not wait for caller-owned I/O", async () => {
  const owner = new AbortController();
  const close = jest.fn(() => new Promise<IteratorResult<number>>(() => undefined));
  const input: AsyncIterable<number> = {
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined), return: close }),
  };
  const iterator = hostMetricsReadings(input, owner.signal)[Symbol.asyncIterator]();
  const pending = iterator.next();
  owner.abort();
  await expect(pending).resolves.toEqual({ done: true, value: undefined });
  expect(close).toHaveBeenCalledTimes(1);
});

test.each(["owner", "deadline"] as const)("%s releases a paused watch without another read", async (kind) => {
  jest.useFakeTimers();
  (client as any).rpcClients.inventory = {
    watchHostMetrics: async function* () { yield HostMetricsUpdate.create({}); },
  };
  const owner = new AbortController();
  const iterator = client.watchHostMetrics({}, { signal: owner.signal, timeoutSeconds: 10 })[Symbol.asyncIterator]();
  await iterator.next();
  if (kind === "owner") owner.abort();
  else await jest.advanceTimersByTimeAsync(10_000);
  expect((client as any).hostMetricsOperations.size).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
  await iterator.return?.();
});

async function serve(implementation: Partial<ServiceImplementation<typeof definition>>): Promise<void> {
  server = createServer();
  server.add(definition, {
    async getHostMetrics() { throw new ServerError(Status.UNIMPLEMENTED, "not implemented"); },
    async *watchHostMetrics() { throw new ServerError(Status.UNIMPLEMENTED, "not implemented"); },
    async reportHostMetrics() { throw new ServerError(Status.UNIMPLEMENTED, "not implemented"); },
    ...implementation,
  });
  const port = await server.listen("127.0.0.1:0");
  channel = createChannel(`127.0.0.1:${port}`);
  const rpc = createClient(SliverRPCDefinition, channel);
  Object.assign((client as any).rpcClients, { control: rpc, inventory: rpc });
}
