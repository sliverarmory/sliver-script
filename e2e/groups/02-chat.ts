import assert from "node:assert/strict";

import type { chatpb } from "../../lib";
import type { E2ESuiteContext } from "../context";
import { waitForOnlineOperator } from "../support";

const sliverScript = require("../../../lib") as typeof import("../../lib");

export const name = "02-chat";

/** Exercises durable chat state and authenticated event delivery without implants. */
export async function run(context: E2ESuiteContext): Promise<void> {
  const { client, environment } = context;
  const { ChatEventType, ChatMessageKind, ChatRole } = sliverScript.chatpb;
  const delivered: chatpb.ChatEvent[] = [];
  const subscription = client.chat$.subscribe((event) => delivered.push(event));
  const marker = `chat-e2e-${Date.now()}`;
  let failure: unknown;
  try {
    await waitForOnlineOperator(client, environment.operator);
    const opened = await client.chatOpen();
    assert.ok(opened.DefaultChannel, "chat open enrolls the actor in #default");
    assert.equal(opened.DefaultChannel.Name, "#default");
    assert.equal((await client.chatOpen()).DefaultChannel?.ID, opened.DefaultChannel.ID, "chat open is idempotent");

    const channel = await client.chatCreateChannel(`#${marker}`, {
      topic: "initial topic", private: true, inviteOnly: true,
      moderated: true, topicRestricted: true, memberLimit: 5,
    });
    const target = { channelId: channel.ID };
    assert.equal(channel.Name, `#${marker}`);
    assert.equal(channel.Members.find((member) => member.OperatorName === environment.operator)?.Role, ChatRole.CHAT_ROLE_OWNER);
    assert.equal((await client.chatJoinChannel(channel.ID)).ID, channel.ID, "joining an existing membership is idempotent");

    const updated = await client.chatUpdateChannel(channel.ID, {
      topic: "", private: false, inviteOnly: false, moderated: false, topicRestricted: false, memberLimit: 0,
    });
    assert.equal(updated.Topic, "", "optional empty topic clears stored state");
    for (const field of ["Private", "InviteOnly", "Moderated", "TopicRestricted"] as const) {
      assert.equal(updated[field], false, `optional false ${field} clears stored state`);
    }
    assert.equal(updated.MemberLimit, 0, "optional zero member limit restores the server cap");
    assert.equal((await client.chatGetChannel(channel.ID)).Name, channel.Name);
    assert.ok((await client.chatListChannels({ limit: 200 })).Channels.some((candidate) => candidate.ID === channel.ID));
    assert.deepEqual((await client.chatListBans(channel.ID)).Bans, []);

    const sent: chatpb.ChatEvent[] = [];
    for (const kind of [ChatMessageKind.CHAT_MESSAGE_KIND_MESSAGE, ChatMessageKind.CHAT_MESSAGE_KIND_NOTICE, ChatMessageKind.CHAT_MESSAGE_KIND_ACTION]) {
      const cursor = context.eventCursor();
      const message = await client.chatSendMessage(target, `${marker} kind ${kind}`, kind);
      assert.equal(message.ActorName, environment.operator, "server authors the sender identity");
      assert.equal(message.MessageKind, kind);
      assert.ok(BigInt(message.ID) > 0n && BigInt(message.CreatedAt) > 0n);
      const event = await context.waitForEvent(cursor, (event) => event.EventType === "operator-chat" && event.Chat?.ID === message.ID, 30_000, "chat message delivery");
      assert.deepEqual(event.Chat, message, "RPC and event stream return the same authored message");
      assert.ok(delivered.some((candidate) => candidate.ID === message.ID), "chat$ emits the authenticated message");
      sent.push(message);
    }

    const latest = await client.chatGetHistory(target, { limit: 2 });
    assert.equal(latest.HasMore, true);
    assert.deepEqual(latest.Events.map((event) => event.ID), sent.slice(1).map((event) => event.ID), "newest history page is chronological");
    const forward = await client.chatGetHistory(target, { afterId: sent[0].ID, limit: 200 });
    assert.deepEqual(forward.Events.map((event) => event.ID), sent.slice(1).map((event) => event.ID), "forward cursor is exclusive");
    const backward = await client.chatGetHistory(target, { beforeId: sent[2].ID, limit: 1 });
    assert.deepEqual(backward.Events.map((event) => event.ID), [sent[1].ID], "backward cursor is exclusive");

    const search = await client.chatSearch(marker, { target, actorName: environment.operator, limit: 1 });
    assert.equal(search.HasMore, true);
    assert.deepEqual(search.Events.map((event) => event.ID), [sent[2].ID]);
    assert.equal(search.NextBeforeID, sent[2].ID);
    const older = await client.chatSearch(marker, { target, beforeId: search.NextBeforeID, limit: 200 });
    assert.deepEqual(older.Events.map((event) => event.ID), sent.slice(0, 2).map((event) => event.ID));

    const readCursor = context.eventCursor();
    const read = await client.chatMarkRead(target, sent[2].ID);
    assert.equal(read.LastReadID, sent[2].ID);
    assert.equal(read.UnreadCount, "0", "the sender's own messages are not unread");
    const readEvent = await context.waitForEvent(readCursor, (event) => event.Chat?.Type === ChatEventType.CHAT_EVENT_TYPE_READ_STATE && event.Chat.ReadState?.ChannelID === channel.ID, 30_000, "private chat read-state delivery");
    assert.equal(readEvent.Chat?.ID, "0", "private read updates have no durable event ID");
    assert.equal(readEvent.Chat?.ReadState?.LastReadID, sent[2].ID);
    assert.equal((await client.chatMarkRead(target, sent[0].ID)).LastReadID, sent[2].ID, "read markers never rewind");

    const direct = await client.chatSendMessage({ operatorName: environment.operator }, `${marker} self DM`);
    assert.equal(direct.ChannelID, "");
    assert.equal(direct.TargetName, environment.operator);
    assert.ok((await client.chatListDMs({ limit: 200 })).Conversations.some((conversation) => conversation.OperatorName === environment.operator && conversation.LastEventID === direct.ID));
    assert.ok((await client.chatGetHistory({ operatorName: environment.operator })).Events.some((event) => event.ID === direct.ID));
    assert.equal((await client.chatMarkRead({ operatorName: environment.operator }, direct.ID)).LastReadID, direct.ID);

    const away = await client.chatSetAway(`${marker} away`);
    assert.equal(away.OperatorName, environment.operator);
    assert.equal(away.Online, true);
    assert.equal((await client.chatGetPresence()).AwayMessage, `${marker} away`);
    assert.equal((await client.chatGetPresence(environment.operator)).OperatorName, environment.operator);
    assert.equal((await client.chatSetAway()).AwayMessage, "", "empty away clears presence");

    await client.chatPartChannel(opened.DefaultChannel.ID, "E2E part");
    assert.equal((await client.chatOpen()).DefaultChannel, undefined, "opening chat does not reenroll an operator who parted");
    const rejoined = await client.chatJoinChannel(opened.DefaultChannel.ID);
    assert.ok(rejoined.Members.some((member) => member.OperatorName === environment.operator), "explicit join restores membership");
  } catch (error) {
    failure = error;
  } finally {
    subscription.unsubscribe();
    try {
      await client.chatSetAway();
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], "Chat E2E and away cleanup failed") : error;
    }
  }
  if (failure) throw failure;
}
