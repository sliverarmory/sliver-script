import { SliverClient } from "../client";
import type { SliverClientConfig } from "../config";
import { OperationAbortedError, OperationTimeoutError } from "../internal/timeout";
import { BeaconTask } from "../pb/clientpb/client";
import { Envelope, RegisterExtension, RegisterExtensionReq } from "../pb/sliverpb/sliver";

afterEach(() => jest.useRealTimers());

function client(): SliverClient {
  const config: SliverClientConfig = {
    operator: "test",
    token: "test",
    lhost: "localhost",
    lport: 31337,
    ca_certificate: "",
    certificate: "",
    private_key: "",
  };
  return new SliverClient(config);
}

test("large native extension registration uses the artifact channel and clears its copy", async () => {
  const sliver = client();
  const data = Buffer.alloc(12 * 1024 * 1024, 0x5a);
  let sentData: Buffer | undefined;
  const registerExtension = jest.fn(async (request: RegisterExtensionReq) => {
    sentData = request.Data;
    expect(request.Data).not.toBe(data);
    expect(request.Data.length).toBe(data.length);
    expect(request.Data[0]).toBe(0x5a);
    expect(request.Name).toBe("rusthound-ce-a1");
    expect(request.Request).toMatchObject({ SessionID: "session-1", Async: false });
    return RegisterExtension.create({ Response: { Err: "" } });
  });
  (sliver as any).rpcClients["workbench-artifact"] = { registerExtension };
  (sliver as any).rpcClients.control = { registerExtension: jest.fn(() => { throw new Error("wrong channel"); }) };

  await sliver.registerNativeExtensionSession("session-1", {
    name: "rusthound-ce-a1", data, os: "windows",
  }, 60);

  expect(registerExtension).toHaveBeenCalledTimes(1);
  expect(sentData?.every((byte) => byte === 0)).toBe(true);
  expect(data[0]).toBe(0x5a);
});

test("beacon registration uses the artifact channel and returns the task receipt", async () => {
  const sliver = client();
  const registerExtension = jest.fn(async (request: RegisterExtensionReq) => {
    expect(request.Request).toMatchObject({ BeaconID: "beacon-1", Async: true });
    return RegisterExtension.create({ Response: { Async: true, BeaconID: "beacon-1", TaskID: "task-1" } });
  });
  (sliver as any).rpcClients["workbench-artifact"] = { registerExtension };

  const receipt = await sliver.registerNativeExtensionBeacon("beacon-1", {
    name: "rusthound-ce-a1", data: Buffer.from([1, 2, 3]), os: "windows",
  });

  expect(receipt.Response?.TaskID).toBe("task-1");
  expect(registerExtension).toHaveBeenCalledTimes(1);
});

test("large beacon registration task is fetched through the artifact channel with exact identity", async () => {
  const sliver = client();
  const request = RegisterExtensionReq.create({
    Name: "rusthound-ce-a1", Data: Buffer.alloc(12 * 1024 * 1024), OS: "windows",
  });
  const envelope = Envelope.create({ Data: Buffer.from(RegisterExtensionReq.encode(request).finish()) });
  const task = BeaconTask.create({
    ID: "task-1", BeaconID: "beacon-1", Description: "RegisterExtensionReq", State: "completed",
    Request: Buffer.from(Envelope.encode(envelope).finish()),
    Response: Buffer.from(RegisterExtension.encode(RegisterExtension.create({ Response: { Err: "" } })).finish()),
  });
  const getBeaconTaskContent = jest.fn(async () => task);
  (sliver as any).rpcClients["workbench-artifact"] = { getBeaconTaskContent };
  (sliver as any).rpcClients["task-content"] = { getBeaconTaskContent: jest.fn(() => { throw new Error("wrong channel"); }) };

  const result = await sliver.fetchNativeExtensionRegistrationTask("beacon-1", "task-1", "rusthound-ce-a1");

  expect(result).toBe(task);
  expect(getBeaconTaskContent).toHaveBeenCalledWith({ ID: "task-1" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(task.Request.some((byte) => byte !== 0)).toBe(true);
});

test.each([
  { problem: "identity mismatch", change: (task: BeaconTask) => { task.BeaconID = "other-beacon"; }, name: "rusthound-ce-a1" },
  { problem: "name mismatch", change: (_task: BeaconTask) => {}, name: "other-extension" },
  { problem: "request is invalid", change: (task: BeaconTask) => { task.Request = Buffer.from([0xff]); }, name: "rusthound-ce-a1" },
  { problem: "exceeds its byte limit", change: (task: BeaconTask) => { task.Response = Buffer.alloc(64 * 1024 + 1, 0x5a); }, name: "rusthound-ce-a1" },
])("rejected beacon registration task clears request and response on $problem", async ({ problem, change, name }) => {
  const sliver = client();
  const request = RegisterExtensionReq.create({ Name: "rusthound-ce-a1", Data: Buffer.from([1]), OS: "windows" });
  const envelope = Envelope.create({ Data: Buffer.from(RegisterExtensionReq.encode(request).finish()) });
  const task = BeaconTask.create({
    ID: "task-1", BeaconID: "beacon-1", Description: "RegisterExtensionReq", State: "completed",
    Request: Buffer.from(Envelope.encode(envelope).finish()),
    Response: Buffer.from(RegisterExtension.encode(RegisterExtension.create({ Response: { Err: "" } })).finish()),
  });
  change(task);
  (sliver as any).rpcClients["workbench-artifact"] = { getBeaconTaskContent: jest.fn(async () => task) };

  await expect(sliver.fetchNativeExtensionRegistrationTask("beacon-1", "task-1", name))
    .rejects.toThrow(problem);
  expect(task.Request.every((byte) => byte === 0)).toBe(true);
  expect(task.Response.every((byte) => byte === 0)).toBe(true);
});

test("native extension registration rejects oversized DLLs before RPC", async () => {
  const sliver = client();
  const registerExtension = jest.fn();
  (sliver as any).rpcClients["workbench-artifact"] = { registerExtension };

  expect(() => sliver.registerNativeExtensionSession("session-1", {
    name: "rusthound-ce-a1", data: Buffer.alloc(32 * 1024 * 1024 + 1), os: "windows",
  })).toThrow("Native extension must contain");
  expect(registerExtension).not.toHaveBeenCalled();
});

test("pre-aborted native extension operations dispatch no artifact RPC", async () => {
  const sliver = client();
  const registerExtension = jest.fn();
  const getBeaconTaskContent = jest.fn();
  (sliver as any).rpcClients["workbench-artifact"] = { registerExtension, getBeaconTaskContent };
  const controller = new AbortController();
  controller.abort();
  const operation = { signal: controller.signal };
  const extension = { name: "rusthound-ce-a1", data: Buffer.from([1]), os: "windows" as const };

  await expect(sliver.registerNativeExtensionSession("session-1", extension, operation))
    .rejects.toBeInstanceOf(OperationAbortedError);
  await expect(sliver.registerNativeExtensionBeacon("beacon-1", extension, operation))
    .rejects.toBeInstanceOf(OperationAbortedError);
  await expect(sliver.fetchNativeExtensionRegistrationTask("beacon-1", "task-1", extension.name, operation))
    .rejects.toBeInstanceOf(OperationAbortedError);

  expect(registerExtension).not.toHaveBeenCalled();
  expect(getBeaconTaskContent).not.toHaveBeenCalled();
  expect(extension.data).toEqual(Buffer.from([1]));
});

describe.each(["session", "beacon"] as const)("native extension %s registration deadlines", (target) => {
  test.each([
    ["signal-only default", undefined, 60],
    ["explicit override", 2, 2],
  ] as const)("uses the %s for local and wire timeouts", async (_label, timeoutSeconds, expectedSeconds) => {
    jest.useFakeTimers();
    const sliver = client();
    let sentRequest: RegisterExtensionReq | undefined;
    let transportSignal: AbortSignal | undefined;
    const registerExtension = jest.fn((request: RegisterExtensionReq, { signal }: { signal: AbortSignal }) => {
      sentRequest = request;
      transportSignal = signal;
      return new Promise<RegisterExtension>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    (sliver as any).rpcClients["workbench-artifact"] = { registerExtension };
    const extension = { name: "rusthound-ce-a1", data: Buffer.from([1, 2, 3]), os: "windows" as const };
    const operation = { timeoutSeconds, signal: new AbortController().signal };
    const pending = target === "session"
      ? sliver.registerNativeExtensionSession("session-1", extension, operation)
      : sliver.registerNativeExtensionBeacon("beacon-1", extension, operation);
    let settled = false;
    const result = pending.catch((error: unknown) => { settled = true; return error; });

    expect(sentRequest?.Request?.Timeout).toBe((BigInt(expectedSeconds) * 1_000_000_000n - 1n).toString());
    await jest.advanceTimersByTimeAsync(expectedSeconds * 1_000 - 1);
    expect(settled).toBe(false);
    expect(transportSignal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(await result).toBeInstanceOf(OperationTimeoutError);
    expect(transportSignal?.aborted).toBe(true);
    expect(sentRequest?.Data).toEqual(Buffer.alloc(3));
    expect(extension.data).toEqual(Buffer.from([1, 2, 3]));
    expect(jest.getTimerCount()).toBe(0);
  });
});

test.each([
  ["signal-only default", undefined, 30],
  ["explicit override", 2, 2],
] as const)("native extension task fetch respects the %s deadline", async (_label, timeoutSeconds, expectedSeconds) => {
  jest.useFakeTimers();
  const sliver = client();
  let transportSignal: AbortSignal | undefined;
  const getBeaconTaskContent = jest.fn((_request: { ID: string }, { signal }: { signal: AbortSignal }) => {
    transportSignal = signal;
    return new Promise<BeaconTask>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  (sliver as any).rpcClients["workbench-artifact"] = { getBeaconTaskContent };
  let settled = false;
  const result = sliver.fetchNativeExtensionRegistrationTask("beacon-1", "task-1", "rusthound-ce-a1", {
    timeoutSeconds, signal: new AbortController().signal,
  }).catch((error: unknown) => { settled = true; return error; });

  await jest.advanceTimersByTimeAsync(expectedSeconds * 1_000 - 1);
  expect(settled).toBe(false);
  expect(transportSignal?.aborted).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(await result).toBeInstanceOf(OperationTimeoutError);
  expect(transportSignal?.aborted).toBe(true);
  expect(jest.getTimerCount()).toBe(0);
});
