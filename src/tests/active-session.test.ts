import { SliverClient } from "../client";
import { Session, Sessions } from "../pb/clientpb/client";

const config = {
  operator: "test", token: "token", lhost: "localhost", lport: 31337,
  ca_certificate: "", certificate: "", private_key: "",
};

test("active session selection and clearing preserve the explicit server request", async () => {
  const setActiveSession = jest.fn(async (_request: unknown, _options: unknown) => ({}));
  const client = new SliverClient(config);
  (client as any).rpcClients.control = { setActiveSession };
  await client.setActiveSession("session-1", 0);
  await client.setActiveSession();
  expect(setActiveSession.mock.calls.map(([request]) => request)).toEqual([
    { SessionID: "session-1" }, { SessionID: "" },
  ]);
  expect(setActiveSession.mock.calls[0][1]).toEqual({ signal: expect.any(AbortSignal) });
  expect(() => client.setActiveSession("   ")).toThrow("Session id");
  await expect(client.setActiveSession("session-1", -1)).rejects.toThrow("Timeout");
  expect(setActiveSession).toHaveBeenCalledTimes(2);
});

test("active operator inventory survives protobuf decoding and the sessions helper", async () => {
  const sessions = Sessions.decode(Sessions.encode(Sessions.create({
    Sessions: [Session.create({ ID: "session-1", ActiveOperators: ["alice", "bob"] })],
  })).finish());
  const client = new SliverClient(config);
  (client as any).rpcClients.inventory = { getSessions: async () => sessions };
  expect((await client.sessions())[0].ActiveOperators).toEqual(["alice", "bob"]);
});

test("active session errors remain visible to callers", async () => {
  const client = new SliverClient(config);
  await expect(client.setActiveSession("session-1")).rejects.toThrow("not connected");
  const error = new Error("invalid session id");
  (client as any).rpcClients.control = { setActiveSession: async () => { throw error; } };
  await expect(client.setActiveSession("missing")).rejects.toBe(error);
});

test("active-session selection honors cancellable operation options before dispatch", async () => {
  const setActiveSession = jest.fn(async () => ({}));
  const client = new SliverClient(config);
  (client as any).rpcClients.control = { setActiveSession };
  const owner = new AbortController();
  owner.abort("selection changed");
  await expect(client.setActiveSession("session-1", { signal: owner.signal })).rejects.toMatchObject({
    name: "OperationAbortedError", cause: "selection changed",
  });
  expect(setActiveSession).not.toHaveBeenCalled();
});
