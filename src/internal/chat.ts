import type { ChatChannelOptions, ChatTarget } from "../chat";

const MAX_CHAT_CURSOR = 9_223_372_036_854_775_807n;
const MAX_SEARCH_TIME = 253_402_300_799_999n;

export function chatText(value: string, label: string, maxBytes: number, multiline = false): string {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new RangeError(`${label} must be text of at most ${maxBytes} UTF-8 bytes`);
  }
  // Buffer replaces unpaired UTF-16 surrogates, which would silently change the
  // user's text or exact certificate identity on the wire.
  if (Buffer.from(value, "utf8").toString("utf8") !== value) {
    throw new Error(`${label} must contain valid Unicode text`);
  }
  const controls = multiline ? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u : /[\u0000-\u001f\u007f-\u009f]/u;
  if (controls.test(value)) throw new Error(`${label} contains control characters`);
  return value;
}

export function chatOperatorName(value: string, allowEmpty = false): string {
  chatText(value, "Chat operator name", 128);
  if (!allowEmpty && value.length === 0) throw new Error("Chat operator name must not be empty");
  return value;
}

export function chatChannelId(value: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value)
    || value === "00000000-0000-0000-0000-000000000000") {
    throw new Error("Chat channel ID must be a canonical nonzero UUID");
  }
  return value;
}

export function chatChannelName(value: string, cursor = false): string {
  const pattern = cursor ? /^#[a-z0-9_-]{1,63}$/u : /^#[a-z0-9_-]{1,63}$/iu;
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error("Chat channel name must be # followed by 1-63 ASCII letters, digits, underscores or hyphens");
  }
  return value;
}

export function chatTarget(target: ChatTarget): { ChannelID: string; OperatorName: string } {
  if (target === null || typeof target !== "object"
    || (target.channelId !== undefined) === (target.operatorName !== undefined)) {
    throw new Error("Specify exactly one chat channel ID or operator name");
  }
  return target.channelId !== undefined
    ? { ChannelID: chatChannelId(target.channelId), OperatorName: "" }
    : { ChannelID: "", OperatorName: chatOperatorName(target.operatorName!) };
}

export function chatInteger(value: number, label: string, maximum: number): number {
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${label} must be a whole number between 0 and ${maximum}`);
  }
  return value;
}

export function chatCursor(value: string = "0", label = "Chat cursor", maximum = MAX_CHAT_CURSOR): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/u.test(value)
    || value.length > maximum.toString().length || BigInt(value) > maximum) {
    throw new RangeError(`${label} must be a decimal string between 0 and ${maximum}`);
  }
  return value;
}

export function chatSearchTime(value: string = "0"): string {
  return chatCursor(value, "Chat search time", MAX_SEARCH_TIME);
}

export function chatChannelSettings(options: ChatChannelOptions) {
  for (const key of ["private", "inviteOnly", "moderated", "topicRestricted"] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      throw new TypeError(`Chat ${key} must be a boolean`);
    }
  }
  return {
    Topic: options.topic === undefined ? undefined : chatText(options.topic, "Chat topic", 512),
    Private: options.private,
    InviteOnly: options.inviteOnly,
    Moderated: options.moderated,
    TopicRestricted: options.topicRestricted,
    MemberLimit: options.memberLimit === undefined
      ? undefined
      : chatInteger(options.memberLimit, "Chat member limit", 1000),
  };
}
