/**
 * Types of the owner prompt store (change owner-prompt-store). An owner prompt is one request of the
 * box for an OK of the owner: a Hermes approval prompt, an approval request of the action guard, or
 * the request to put a public app online (change public-apps). Terms: openspec/glossary.md.
 */

export type OwnerPromptKind = "hermes_approval" | "action_guard" | "public_app_publish";

/** `open` changes once, to one of the four end states, and an ended owner prompt never changes again. */
export type OwnerPromptState = "open" | "approved" | "denied" | "expired" | "cancelled";

/**
 * The choices of the owner: yes (`once`) or no (`deny`). No owner prompt offers `session` since change
 * plain-approvals; the store can still hold an ended owner prompt of an earlier release with it.
 */
export type OwnerPromptChoice = "once" | "session" | "deny";

/**
 * What a step of Hermes does to the files or the data of the owner (change plain-approvals, decision 3).
 * `publish` is the effect of an owner prompt of kind `public_app_publish`: its buttons are
 * **Put online** and **Not now**.
 */
export type OwnerPromptEffect = "delete" | "send" | "protected" | "publish";

/** The public app and the setting of who gets in, for an owner prompt of kind `public_app_publish`. */
export type OwnerPromptPublicApp = { name: string; access: "anyone" | "passcode" };

export type OwnerPromptEndedBy = "reply" | "card" | "expiry" | "producer_gone" | "producer_stopped";

/** The channel of the request that made the owner prompt (design.md, decision 4). */
export type OriginChannel = "jchat" | "sms" | "slack" | "telegram" | "email" | "other";

export type LatencyClass = "interactive" | "async" | "other";

/**
 * How the owner sees the owner prompt: `card` in jChat, `sms` to the owner mobile, `chat` in the
 * Slack or Telegram chat of the request (the plugin posts it), or `none` (email: no owner prompt).
 */
export type DeliveryRoute = "card" | "sms" | "chat" | "none";

export type OwnerPromptOrigin = {
  channel: OriginChannel;
  /** The session key of Hermes, for a Hermes approval prompt. */
  sessionKey?: string;
  /** The Hermes session id, for a Hermes approval prompt. */
  sessionId?: string;
  chatId?: string;
  threadId?: string;
};

export type OwnerPrompt = {
  /** A number that counts up on the box. The owner sees it and replies with it ("YES 2"). */
  id: number;
  kind: OwnerPromptKind;
  origin: OwnerPromptOrigin;
  /** The step in plain words: for a Hermes approval prompt a question with no code ("Delete the folder X?"). */
  step: string;
  /** The files and folders of the owner that the command of a Hermes approval prompt names. */
  detail?: string;
  effect?: OwnerPromptEffect;
  /** Where the request came from, in plain words, for the text of the owner prompt ("a jChat chat"). */
  requestLabel: string;
  choices: OwnerPromptChoice[];
  route: DeliveryRoute;
  createdAt: string;
  expiresAt: string;
  state: OwnerPromptState;
  /** The choice of the owner, for state approved (once or session) and denied (deny). */
  choice?: OwnerPromptChoice;
  endedAt?: string;
  endedBy?: OwnerPromptEndedBy;
  /** SHA-256 of the resolve token (hex). The token itself is never written to a file. */
  tokenHash?: string;
  /** The last wait of the producer (a Hermes approval prompt), for the rule "producer gone". */
  lastPollAt?: string;
  publicApp?: OwnerPromptPublicApp;
};

export type OpenOwnerPromptInput = {
  kind: OwnerPromptKind;
  origin: OwnerPromptOrigin;
  step: string;
  detail?: string;
  effect?: OwnerPromptEffect;
  requestLabel: string;
  choices: OwnerPromptChoice[];
  route: DeliveryRoute;
  /** Milliseconds from now to the expiry. */
  expiresInMs: number;
  /** Make a resolve token (design.md, decision 3). */
  withToken?: boolean;
  publicApp?: OwnerPromptPublicApp;
};

export type ResolveFailure = "not_found" | "ended" | "choice_not_allowed" | "bad_token" | "wrong_kind";

export type StoreResult =
  | { ok: true; prompt: OwnerPrompt }
  | { ok: false; reason: ResolveFailure; prompt?: OwnerPrompt };
