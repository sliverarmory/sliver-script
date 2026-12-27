import {
  createChannel,
  createClient,
  createServer,
  ServerError,
  Status,
  type Channel,
  type Server,
  type ServiceImplementation,
} from "nice-grpc";
import { firstValueFrom, take, timeout, toArray } from "rxjs";

import { SliverClient } from "../client";
import { rpcMessageChannelOptions } from "../messageBudget";
import { Event } from "../pb/clientpb/client";
import {
  ChatChannel,
  ChatEvent,
  ChatEventType,
  ChatHistory,
  ChatReadState,
  type ChatUpdateChannelReq,
} from "../pb/clientpb/chat";
import { SliverRPCDefinition } from "../pb/rpcpb/services";

const channelId = "e648e821-99f1-437c-9633-a08d4db607bb";
const largeId = "9223372036854775807";
const definition = {
  ...SliverRPCDefinition,
  methods: {
    chatUpdateChannel: SliverRPCDefinition.methods.chatUpdateChannel,
    chatGetHistory: SliverRPCDefinition.methods.chatGetHistory,
    chatMarkRead: SliverRPCDefinition.methods.chatMarkRead,
    chatSendMessage: SliverRPCDefinition.methods.chatSendMessage,
    events: SliverRPCDefinition.methods.events,
  },
} as const;

let server: Server | undefined;
let transport: Channel | undefined;
let client: SliverClient | undefined;

afterEach(async () => {
  await client?.disconnect();
  transport?.close();
  server?.forceShutdown();
  client = undefined;
  transport = undefined;
  server = undefined;
});

async function connect(implementation: Partial<ServiceImplementation<typeof definition>>): Promise<SliverClient> {
  server = createServer();
  server.add(definition, {
    chatUpdateChannel: async () => ChatChannel.create(),
    chatGetHistory: async () => ChatHistory.create(),
    chatMarkRead: async () => ChatReadState.create(),
    chatSendMessage: async () => ChatEvent.create(),
    events: async function* () {},
    ...implementation,
  });
  const port = await server.listen("127.0.0.1:0");
  transport = createChannel(`127.0.0.1:${port}`, undefined, rpcMessageChannelOptions("control"));
  const rpc = createClient(SliverRPCDefinition, transport);
  client = new SliverClient({
    operator: "test", token: "token", lhost: "127.0.0.1", lport: port,
    ca_certificate: "", certificate: "", private_key: "",
  });
  Object.assign((client as any).rpcClients, { control: rpc, inventory: rpc });
  return client;
}

test("channel updates preserve absent fields versus explicit empty, false and zero on the protobuf wire", async () => {
  const requests: ChatUpdateChannelReq[] = [];
  const connected = await connect({
    chatUpdateChannel: async (request) => {
      requests.push(request);
      return ChatChannel.create({ ID: request.ChannelID, Topic: request.Topic });
    },
  });

  await connected.chatUpdateChannel(channelId, { topic: "new topic" });
  await connected.chatUpdateChannel(channelId, {
    topic: "", private: false, inviteOnly: false, moderated: false, topicRestricted: false, memberLimit: 0,
  });

  expect(requests).toEqual([
    {
      ChannelID: channelId, Topic: "new topic", Private: undefined, InviteOnly: undefined,
      Moderated: undefined, TopicRestricted: undefined, MemberLimit: undefined,
    },
    {
      ChannelID: channelId, Topic: "", Private: false, InviteOnly: false,
      Moderated: false, TopicRestricted: false, MemberLimit: 0,
    },
  ]);
});

test("history and read cursors retain full 64-bit precision over gRPC", async () => {
  let requestedCursor = "";
  let readCursor = "";
  const readState = ChatReadState.create({ ChannelID: channelId, LastReadID: largeId, LastEventID: largeId, UnreadCount: "9007199254740993" });
  const connected = await connect({
    chatGetHistory: async (request) => {
      requestedCursor = request.AfterID;
      return ChatHistory.create({
        Events: [{ ID: largeId, ChannelID: channelId, CreatedAt: "1735689600000" }],
        HasMore: true,
        ReadState: readState,
      });
    },
    chatMarkRead: async (request) => {
      readCursor = request.ThroughID;
      return readState;
    },
  });

  const history = await connected.chatGetHistory({ channelId }, { afterId: largeId });
  const marked = await connected.chatMarkRead({ channelId }, largeId);

  expect(requestedCursor).toBe(largeId);
  expect(readCursor).toBe(largeId);
  expect(history.Events[0].ID).toBe(largeId);
  expect(history.Events[0].CreatedAt).toBe("1735689600000");
  expect(history.HasMore).toBe(true);
  expect(history.ReadState).toEqual(readState);
  expect(marked).toEqual(readState);
});

test("server status codes propagate through a real chat RPC", async () => {
  const connected = await connect({
    chatSendMessage: async () => {
      throw new ServerError(Status.PERMISSION_DENIED, "channel permission denied");
    },
  });

  await expect(connected.chatSendMessage({ channelId }, "message")).rejects.toMatchObject({
    code: Status.PERMISSION_DENIED,
    details: "channel permission denied",
  });
});

test("chat$ decodes durable and ephemeral events and disconnect cancels the shared stream", async () => {
  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => { resolveStopped = resolve; });
  const message = ChatEvent.create({ ID: largeId, ChannelID: channelId, Body: "wire message" });
  const read = ChatEvent.create({
    Type: ChatEventType.CHAT_EVENT_TYPE_READ_STATE,
    ReadState: { ChannelID: channelId, LastReadID: largeId },
  });
  const connected = await connect({
    events: async function* (_request, context) {
      try {
        yield Event.create({ EventType: "job-started" });
        yield Event.create({ EventType: "operator-chat", Chat: message });
        yield Event.create({ EventType: "operator-chat", Chat: read });
        await new Promise<void>((resolve) => {
          if (context.signal.aborted) resolve();
          else context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        resolveStopped();
      }
    },
  });
  const received = firstValueFrom(connected.chat$.pipe(take(2), toArray(), timeout(3000)));
  (connected as any).eventsAbort = new AbortController();
  (connected as any).startEventsStream();

  expect(await received).toEqual([message, read]);
  await connected.disconnect();
  await stopped;
  expect(connected.isConnected).toBe(false);
});
