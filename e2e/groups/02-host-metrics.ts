import assert from "node:assert/strict";

import type { E2ESuiteContext } from "../context";

const { hostmetricspb } = require("../../../lib") as typeof import("../../lib");

export const name = "02-host-metrics";

export async function run({ client }: E2ESuiteContext): Promise<void> {
  await client.setActiveSession("", 10);
  const query = { kinds: [hostmetricspb.HostMetricsKind.SERVER], includeHistory: true, includeGPU: true };
  const snapshot = await client.getHostMetrics(query, 10);
  assert.ok(BigInt(snapshot.ServerTimeUnixMs) > 0n, "server timestamp");
  assert.equal(snapshot.Sources.length, 1, "one local server metrics source");
  const source = snapshot.Sources[0];
  assert.equal(source.Kind, hostmetricspb.HostMetricsKind.SERVER);
  assert.ok(source.SourceID, "opaque source identifier");
  assert.ok(source.Hardware, "initial hardware inventory");

  const stream = client.watchHostMetrics({ ...query, sourceIds: [source.SourceID] }, { timeoutSeconds: 10 });
  const iterator = stream[Symbol.asyncIterator]();
  try {
    const initial = await iterator.next();
    assert.equal(initial.done, false, "watch initial snapshot");
    assert.equal(initial.value?.Sources[0]?.SourceID, source.SourceID, "watch source filter");
    assert.ok(initial.value?.Sources[0]?.Hardware, "watch initial hardware");
    const owner = new AbortController();
    const cancelled = client.watchHostMetrics({}, { signal: owner.signal })[Symbol.asyncIterator]();
    await cancelled.next();
    owner.abort();
    await assert.rejects(cancelled.next(), { name: "AbortError" }, "explicit watch cancellation");
    await cancelled.return?.();
  } finally {
    await iterator.return?.();
  }
}
