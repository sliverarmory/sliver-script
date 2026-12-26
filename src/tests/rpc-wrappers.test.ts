import { of, Subject, throwError } from "rxjs";

import { SliverClient, InteractiveBeacon, InteractiveSession } from "../client";
import type { SliverClientConfig } from "../config";
import {
  BeaconTask,
  Event,
  type GenerateSpoofMetadataReq,
  ListenerJob,
  Operators,
  Sessions,
  Session,
  KillJob,
  Loot,
  WebContent,
} from "../pb/clientpb/client";
import { Empty } from "../pb/commonpb/common";
import { Download, Ls } from "../pb/sliverpb/sliver";
import { BEACON_TASK_MAX_PAYLOAD_BYTES, RPC_MESSAGE_BUDGETS } from "../messageBudget";

function dummyConfig(): SliverClientConfig {
  return {
    operator: "test",
    token: "token",
    lhost: "localhost",
    lport: 31337,
    ca_certificate: "",
    certificate: "",
    private_key: "",
  };
}

test("SliverClient.sessions() forwards to rpc.getSessions()", async () => {
  const getSessions = jest.fn(async (_req: unknown, _options?: unknown) =>
    Sessions.create({
      Sessions: [Session.create({ ID: "s-1" })],
    }),
  );

  const client = new SliverClient(dummyConfig());
  (client as any).rpcClients.inventory = { getSessions };

  const sessions = await client.sessions(5);
  expect(sessions).toHaveLength(1);
  expect(sessions[0].ID).toBe("s-1");

  expect(getSessions).toHaveBeenCalledTimes(1);
  expect(getSessions.mock.calls[0][0]).toEqual({});
  expect(getSessions.mock.calls[0][1]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
});

test("SliverClient.getOperators() forwards to rpc.getOperators()", async () => {
  const getOperators = jest.fn(async () =>
    Operators.create({
      Operators: [{ Online: true, Name: "op" }],
    }),
  );

  const client = new SliverClient(dummyConfig());
  (client as any).rpcClients.control = { getOperators };

  const operators = await client.operators(5);
  expect(operators[0].Name).toBe("op");
  expect(getOperators).toHaveBeenCalledTimes(1);
});

test("SliverClient.startMTLSListener() forwards to rpc.startMTLSListener()", async () => {
  const startMTLSListener = jest.fn(async () => ListenerJob.create({ ID: "listener", JobID: 1 }));

  const client = new SliverClient(dummyConfig());
  (client as any).rpcClients.control = { startMTLSListener };

  const job = await client.startMTLSListener("127.0.0.1", 4444, 5);
  expect(job.ID).toBe("listener");
  expect(startMTLSListener).toHaveBeenCalledWith(
    { Host: "127.0.0.1", Port: 4444 },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

test("SliverClient.killJob() forwards to rpc.killJob()", async () => {
  const killJob = jest.fn(async () => KillJob.create({ ID: 7, Success: true }));

  const client = new SliverClient(dummyConfig());
  (client as any).rpcClients.control = { killJob };

  const res = await client.killJob(7, 5);
  expect(res.Success).toBe(true);
  expect(killJob).toHaveBeenCalledWith({ ID: 7 }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
});

test("SliverClient.lootRemove() forwards to rpc.lootRm()", async () => {
  const lootRm = jest.fn(async () => Empty.create({}));

  const client = new SliverClient(dummyConfig());
  (client as any).rpcClients.control = { lootRm };

  await client.lootRemove("loot-1", 5);
  expect(lootRm).toHaveBeenCalledWith({ ID: "loot-1" } as Loot, expect.objectContaining({ signal: expect.any(AbortSignal) }));
});

test("WebContent distinguishes an empty replacement from a legacy metadata update", () => {
  const metadata = WebContent.decode(Buffer.alloc(0));
  expect(metadata.ReplaceContent).toBe(false);
  expect(WebContent.encode(metadata).finish()).toHaveLength(0);

  const replacement = WebContent.create({ ReplaceContent: true });
  const encoded = WebContent.encode(replacement).finish();
  // Field 10 is the only value on the wire when replacing content with zero bytes.
  expect(Buffer.from(encoded)).toEqual(Buffer.from([0x50, 0x01]));
  expect(WebContent.decode(encoded)).toMatchObject({ Content: Buffer.alloc(0), ReplaceContent: true });
});

test("SliverClient.websiteUpdateContent() forwards to rpc.websiteUpdateContent()", async () => {
  const websiteUpdateContent = jest.fn(async () => ({ ID: "w", Name: "w", Contents: {} }));

  const client = new SliverClient(dummyConfig());
  (client as any).rpcClients.artifact = { websiteUpdateContent };

  const wc = WebContent.create({
    ID: "c",
    WebsiteID: "w",
    Path: "/index.html",
    ContentType: "text/html",
    Content: Buffer.from("hi"),
  });

  await client.websiteUpdateContent("w", { "/index.html": wc }, 5);
  expect(websiteUpdateContent).toHaveBeenCalledWith(
    { Name: "w", Contents: { "/index.html": wc } },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

test("mutation RPCs with large responses use the artifact channel", async () => {
  const taskBytes = Buffer.alloc(RPC_MESSAGE_BUDGETS.control.maxReceiveBytes + 1, 0x41);
  const websiteBytes = Buffer.alloc(RPC_MESSAGE_BUDGETS.control.maxReceiveBytes + 1, 0x42);
  const returnedTask = BeaconTask.create({ ID: "task-large", Request: taskBytes });
  const returnedWebsite = {
    ID: "website-large",
    Name: "website-large",
    Contents: {
      "/remaining.bin": WebContent.create({ Path: "/remaining.bin", Content: websiteBytes }),
    },
  };
  const control = {
    cancelBeaconTask: jest.fn(),
    websiteRemoveContent: jest.fn(),
  };
  const artifact = {
    cancelBeaconTask: jest.fn(async () => returnedTask),
    websiteRemoveContent: jest.fn(async () => returnedWebsite),
  };
  const client = new SliverClient(dummyConfig());
  Object.assign((client as any).rpcClients, { control, artifact });

  try {
    await expect(client.cancelBeaconTask("task-large", 0)).resolves.toBe(returnedTask);
    await expect(client.websiteRemoveContent("website-large", ["/removed.bin"], 0))
      .resolves.toBe(returnedWebsite);
    expect(artifact.cancelBeaconTask).toHaveBeenCalledWith(
      { ID: "task-large" },
      { signal: expect.any(AbortSignal) },
    );
    expect(artifact.websiteRemoveContent).toHaveBeenCalledWith(
      { Name: "website-large", Paths: ["/removed.bin"] },
      { signal: expect.any(AbortSignal) },
    );
    expect(control.cancelBeaconTask).not.toHaveBeenCalled();
    expect(control.websiteRemoveContent).not.toHaveBeenCalled();
  } finally {
    taskBytes.fill(0);
    websiteBytes.fill(0);
  }
});

test("SliverClient.generateSpoofMetadata() forwards to rpc.generateSpoofMetadata()", async () => {
  const generateSpoofMetadata = jest.fn(async () => Empty.create({}));

  const client = new SliverClient(dummyConfig());
  (client as any).rpcClients.artifact = { generateSpoofMetadata };

  const req: GenerateSpoofMetadataReq = {
    ImplantBuildID: "build-1",
    ImplantName: "implant-1",
    ResourceID: "42",
  };

  await client.generateSpoofMetadata(req, 5);
  expect(generateSpoofMetadata).toHaveBeenCalledWith(
    req,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

test("InteractiveBeacon.lsTask().wait() decodes beacon task results", async () => {
  const taskId = "task-1";
  const beaconId = "beacon-1";

  const events$ = new Subject<Event>();

  const lsRespBytes = Buffer.from(Ls.encode(Ls.create({ Path: "/tmp", Exists: true })).finish());

  const rpc = {
    ls: jest.fn(async () =>
      Ls.create({
        Response: { Err: "", Async: true, BeaconID: beaconId, TaskID: taskId },
      }),
    ),
    getBeaconTaskContent: jest.fn(async () =>
      BeaconTask.create({
        ID: taskId,
        Response: lsRespBytes,
      }),
    ),
  };

  // Preserve the v1 constructor while SliverClient-created wrappers use the
  // dedicated artifact and task-content clients.
  const beacon = new InteractiveBeacon(rpc as any, events$.asObservable(), beaconId);
  const task = await beacon.lsTask(".", 5);

  const wait = task.wait(5);

  // Emit a taskresult event that includes the task id after wait() has subscribed.
  events$.next({
    EventType: SliverClient.EVENT_BEACON_TASKRESULT,
    Data: Buffer.from(BeaconTask.encode(BeaconTask.create({ ID: taskId })).finish()),
    Err: "",
  });

  const ls = await wait;
  expect(ls.Path).toBe("/tmp");

  expect(rpc.ls).toHaveBeenCalledTimes(1);
  expect(rpc.getBeaconTaskContent).toHaveBeenCalledWith(
    { ID: taskId },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

test("InteractiveBeacon.download fetches a completed queued task after an early result event", async () => {
  const taskId = "download-task";
  const beaconId = "beacon-download";
  const payload = Buffer.from("bounded beacon download\n");
  const taskResponse = Buffer.from(Download.encode(Download.create({
    Path: "/tmp/fixture.txt",
    Exists: true,
    IsDir: false,
    Data: Buffer.from(payload),
    Response: { Err: "" },
  })).finish());
  const events$ = new Subject<Event>();
  const rpc = {
    download: jest.fn(async () => {
      events$.next(Event.create({
        EventType: SliverClient.EVENT_BEACON_TASKRESULT,
        Data: Buffer.from(BeaconTask.encode(BeaconTask.create({ ID: taskId })).finish()),
      }));
      return Download.create({
        Response: { Err: "", Async: true, BeaconID: beaconId, TaskID: taskId },
      });
    }),
    getBeaconTaskContent: jest.fn(async () => BeaconTask.create({
      ID: taskId,
      BeaconID: beaconId,
      State: "completed",
      Response: taskResponse,
    })),
  };
  const beacon = new InteractiveBeacon(rpc as any, events$.asObservable(), beaconId);

  await expect(beacon.download("/tmp/fixture.txt", 5)).resolves.toEqual(payload);
  expect(rpc.download).toHaveBeenCalledWith(
    expect.objectContaining({
      Path: "/tmp/fixture.txt",
      MaxBytes: String(BEACON_TASK_MAX_PAYLOAD_BYTES + 1),
      RestrictedToFile: true,
      Request: expect.objectContaining({ Async: true, BeaconID: beaconId }),
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(rpc.getBeaconTaskContent).toHaveBeenCalledWith(
    { ID: taskId },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(taskResponse.every((byte) => byte === 0)).toBe(true);
});

test("InteractiveBeacon.download rejects over-limit task content and wipes its serialized response", async () => {
  const taskId = "oversized-download-task";
  const taskResponse = Buffer.from(Download.encode(Download.create({
    Path: "/tmp/oversized.bin",
    Exists: true,
    Data: Buffer.alloc(BEACON_TASK_MAX_PAYLOAD_BYTES + 1, 0x41),
    Response: { Err: "" },
  })).finish());
  const rpc = {
    download: jest.fn(async () => Download.create({
      Response: { Async: true, BeaconID: "beacon", TaskID: taskId },
    })),
    getBeaconTaskContent: jest.fn(async () => BeaconTask.create({
      ID: taskId,
      State: "completed",
      Response: taskResponse,
    })),
  };
  const beacon = new InteractiveBeacon(rpc as any, new Subject<Event>(), "beacon");

  await expect(beacon.download("/tmp/oversized.bin", 5)).rejects.toThrow(
    `Download exceeds the ${BEACON_TASK_MAX_PAYLOAD_BYTES}-byte decoded limit`,
  );
  expect(taskResponse.every((byte) => byte === 0)).toBe(true);
});

test("InteractiveBeacon rejects canceled task content instead of decoding an empty result", async () => {
  const rpc = {
    ls: jest.fn(async () => Ls.create({
      Response: { Async: true, BeaconID: "beacon", TaskID: "canceled-task" },
    })),
    getBeaconTaskContent: jest.fn(async () => BeaconTask.create({
      ID: "canceled-task",
      State: "canceled",
    })),
  };
  const beacon = new InteractiveBeacon(rpc as any, new Subject<Event>(), "beacon");
  const task = await beacon.lsTask(".", 5);

  await expect(task.wait(5)).rejects.toThrow("Beacon task canceled-task ended in state canceled");
});

test("InteractiveBeacon rejects a completed task with an empty response", async () => {
  const rpc = {
    ls: jest.fn(async () => Ls.create({
      Response: { Async: true, BeaconID: "beacon", TaskID: "empty-task" },
    })),
    getBeaconTaskContent: jest.fn(async () => BeaconTask.create({
      ID: "empty-task",
      State: "completed",
    })),
  };
  const beacon = new InteractiveBeacon(rpc as any, new Subject<Event>(), "beacon");
  const task = await beacon.lsTask(".", 5);

  await expect(task.wait(5)).rejects.toThrow("Beacon task empty-task returned an empty response");
});

test("InteractiveBeacon clears its timers after a synchronous event-stream error", async () => {
  jest.useFakeTimers();
  try {
    const rpc = {
      ls: jest.fn(async () => Ls.create({
        Response: { Async: true, BeaconID: "beacon", TaskID: "stream-error-task" },
      })),
      getBeaconTaskContent: jest.fn(),
    };
    const beacon = new InteractiveBeacon(
      rpc as any,
      throwError(() => new Error("event stream failed")),
      "beacon",
    );
    const task = await beacon.lsTask(".", 5);

    await expect(task.wait(5)).rejects.toThrow("event stream failed");
    expect(jest.getTimerCount()).toBe(0);
    expect(rpc.getBeaconTaskContent).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test("InteractiveBeacon polls task content when no result event arrives", async () => {
  jest.useFakeTimers();
  try {
    const response = Buffer.from(Ls.encode(Ls.create({ Path: "/polled", Exists: true })).finish());
    const rpc = {
      ls: jest.fn(async () => Ls.create({
        Response: { Async: true, BeaconID: "beacon", TaskID: "polled-task" },
      })),
      getBeaconTaskContent: jest
        .fn()
        .mockResolvedValueOnce(BeaconTask.create({ ID: "polled-task", State: "sent" }))
        .mockResolvedValueOnce(BeaconTask.create({
          ID: "polled-task",
          State: "completed",
          Response: response,
        })),
    };
    const beacon = new InteractiveBeacon(rpc as any, new Subject<Event>(), "beacon");
    const task = await beacon.lsTask(".", 5);
    const wait = task.wait(5);

    await jest.advanceTimersByTimeAsync(0);
    expect(rpc.getBeaconTaskContent).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(wait).resolves.toMatchObject({ Path: "/polled" });
    expect(rpc.getBeaconTaskContent).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

test("InteractiveBeacon aborts an in-flight task fetch at the overall wait deadline", async () => {
  jest.useFakeTimers();
  try {
    let fetchSignal: AbortSignal | undefined;
    const rpc = {
      ls: jest.fn(async () => Ls.create({
        Response: { Async: true, BeaconID: "beacon", TaskID: "stalled-task" },
      })),
      getBeaconTaskContent: jest.fn((_request: unknown, options: { signal: AbortSignal }) => {
        fetchSignal = options.signal;
        return new Promise<BeaconTask>((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }),
    };
    const beacon = new InteractiveBeacon(rpc as any, new Subject<Event>(), "beacon");
    const task = await beacon.lsTask(".", 1);
    const wait = task.wait(1);
    const timedOut = expect(wait).rejects.toThrow(
      "Timeout waiting for beacon task result: stalled-task",
    );

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchSignal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1_000);
    await timedOut;
    expect(fetchSignal?.aborted).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

test("SliverClient-created beacons fetch results only through the task-content channel", async () => {
  const taskId = "budgeted-task";
  const response = Buffer.from(Ls.encode(Ls.create({ Path: "/budgeted", Exists: true })).finish());
  const taskResult = Event.create({
    EventType: SliverClient.EVENT_BEACON_TASKRESULT,
    Data: Buffer.from(BeaconTask.encode(BeaconTask.create({ ID: taskId })).finish()),
  });
  const control = {
    ls: jest.fn(async () => Ls.create({ Response: { Async: true, BeaconID: "beacon", TaskID: taskId } })),
  };
  const artifact = { getBeaconTaskContent: jest.fn() };
  const taskContent = {
    getBeaconTaskContent: jest.fn(async () => BeaconTask.create({ ID: taskId, Response: response })),
  };
  const client = new SliverClient(dummyConfig());
  Object.assign((client as any).rpcClients, {
    control,
    artifact,
    "task-content": taskContent,
  });

  const task = await client.interactBeacon("beacon").lsTask(".", 0);
  const wait = task.wait(0);
  (client as any).eventSubject.next(taskResult);
  await expect(wait).resolves.toMatchObject({ Path: "/budgeted" });
  expect(taskContent.getBeaconTaskContent).toHaveBeenCalledTimes(1);
  expect(artifact.getBeaconTaskContent).not.toHaveBeenCalled();
});

test("InteractiveBeacon accepts a synchronous task-result source with no deadline", async () => {
  const taskId = "sync-task";
  const response = Buffer.from(Ls.encode(Ls.create({ Path: "/sync", Exists: true })).finish());
  const rpc = {
    ls: jest.fn(async () => Ls.create({ Response: { Async: true, BeaconID: "beacon", TaskID: taskId } })),
    getBeaconTaskContent: jest.fn(async () => BeaconTask.create({ ID: taskId, Response: response })),
  };
  const event = {
    EventType: SliverClient.EVENT_BEACON_TASKRESULT,
    Data: Buffer.from(BeaconTask.encode(BeaconTask.create({ ID: taskId })).finish()),
    Err: "",
  };
  const beacon = new InteractiveBeacon(rpc as any, of(event), "beacon");

  const task = await beacon.lsTask(".", 0);
  await expect(task.wait(0)).resolves.toMatchObject({ Path: "/sync" });
});

test("InteractiveBeacon validates task wait deadlines before subscribing", async () => {
  const taskResult$ = new Subject<Event>();
  const rpc = {
    ls: jest.fn(async () => Ls.create({ Response: { Async: true, BeaconID: "beacon", TaskID: "task" } })),
    getBeaconTaskContent: jest.fn(),
  };
  const beacon = new InteractiveBeacon(rpc as any, taskResult$, "beacon");
  const task = await beacon.lsTask(".", 1);

  await expect(task.wait(-1)).rejects.toBeInstanceOf(RangeError);
  await expect(task.wait(0.5)).rejects.toBeInstanceOf(RangeError);
  expect(taskResult$.observed).toBe(false);
  expect(rpc.getBeaconTaskContent).not.toHaveBeenCalled();
});

test("InteractiveSession preserves the v1 constructor signature", async () => {
  const ping = jest.fn(async () => ({ Nonce: 7 }));
  const session = new InteractiveSession({ ping } as any, {} as any, "session-1");

  await session.ping(7, 5);

  expect(ping).toHaveBeenCalledWith(
    {
      Nonce: 7,
      Request: expect.objectContaining({ SessionID: "session-1", BeaconID: "" }),
    },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

test("InteractiveSession routes response-bearing execute separately from control", async () => {
  const control = { execute: jest.fn(async () => ({})) };
  const artifact = { execute: jest.fn(async () => ({})) };
  const responseArtifact = { execute: jest.fn(async () => ({})) };
  const session = new InteractiveSession(
    control as any,
    artifact as any,
    responseArtifact as any,
    {} as any,
    "session-response",
  );

  await session.execute("/usr/bin/printf", ["large"], true, 0);
  await session.execute("/usr/bin/true", [], false, 0);

  expect(responseArtifact.execute).toHaveBeenCalledWith(
    expect.objectContaining({
      Path: "/usr/bin/printf",
      Output: true,
      Request: expect.objectContaining({ Async: false, SessionID: "session-response" }),
    }),
    { signal: expect.any(AbortSignal) },
  );
  expect(control.execute).toHaveBeenCalledWith(
    expect.objectContaining({ Path: "/usr/bin/true", Output: false }),
    { signal: expect.any(AbortSignal) },
  );
  expect(artifact.execute).not.toHaveBeenCalled();
});
