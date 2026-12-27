/** Exactly one conversation target. Operator names are case-sensitive certificate identities. */
export type ChatTarget =
  | { channelId: string; operatorName?: never }
  | { operatorName: string; channelId?: never };

/** Channel settings. On update, omitted properties leave the server value unchanged. */
export interface ChatChannelOptions {
  topic?: string;
  private?: boolean;
  inviteOnly?: boolean;
  moderated?: boolean;
  topicRestricted?: boolean;
  /** Zero uses the server limit of 1000 members. */
  memberLimit?: number;
}

export interface ChatPageOptions {
  /** Exclusive name cursor returned in the preceding page's NextName. */
  afterName?: string;
  /** Zero uses the server default of 50; maximum 200. */
  limit?: number;
}

export interface ChatHistoryOptions {
  /** Exclusive forward cursor. Cannot be combined with a nonzero beforeId. */
  afterId?: string;
  /** Exclusive backward cursor. With neither cursor, returns the newest page. */
  beforeId?: string;
  /** Zero uses the server default of 50; maximum 200. */
  limit?: number;
}

export interface ChatSearchOptions {
  /** Omit to search current channel memberships and the authenticated operator's DMs. */
  target?: ChatTarget;
  /** Exact case-sensitive author identity; empty means all authors. */
  actorName?: string;
  /** Inclusive Unix milliseconds as a decimal string; zero is unbounded. */
  afterTime?: string;
  /** Exclusive Unix milliseconds as a decimal string; zero is unbounded. */
  beforeTime?: string;
  /** Exclusive backward cursor returned as NextBeforeID. */
  beforeId?: string;
  /** Zero uses the server default of 50; maximum 200. */
  limit?: number;
}
