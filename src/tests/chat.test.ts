import { ClientError, Status } from "nice-grpc";
import { OperationAbortedError, OperationTimeoutError } from "../internal/timeout";

import { SliverClient } from "../client";
import type { SliverClientConfig } from "../config";
import { Event } from "../pb/clientpb/client";
import { SliverRPCDefinition } from "../pb/rpcpb/services";
import {
  ChatBans,
  ChatChannel,
  ChatChannels,
  ChatDMs,
  ChatEvent,
  ChatEventType,
  ChatHistory,
  ChatMessageKind,
  ChatOpenState,
  ChatPresence,
  ChatReadState,
  ChatRole,
  ChatSearchResults,
} from "../pb/clientpb/chat";

const channelId = "e648e821-99f1-437c-9633-a08d4db607bb";
const largeId = "9007199254740993";
const operatorName = "Alice";
const callOptions = { signal: expect.any(AbortSignal) };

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

function clientWithRpc(domain: "control" | "inventory", rpc: Record<string, unknown>): SliverClient {
  const client = new SliverClient(dummyConfig());
  Object.assign((client as any).rpcClients, { [domain]: rpc });
  return client;
}

interface WrapperCase {
  name: string;
  domain: "control" | "inventory";
  invoke(client: SliverClient): Promise<unknown>;
  request: Record<string, unknown>;
  response: unknown;
  empty?: boolean;
}

const channel = ChatChannel.create({ ID: channelId, Name: "#operations", LastEventID: largeId });
const readState = ChatReadState.create({ ChannelID: channelId, LastReadID: largeId, UnreadCount: "17" });
const chatEvent = ChatEvent.create({ ID: largeId, ChannelID: channelId, Body: "hello", ActorName: operatorName });

const wrappers: WrapperCase[] = [
  {
    name: "chatCreateChannel", domain: "control",
    invoke: (client) => client.chatCreateChannel("#Operations", {
      topic: "handoff", private: true, inviteOnly: true, moderated: true, topicRestricted: true, memberLimit: 23,
    }, 0),
    request: { Name: "#Operations", Topic: "handoff", Private: true, InviteOnly: true, Moderated: true, TopicRestricted: true, MemberLimit: 23 },
    response: channel,
  },
  {
    name: "chatListChannels", domain: "inventory",
    invoke: (client) => client.chatListChannels({ afterName: "#alpha", limit: 23 }, 0),
    request: { AfterName: "#alpha", Limit: 23 },
    response: ChatChannels.create({ Channels: [channel], NextName: "#operations" }),
  },
  {
    name: "chatGetChannel", domain: "control",
    invoke: (client) => client.chatGetChannel(channelId, 0),
    request: { ChannelID: channelId }, response: channel,
  },
  {
    name: "chatUpdateChannel", domain: "control",
    invoke: (client) => client.chatUpdateChannel(channelId, { topic: "", private: false, inviteOnly: false, moderated: false, topicRestricted: false, memberLimit: 0 }, 0),
    request: { ChannelID: channelId, Topic: "", Private: false, InviteOnly: false, Moderated: false, TopicRestricted: false, MemberLimit: 0 },
    response: channel,
  },
  {
    name: "chatJoinChannel", domain: "control",
    invoke: (client) => client.chatJoinChannel(channelId, 0),
    request: { ChannelID: channelId }, response: channel,
  },
  {
    name: "chatPartChannel", domain: "control",
    invoke: (client) => client.chatPartChannel(channelId, "shift ended", 0),
    request: { ChannelID: channelId, Reason: "shift ended" }, response: {}, empty: true,
  },
  {
    name: "chatSetMemberRole", domain: "control",
    invoke: (client) => client.chatSetMemberRole(channelId, operatorName, ChatRole.CHAT_ROLE_VOICE, "handoff", 0),
    request: { ChannelID: channelId, OperatorName: operatorName, Role: ChatRole.CHAT_ROLE_VOICE, Reason: "handoff" }, response: {}, empty: true,
  },
  ...(["chatInvite", "chatKick", "chatBan", "chatUnban"] as const).map((name) => ({
    name, domain: "control" as const,
    invoke: (client: SliverClient) => client[name](channelId, operatorName, "operator reason", 0),
    request: { ChannelID: channelId, OperatorName: operatorName, Reason: "operator reason" },
    response: {}, empty: true,
  })),
  {
    name: "chatListBans", domain: "inventory",
    invoke: (client) => client.chatListBans(channelId, 0),
    request: { ChannelID: channelId }, response: ChatBans.create({ Bans: [{ OperatorName: operatorName, Reason: "reason" }] }),
  },
  {
    name: "chatSendMessage", domain: "control",
    invoke: (client) => client.chatSendMessage({ operatorName }, "hello", ChatMessageKind.CHAT_MESSAGE_KIND_NOTICE, 0),
    request: { ChannelID: "", OperatorName: operatorName, Body: "hello", Kind: ChatMessageKind.CHAT_MESSAGE_KIND_NOTICE }, response: chatEvent,
  },
  {
    name: "chatGetHistory", domain: "inventory",
    invoke: (client) => client.chatGetHistory({ channelId }, { afterId: largeId, limit: 23 }, 0),
    request: { ChannelID: channelId, OperatorName: "", AfterID: largeId, BeforeID: "0", Limit: 23 },
    response: ChatHistory.create({ Events: [chatEvent], HasMore: true, ReadState: readState }),
  },
  {
    name: "chatListDMs", domain: "inventory",
    invoke: (client) => client.chatListDMs({ afterName: "Alice", limit: 23 }, 0),
    request: { AfterName: "Alice", Limit: 23 },
    response: ChatDMs.create({ Conversations: [{ OperatorName: "Bob", LastEventID: largeId, ReadState: readState }], NextName: "Bob" }),
  },
  {
    name: "chatSetAway", domain: "control",
    invoke: (client) => client.chatSetAway("handoff", 0),
    request: { Message: "handoff" }, response: ChatPresence.create({ OperatorName: operatorName, Online: true, AwayMessage: "handoff" }),
  },
  {
    name: "chatGetPresence", domain: "control",
    invoke: (client) => client.chatGetPresence(operatorName, 0),
    request: { OperatorName: operatorName }, response: ChatPresence.create({ OperatorName: operatorName, Online: false }),
  },
  {
    name: "chatMarkRead", domain: "control",
    invoke: (client) => client.chatMarkRead({ operatorName }, largeId, 0),
    request: { ChannelID: "", OperatorName: operatorName, ThroughID: largeId }, response: readState,
  },
  {
    name: "chatSearch", domain: "inventory",
    invoke: (client) => client.chatSearch("%literal_", { target: { channelId }, actorName: operatorName, afterTime: "1735689600000", beforeTime: "1735776000000", beforeId: largeId, limit: 23 }, 0),
    request: { ChannelID: channelId, OperatorName: "", Query: "%literal_", ActorName: operatorName, AfterTime: "1735689600000", BeforeTime: "1735776000000", BeforeID: largeId, Limit: 23 },
    response: ChatSearchResults.create({ Events: [chatEvent], HasMore: true, NextBeforeID: largeId }),
  },
  {
    name: "chatOpen", domain: "control",
    invoke: (client) => client.chatOpen(0), request: {}, response: ChatOpenState.create({ DefaultChannel: channel, Notice: "enrolled" }),
  },
];

describe("chat RPC feature coverage", () => {
  test("every generated chat RPC has an explicit public wrapper and request coverage", () => {
    const generatedMethods = Object.keys(SliverRPCDefinition.methods).filter((name) => name.startsWith("chat")).sort();
    expect(wrappers.map(({ name }) => name).sort()).toEqual(generatedMethods);
    for (const method of generatedMethods) {
      expect(Object.prototype.hasOwnProperty.call(SliverClient.prototype, method)).toBe(true);
      expect(typeof (SliverClient.prototype as any)[method]).toBe("function");
    }
  });

  test.each(wrappers)("$name preserves its request and response metadata", async (testCase) => {
    const rpc = jest.fn(async () => testCase.response);
    const client = clientWithRpc(testCase.domain, { [testCase.name]: rpc });

    const result = await testCase.invoke(client);

    expect(result).toBe(testCase.empty ? undefined : testCase.response);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining(testCase.request), callOptions);
  });

  test("default queries, away clearing and self presence leave server defaults intact", async () => {
    const rpc = {
      chatListChannels: jest.fn(async () => ChatChannels.create()),
      chatListDMs: jest.fn(async () => ChatDMs.create()),
      chatSetAway: jest.fn(async () => ChatPresence.create()),
      chatGetPresence: jest.fn(async () => ChatPresence.create()),
      chatSearch: jest.fn(async () => ChatSearchResults.create()),
      chatGetHistory: jest.fn(async () => ChatHistory.create()),
    };
    const client = clientWithRpc("control", rpc);
    (client as any).rpcClients.inventory = rpc;

    await client.chatListChannels();
    await client.chatListDMs();
    await client.chatSetAway();
    await client.chatGetPresence();
    await client.chatSearch("");
    await client.chatGetHistory({ operatorName });

    expect(rpc.chatListChannels).toHaveBeenCalledWith({ AfterName: "", Limit: 0 }, callOptions);
    expect(rpc.chatListDMs).toHaveBeenCalledWith({ AfterName: "", Limit: 0 }, callOptions);
    expect(rpc.chatSetAway).toHaveBeenCalledWith({ Message: "" }, callOptions);
    expect(rpc.chatGetPresence).toHaveBeenCalledWith({ OperatorName: "" }, callOptions);
    expect(rpc.chatSearch).toHaveBeenCalledWith({ ChannelID: "", OperatorName: "", Query: "", ActorName: "", AfterTime: "0", BeforeTime: "0", BeforeID: "0", Limit: 0 }, callOptions);
    expect(rpc.chatGetHistory).toHaveBeenCalledWith({ ChannelID: "", OperatorName: operatorName, AfterID: "0", BeforeID: "0", Limit: 0 }, callOptions);
  });

  test("a partial channel update leaves unrelated optional fields unset", async () => {
    const chatUpdateChannel = jest.fn(async () => channel);
    const client = clientWithRpc("control", { chatUpdateChannel });

    await client.chatUpdateChannel(channelId, { topic: "new topic" });

    const [request] = chatUpdateChannel.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(request).toMatchObject({ ChannelID: channelId, Topic: "new topic" });
    for (const field of ["Private", "InviteOnly", "Moderated", "TopicRestricted", "MemberLimit"]) {
      expect(request[field]).toBeUndefined();
    }
  });

  test.each([
    ChatMessageKind.CHAT_MESSAGE_KIND_MESSAGE,
    ChatMessageKind.CHAT_MESSAGE_KIND_NOTICE,
    ChatMessageKind.CHAT_MESSAGE_KIND_ACTION,
  ])("supports channel message kind %i without trimming message text", async (kind) => {
    const chatSendMessage = jest.fn(async () => chatEvent);
    const client = clientWithRpc("control", { chatSendMessage });
    const body = "  handoff\n\tready  ";

    await client.chatSendMessage({ channelId }, body, kind);

    expect(chatSendMessage).toHaveBeenCalledWith({ ChannelID: channelId, OperatorName: "", Body: body, Kind: kind }, callOptions);
  });

  test("server authorization errors are propagated without changing their status", async () => {
    const denied = new ClientError("/rpcpb.SliverRPC/ChatGetChannel", Status.PERMISSION_DENIED, "channel permission denied");
    const client = clientWithRpc("control", { chatGetChannel: jest.fn(async () => { throw denied; }) });

    await expect(client.chatGetChannel(channelId)).rejects.toBe(denied);
  });

  test("chat methods reject a disconnected client", async () => {
    const client = new SliverClient(dummyConfig());
    await expect(client.chatOpen()).rejects.toThrow("not connected");
    await expect(client.chatGetHistory({ channelId })).rejects.toThrow("not connected");
  });
});

describe("chat input boundaries", () => {
  const invalid: Array<[string, (client: SliverClient) => Promise<unknown>]> = [
    ["missing target", (client) => client.chatSendMessage({} as any, "message")],
    ["ambiguous target", (client) => client.chatSendMessage({ channelId, operatorName } as any, "message")],
    ["invalid channel ID", (client) => client.chatGetChannel("#name-is-not-an-id")],
    ["invalid channel name", (client) => client.chatCreateChannel("missing-hash")],
    ["oversized member limit", (client) => client.chatCreateChannel("#channel", { memberLimit: 1001 })],
    ["fractional member limit", (client) => client.chatUpdateChannel(channelId, { memberLimit: 1.5 })],
    ["oversized page", (client) => client.chatListChannels({ limit: 201 })],
    ["negative page", (client) => client.chatListDMs({ limit: -1 })],
    ["empty body", (client) => client.chatSendMessage({ channelId }, " \n\t")],
    ["message byte overflow", (client) => client.chatSendMessage({ channelId }, "é".repeat(2049))],
    ["metadata byte overflow", (client) => client.chatSetAway("é".repeat(257))],
    ["text control character", (client) => client.chatSendMessage({ channelId }, "message\u0000")],
    ["invalid UTF-16", (client) => client.chatSendMessage({ channelId }, "message\ud800")],
    ["invalid message kind", (client) => client.chatSendMessage({ channelId }, "message", 99 as ChatMessageKind)],
    ["invalid member role", (client) => client.chatSetMemberRole(channelId, operatorName, 99 as ChatRole)],
    ["empty operator", (client) => client.chatInvite(channelId, "")],
    ["operator byte overflow", (client) => client.chatGetPresence("é".repeat(65))],
    ["both history cursors", (client) => client.chatGetHistory({ channelId }, { afterId: "1", beforeId: "2" })],
    ["negative cursor", (client) => client.chatMarkRead({ channelId }, "-1")],
    ["out of range cursor", (client) => client.chatMarkRead({ channelId }, "9223372036854775808")],
    ["numeric cursor", (client) => client.chatMarkRead({ channelId }, 9007199254740992 as any)],
    ["fractional cursor", (client) => client.chatGetHistory({ channelId }, { beforeId: "1.5" })],
    ["reversed search times", (client) => client.chatSearch("find", { afterTime: "20", beforeTime: "10" })],
    ["negative search time", (client) => client.chatSearch("find", { afterTime: "-1" })],
    ["out of range search time", (client) => client.chatSearch("find", { beforeTime: "253402300800000" })],
    ["fractional timeout", (client) => client.chatOpen(0.5)],
  ];

  test.each(invalid)("rejects %s before making an RPC", async (_name, invoke) => {
    const called = jest.fn(async () => ({}));
    const rpc = Object.fromEntries(wrappers.map(({ name }) => [name, called]));
    const client = clientWithRpc("control", rpc);
    (client as any).rpcClients.inventory = rpc;

    await expect(invoke(client)).rejects.toThrow();
    expect(called).not.toHaveBeenCalled();
  });

  test("accepts exact byte boundaries and preserves case-sensitive operator identity", async () => {
    const chatSendMessage = jest.fn(async () => chatEvent);
    const chatSetAway = jest.fn(async () => ChatPresence.create());
    const client = clientWithRpc("control", { chatSendMessage, chatSetAway });

    await client.chatSendMessage({ operatorName: " Alice " }, "é".repeat(2048));
    await client.chatSetAway("é".repeat(256));

    expect(chatSendMessage).toHaveBeenCalledWith(expect.objectContaining({ OperatorName: " Alice ", Body: "é".repeat(2048) }), callOptions);
    expect(chatSetAway).toHaveBeenCalledWith({ Message: "é".repeat(256) }, callOptions);
  });

  test("the local timeout aborts an in-flight chat call and releases its timer", async () => {
    jest.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const client = clientWithRpc("control", {
        chatOpen: jest.fn((_request: unknown, options: { signal: AbortSignal }) => {
          signal = options.signal;
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("chat aborted")), { once: true });
          });
        }),
      });
      const pending = expect(client.chatOpen(1)).rejects.toBeInstanceOf(OperationTimeoutError);
      expect(signal?.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1000);
      await pending;

      expect(signal?.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("chat options support caller cancellation without dispatch or unrelated cancellation", async () => {
    const chatOpen = jest.fn(async () => ChatOpenState.create());
    const owner = new AbortController();
    owner.abort("cancel chat");
    const client = clientWithRpc("control", { chatOpen });
    await expect(client.chatOpen({ timeoutSeconds: 0, signal: owner.signal })).rejects.toMatchObject({
      name: "OperationAbortedError", cause: "cancel chat",
    });
    expect(chatOpen).not.toHaveBeenCalled();
    await expect(client.chatOpen({ timeoutSeconds: 0 })).resolves.toEqual(ChatOpenState.create());
  });

  test("chat caller cancellation settles an in-flight callback that ignores its signal", async () => {
    const owner = new AbortController();
    const client = clientWithRpc("control", {
      chatOpen: jest.fn(() => new Promise(() => undefined)),
    });
    const pending = expect(client.chatOpen({ timeoutSeconds: 0, signal: owner.signal }))
      .rejects.toBeInstanceOf(OperationAbortedError);
    owner.abort();
    await pending;
  });
});

test("chat$ exposes durable and private ephemeral chat payloads only", () => {
  const client = new SliverClient(dummyConfig());
  const received: ChatEvent[] = [];
  const subscription = client.chat$.subscribe((event) => received.push(event));
  const update = ChatEvent.create({ Type: ChatEventType.CHAT_EVENT_TYPE_READ_STATE, ReadState: readState });
  try {
    (client as any).eventSubject.next(Event.create({ EventType: "job-started" }));
    (client as any).eventSubject.next(Event.create({ EventType: "operator-chat" }));
    (client as any).eventSubject.next(Event.create({ EventType: "operator-chat", Chat: chatEvent }));
    (client as any).eventSubject.next(Event.create({ EventType: "operator-chat", Chat: update }));

    expect(received).toEqual([chatEvent, update]);
    expect(received[0].ID).toBe(largeId);
    expect(received[1].ID).toBe("0");
    expect(received[1].ReadState?.UnreadCount).toBe("17");
  } finally {
    subscription.unsubscribe();
  }
});
