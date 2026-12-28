import {
  createChannel, createClient, createServer, ServerError, Status,
  type Channel, type Server, type ServiceImplementation,
} from "nice-grpc";

import { SliverClient } from "../client";
import { HOST_METRICS_CAPABILITY_HEADER, HOST_METRICS_REGISTRATION_HEADER } from "../hostMetrics";
import type { OperationTimeout } from "../internal/timeout";
import * as pb from "../pb/clientpb/client";
import { SliverRPCDefinition } from "../pb/rpcpb/services";

const config = {
  operator: "test", token: "token", lhost: "localhost", lport: 31337,
  ca_certificate: "", certificate: "", private_key: "",
};
const rpcOptions = expect.objectContaining({ signal: expect.any(AbortSignal) });
const ref = { Name: "test-core", Version: "1.0.0", Digest: "immutable-spec-digest" };
const large = "9007199254740993";
const request = pb.BuildRequest.create({
  Name: "test-build", Target: { GOOS: "linux", GOARCH: "amd64" }, Mode: "session",
  Core: ref, Format: "executable", C2: [{ Protocol: "mtls", Address: "localhost:8888" }],
  CoreOptions: [{ Name: "label", ValueJSON: Buffer.from('"example"') }],
  Transforms: [{ Spec: { Name: "test-transform", Version: "2", Digest: "transform-digest" } }],
  Provider: { Mode: "pinned", Builder: "worker" },
  Inputs: [{ Kind: "input-artifact", Name: "fixture", Data: Buffer.from([0, 1, 255]) }],
  C2Settings: { ReconnectSeconds: large, PollTimeoutSeconds: "0" },
  BeaconSettings: { IntervalSeconds: large, JitterSeconds: "0" },
});
const failedRecord = pb.BuildRecord.create({
  ID: "build-id", State: pb.BuildRecordState.BUILD_RECORD_FAILED,
  CreatedUnix: large, UpdatedUnix: large,
  Failure: { Code: "unavailable", Message: "No available provider", StepID: "step-1" },
  Steps: [{
    StepID: "step-1", State: pb.BuildStepState.BUILD_STEP_FAILED,
    Selection: { AvailableMemoryBytes: large, RequiredPeakMemoryBytes: large },
  }],
  FinalRevision: 2,
  FinalHistory: [{ Number: 2, UpdatedUnix: large, Artifact: { SizeBytes: large } }],
});

let client: SliverClient;
let server: Server | undefined;
let channel: Channel | undefined;
beforeEach(() => { client = new SliverClient(config); });
afterEach(async () => {
  await client.disconnect();
  channel?.close();
  server?.forceShutdown();
  channel = undefined;
  server = undefined;
  jest.useRealTimers();
});

function mockDomain(domain: string, methods: Record<string, unknown>): void {
  (client as any).rpcClients[domain] = methods;
}

test("catalog, build records, profiles, and builders use the inventory channel", async () => {
  const spec = pb.BuildSpec.create({ Kind: pb.BuildSpecKind.BUILD_SPEC_CORE, Ref: ref, YAML: Buffer.from("name: test-core") });
  const profile = pb.BuildProfileDocument.create({ Name: "profile", Revision: large, YAML: "name: profile", MigrationError: "legacy detail" });
  const methods = {
    listBuildSpecs: jest.fn(async () => pb.BuildSpecList.create({ Specs: [spec] })),
    getBuildSpec: jest.fn(async () => spec),
    getBuildRecord: jest.fn(async () => failedRecord),
    listBuildProfiles: jest.fn(async () => pb.BuildProfileList.create({ Profiles: [profile] })),
    getBuildProfile: jest.fn(async () => profile),
    builders: jest.fn(async () => pb.Builders.create({ Builders: [{ Name: "worker", Status: { AvailableMemoryBytes: large } }] })),
  };
  mockDomain("inventory", methods);

  expect((await client.listBuildSpecs()).Specs).toEqual([spec]);
  expect(methods.listBuildSpecs).toHaveBeenLastCalledWith(pb.BuildSpecQuery.create(), rpcOptions);
  const query = { Kind: pb.BuildSpecKind.BUILD_SPEC_TRANSFORM, TargetGOOS: "linux", Availability: pb.BuildSpecAvailability.BUILD_SPEC_AVAILABLE };
  await client.listBuildSpecs(query, 5);
  expect(methods.listBuildSpecs).toHaveBeenLastCalledWith(pb.BuildSpecQuery.create(query), rpcOptions);
  await expect(client.getBuildSpec(pb.BuildSpecKind.BUILD_SPEC_CORE, ref, 5)).resolves.toBe(spec);
  expect(methods.getBuildSpec).toHaveBeenCalledWith(pb.BuildSpecRequest.create({ Kind: pb.BuildSpecKind.BUILD_SPEC_CORE, Ref: ref }), rpcOptions);
  await expect(client.getBuildRecord("build-id", 5)).resolves.toBe(failedRecord);
  expect(methods.getBuildRecord).toHaveBeenCalledWith({ ID: "build-id" }, rpcOptions);
  expect((await client.listBuildProfiles(5)).Profiles).toEqual([profile]);
  expect(methods.listBuildProfiles).toHaveBeenCalledWith({}, rpcOptions);
  await expect(client.getBuildProfile("profile", 5)).resolves.toBe(profile);
  expect(methods.getBuildProfile).toHaveBeenCalledWith({ Name: "profile" }, rpcOptions);
  expect((await client.builders(5)).Builders[0].Status?.AvailableMemoryBytes).toBe(large);
  expect(methods.builders).toHaveBeenCalledWith({}, rpcOptions);
});

test("profile validation, import, and deletion preserve canonical documents", async () => {
  const yaml = "name: profile\ncore: test-core\n";
  const profile = pb.BuildProfileDocument.create({ Name: "profile", Revision: large, YAML: yaml, Migrated: true });
  const validateBuildProfile = jest.fn(async () => profile);
  const importBuildProfile = jest.fn(async () => profile);
  const deleteBuildProfile = jest.fn(async () => ({}));
  mockDomain("control", { validateBuildProfile, importBuildProfile, deleteBuildProfile });

  await expect(client.validateBuildProfile(yaml, 5)).resolves.toBe(profile);
  await expect(client.importBuildProfile(yaml, 5)).resolves.toBe(profile);
  await client.deleteBuildProfile("profile", 5);
  expect(validateBuildProfile).toHaveBeenCalledWith({ YAML: yaml }, rpcOptions);
  expect(importBuildProfile).toHaveBeenCalledWith({ YAML: yaml }, rpcOptions);
  expect(deleteBuildProfile).toHaveBeenCalledWith({ Name: "profile" }, rpcOptions);
});

test("planning, execution, profile execution, and artifacts use the build artifact channel", async () => {
  const plan = pb.BuildPlan.create({ Request: request, PlanSHA256: "plan-digest", Steps: [{ ID: "step-1", Spec: ref }] });
  const artifact = pb.BuildArtifactResponse.create({
    File: { Name: "output.bin", Data: Buffer.from([0, 1, 255]) },
    Metadata: { FileName: "output.bin", SizeBytes: large, SHA256: "artifact-digest" },
  });
  const planBuild = jest.fn(async () => plan);
  const executeBuild = jest.fn(async () => failedRecord);
  const executeProfileBuild = jest.fn(async () => failedRecord);
  const getBuildArtifact = jest.fn(async () => artifact);
  mockDomain("build-artifact", { planBuild, executeBuild, executeProfileBuild, getBuildArtifact });

  await expect(client.planBuild(request, 5)).resolves.toBe(plan);
  await expect(client.executeBuild(request, 5)).resolves.toBe(failedRecord);
  const profileRequest = { Name: "profile", BuildName: "override", Provider: { Mode: "pinned", Builder: "worker" }, Inputs: request.Inputs };
  await expect(client.executeProfileBuild(profileRequest, 5)).resolves.toBe(failedRecord);
  await expect(client.getBuildArtifact("build-id", 5)).resolves.toBe(artifact);
  expect(planBuild).toHaveBeenCalledWith(request, rpcOptions);
  expect(executeBuild).toHaveBeenCalledWith(request, rpcOptions);
  expect(executeProfileBuild).toHaveBeenCalledWith(pb.BuildProfileExecuteRequest.create(profileRequest), rpcOptions);
  expect(getBuildArtifact).toHaveBeenCalledWith({ ID: "build-id" }, rpcOptions);
});

test("worker status and assignment RPCs retain authentication and assignment identities", async () => {
  const token = Buffer.from("test-session-token");
  const report = { Name: "worker", SessionToken: token, AvailableMemoryBytes: large, EffectiveCPUCores: 8 };
  const stepRef = { BuilderName: "worker", SessionToken: token, AssignmentID: "assignment-id" };
  const step = pb.BuilderStepRequest.create({ AssignmentID: "assignment-id", BuildID: "build-id", Request: request, CoreMaterial: Buffer.from([1, 2]) });
  const result = { ...stepRef, Spec: ref, Target: request.Target, Output: { Data: Buffer.from("test artifact") }, ToolchainIdentity: "test-toolchain" };
  const builderUpdateStatus = jest.fn(async () => ({}));
  const builderGetStep = jest.fn(async () => step);
  const builderSubmitStep = jest.fn(async () => ({}));
  mockDomain("control", { builderUpdateStatus });
  mockDomain("build-artifact", { builderGetStep, builderSubmitStep });

  await client.updateBuilderStatus(report, 5);
  await expect(client.getBuilderStep(stepRef, 5)).resolves.toBe(step);
  await client.submitBuilderStep(result, 5);
  expect(builderUpdateStatus).toHaveBeenCalledWith(pb.BuilderStatusReport.create(report), rpcOptions);
  expect(builderGetStep).toHaveBeenCalledWith(pb.BuilderStepRef.create(stepRef), rpcOptions);
  expect(builderSubmitStep).toHaveBeenCalledWith(pb.BuilderStepResult.create(result), rpcOptions);
  expect(token.toString()).toBe("test-session-token");
});

test("generation and regeneration preserve full responses and new request fields", async () => {
  const response = pb.Generate.create({
    File: { Name: "result", Data: Buffer.from("test artifact") }, ImplantName: "test-build",
    ImplantBuildID: "build-id", WorkspacePath: "/server/workspace/build-id",
  });
  const generate = jest.fn(async () => response);
  const regenerate = jest.fn(async () => response);
  const generateStage = jest.fn(async () => response);
  mockDomain("build-artifact", { generate, regenerate, generateStage });
  const input = { Name: "test-build", BuildRequest: request, RetainWorkspace: true, SpoofMetadata: {} };

  await expect(client.generate(input, 5)).resolves.toBe(response);
  await expect(client.regenerate("test-build", 5)).resolves.toBe(response);
  await expect(client.generateStage({ Profile: "profile", Name: "stage" }, 5)).resolves.toBe(response);
  expect(generate).toHaveBeenCalledWith(pb.GenerateReq.create(input), rpcOptions);
  expect(regenerate).toHaveBeenCalledWith({ ImplantName: "test-build" }, rpcOptions);
  expect(generateStage).toHaveBeenCalledWith(pb.GenerateStageReq.create({ Profile: "profile", Name: "stage" }), rpcOptions);
  expect(response.WorkspacePath).toBe("/server/workspace/build-id");
});

const longOperations = [
  ["executeBuild", (c: SliverClient, timeout?: OperationTimeout) => c.executeBuild({}, timeout)],
  ["executeProfileBuild", (c: SliverClient, timeout?: OperationTimeout) => c.executeProfileBuild({ Name: "profile" }, timeout)],
  ["generate", (c: SliverClient, timeout?: OperationTimeout) => c.generate({}, timeout)],
  ["generateStage", (c: SliverClient, timeout?: OperationTimeout) => c.generateStage({}, timeout)],
] as const;

test.each(longOperations)("%s has no implicit deadline, including signal-only options", async (method, call) => {
  jest.useFakeTimers();
  let signal!: AbortSignal;
  let finish!: () => void;
  mockDomain("build-artifact", { [method]: jest.fn((_request, options) => {
    signal = options.signal;
    return new Promise<void>((resolve) => { finish = resolve; });
  }) });

  for (const signalOnly of [false, true]) {
    const owner = new AbortController();
    const pending = call(client, signalOnly ? { signal: owner.signal } : undefined);
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(signal.aborted).toBe(false);
    expect(settled).toBe(false);
    if (signalOnly) {
      const rejected = expect(pending).rejects.toMatchObject({ name: "OperationAbortedError" });
      owner.abort();
      await rejected;
    } else {
      finish();
      await pending;
    }
  }
});

test.each(longOperations)("%s honors an explicit deadline and pre-dispatch cancellation", async (method, call) => {
  jest.useFakeTimers();
  const rpc = jest.fn(() => new Promise(() => undefined));
  mockDomain("build-artifact", { [method]: rpc });
  const rejected = expect(call(client, 1)).rejects.toMatchObject({ name: "OperationTimeoutError", timeoutSeconds: 1 });
  await jest.advanceTimersByTimeAsync(1000);
  await rejected;
  const owner = new AbortController();
  owner.abort("stop");
  await expect(call(client, { signal: owner.signal })).rejects.toMatchObject({ name: "OperationAbortedError", cause: "stop" });
  expect(rpc).toHaveBeenCalledTimes(1);
});

test("planning retains the finite default deadline and transport errors remain distinguishable", async () => {
  jest.useFakeTimers();
  mockDomain("build-artifact", { planBuild: jest.fn(() => new Promise(() => undefined)) });
  const rejected = expect(client.planBuild({})).rejects.toMatchObject({ name: "OperationTimeoutError", timeoutSeconds: 30 });
  await jest.advanceTimersByTimeAsync(30_000);
  await rejected;
  const error = new ServerError(Status.PERMISSION_DENIED, "catalog access denied");
  mockDomain("inventory", { listBuildSpecs: jest.fn(async () => { throw error; }) });
  await expect(client.listBuildSpecs()).rejects.toBe(error);
});

const definition = {
  ...SliverRPCDefinition,
  methods: {
    builderRegister: SliverRPCDefinition.methods.builderRegister,
    executeBuild: SliverRPCDefinition.methods.executeBuild,
  },
} as const;

async function serve(implementation: Partial<ServiceImplementation<typeof definition>>): Promise<void> {
  server = createServer();
  server.add(definition, {
    async *builderRegister() {},
    async executeBuild() { return failedRecord; },
    ...implementation,
  });
  const port = await server.listen("127.0.0.1:0");
  channel = createChannel(`127.0.0.1:${port}`);
  const rpc = createClient(SliverRPCDefinition, channel);
  Object.assign((client as any).rpcClients, { control: rpc, "build-artifact": rpc });
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

test("build requests and failed records survive the real protobuf transport losslessly", async () => {
  let received: pb.BuildRequest | undefined;
  await serve({ async executeBuild(input) { received = input; return failedRecord; } });
  await expect(client.executeBuild(request)).resolves.toEqual(failedRecord);
  expect(received).toEqual(request);
  expect(received?.C2Settings?.ReconnectSeconds).toBe(large);
  expect(received?.Inputs[0].Data).toEqual(Buffer.from([0, 1, 255]));
});

test("builder registration is lazy and negotiates metric metadata over protobuf", async () => {
  const received: pb.Builder[] = [];
  const token = Buffer.from(Array.from({ length: 32 }, (_, index) => [0, 1, 127, 255][index % 4]));
  const event = pb.Event.create({ EventType: "build", Data: Buffer.from("assignment-id") });
  let capability: unknown;
  await serve({
    async *builderRegister(input, context) {
      received.push(input);
      capability = context.metadata.get(HOST_METRICS_CAPABILITY_HEADER);
      context.header.set(HOST_METRICS_REGISTRATION_HEADER, "registration-id");
      yield event;
    },
  });
  const registration = jest.fn();
  const input = { Name: "worker", SessionToken: token, SpecRefs: [ref], SpecYAML: ["name: test-core"] };
  const stream = client.registerBuilder(input, { hostMetrics: true, onHostMetricsRegistration: registration });
  expect(received).toEqual([]);
  const events = [];
  for await (const value of stream) events.push(value);
  expect(events).toEqual([event]);
  expect(received).toEqual([pb.Builder.create(input)]);
  expect(capability).toBe("v1");
  expect(registration).toHaveBeenCalledWith("registration-id");
  expect(token).toEqual(Buffer.from(Array.from({ length: 32 }, (_, index) => [0, 1, 127, 255][index % 4])));
});

test.each(["return", "owner", "disconnect"] as const)("%s cancels a pending builder registration read", async (kind) => {
  let stopped!: () => void;
  const cancelled = new Promise<void>((resolve) => { stopped = resolve; });
  await serve({
    async *builderRegister(_input, context) {
      try {
        yield pb.Event.create({ EventType: "build" });
        await untilAborted(context.signal);
      } finally { stopped(); }
    },
  });
  const owner = new AbortController();
  const iterator = client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(32, 7) }, { signal: owner.signal })[Symbol.asyncIterator]();
  expect((await iterator.next()).done).toBe(false);
  const pending = iterator.next();
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  if (kind === "return") await iterator.return?.();
  else if (kind === "owner") owner.abort();
  else await client.disconnect();
  await rejected;
  await cancelled;
  expect((client as any).builderOperations.size).toBe(0);
});

test("registration owns and wipes its token without changing the caller buffer", async () => {
  const token = Buffer.from("caller-token".padEnd(32, "."));
  let sent!: pb.Builder;
  const register = jest.fn((input: pb.Builder) => {
    sent = input;
    return (async function* () { yield pb.Event.create(); })();
  });
  mockDomain("control", { builderRegister: register });
  const stream = client.registerBuilder({ Name: "worker", SessionToken: token });
  expect(register).not.toHaveBeenCalled();
  const iterator = stream[Symbol.asyncIterator]();
  await iterator.next();
  expect(sent.SessionToken).not.toBe(token);
  expect(sent.SessionToken).toEqual(token);
  await iterator.return?.();
  expect(sent.SessionToken).toEqual(Buffer.alloc(token.length));
  expect(token.toString()).toBe("caller-token".padEnd(32, "."));
  expect((client as any).builderOperations.size).toBe(0);
});

test("registration has no default deadline and releases owned state on deadline or pre-abort", async () => {
  jest.useFakeTimers();
  let signal!: AbortSignal;
  const register = jest.fn((_input, options) => {
    signal = options.signal;
    return (async function* () {
      yield pb.Event.create();
      await untilAborted(signal);
    })();
  });
  mockDomain("control", { builderRegister: register });
  const indefinite = client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(32, 7) })[Symbol.asyncIterator]();
  await indefinite.next();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(signal.aborted).toBe(false);
  await indefinite.return?.();

  const limited = client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(32, 7) }, { timeoutSeconds: 1 })[Symbol.asyncIterator]();
  await limited.next();
  await jest.advanceTimersByTimeAsync(1000);
  expect(signal.aborted).toBe(true);
  expect((client as any).builderOperations.size).toBe(0);
  await limited.return?.();

  const owner = new AbortController();
  owner.abort();
  await expect((async () => {
    for await (const _event of client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(32, 7) }, { signal: owner.signal })) {}
  })()).rejects.toMatchObject({ name: "AbortError" });
  expect(register).toHaveBeenCalledTimes(2);
  expect((client as any).builderOperations.size).toBe(0);
});

test.each(["throw", "reject"] as const)("a metrics callback that %ss cancels registration and reports its error", async (kind) => {
  let stopped!: () => void;
  const cancelled = new Promise<void>((resolve) => { stopped = resolve; });
  await serve({
    async *builderRegister(_input, context) {
      try {
        context.header.set(HOST_METRICS_REGISTRATION_HEADER, "registration-id");
        yield pb.Event.create();
        await untilAborted(context.signal);
      } finally { stopped(); }
    },
  });
  const failure = new Error("metrics registration callback failed");
  const onHostMetricsRegistration = kind === "throw"
    ? () => { throw failure; }
    : async () => { throw failure; };
  const iterator = client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(32, 7) }, {
    onHostMetricsRegistration,
  })[Symbol.asyncIterator]();
  await expect(iterator.next()).rejects.toBe(failure);
  await cancelled;
  expect((client as any).builderOperations.size).toBe(0);
});

test.each(["owner", "disconnect"] as const)("%s before the first registration read prevents dispatch", async (kind) => {
  const dispatch = jest.fn();
  let sent!: pb.Builder;
  mockDomain("control", {
    builderRegister(input: pb.Builder) {
      sent = input;
      return (async function* () {
        dispatch();
        yield pb.Event.create();
      })();
    },
  });
  const owner = new AbortController();
  const iterator = client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(32, 7) }, {
    signal: owner.signal,
  })[Symbol.asyncIterator]();
  if (kind === "owner") owner.abort();
  else await client.disconnect();
  await expect(iterator.next()).rejects.toMatchObject({ name: "AbortError" });
  expect(dispatch).not.toHaveBeenCalled();
  expect(sent.SessionToken).toEqual(Buffer.alloc(32));
  expect((client as any).builderOperations.size).toBe(0);
});

test("registration validates token length and prevents reuse of a consumed stream", async () => {
  const register = jest.fn(() => (async function* () {})());
  mockDomain("control", { builderRegister: register });
  expect(() => client.registerBuilder({ Name: "worker" })).toThrow("32 bytes");
  expect(() => client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(31) })).toThrow("32 bytes");
  expect(() => client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(33) })).toThrow("32 bytes");
  expect(register).not.toHaveBeenCalled();
  const stream = client.registerBuilder({ Name: "worker", SessionToken: Buffer.alloc(32, 7) });
  for await (const _event of stream) {}
  expect(() => stream[Symbol.asyncIterator]()).toThrow("only be consumed once");
  expect(register).toHaveBeenCalledTimes(1);
  expect((client as any).builderOperations.size).toBe(0);
});
