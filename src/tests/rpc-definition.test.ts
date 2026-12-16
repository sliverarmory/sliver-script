import { clientpb } from "../index";
import { SliverRPCDefinition } from "../pb/rpcpb/services";

test("clientpb preserves a zero reading and an unavailable metric on the wire", () => {
  const update: clientpb.HostMetricsUpdate = clientpb.HostMetricsUpdate.create({
    Sources: [{ Kind: clientpb.HostMetricsKind.SERVER, Current: { CPUPercent: 0 } }],
  });
  const bytes = clientpb.HostMetricsUpdate.encode(update).finish();
  const decoded = SliverRPCDefinition.methods.getHostMetrics.responseType.decode(bytes);
  expect(decoded.Sources[0].Current?.CPUPercent).toBe(0);
  expect(decoded.Sources[0].Current?.MemoryUsedBytes).toBeUndefined();
});

test("RPC definition includes all methods (snapshot)", () => {
  const methods = Object.entries(SliverRPCDefinition.methods)
    .map(([key, def]) => ({
      key,
      name: def.name,
      requestStream: def.requestStream,
      responseStream: def.responseStream,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));

  expect({
    name: SliverRPCDefinition.name,
    fullName: SliverRPCDefinition.fullName,
    methods,
  }).toMatchSnapshot();
});

