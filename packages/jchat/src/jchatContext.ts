import { createContext, useContext } from "react";
import type { Artifact } from "./artifacts";
import type { ChatMessage, ClarifyPart } from "./chatStore";
import type { OwnerPromptCard, OwnerPromptChoice } from "./ownerPrompts";

/** What the message parts need from the jChat window. */
export type JChatUi = {
  companionName: string;
  portraitUrl: string | null;
  ownerName: string;
  /** The chat messages by id, for the parts that need more than assistant-ui keeps. */
  messageById: (id: string) => ChatMessage | undefined;
  openArtifact: (artifact: Artifact) => void;
  answerClarify: (part: ClarifyPart, answer: string) => Promise<void>;
  /** The owner prompt cards of the open chat, and a click on one of their buttons (change owner-prompt-store). */
  ownerPrompts: OwnerPromptCard[];
  answerOwnerPrompt: (card: OwnerPromptCard, choice: OwnerPromptChoice) => Promise<void>;
  running: boolean;
  /** Show a line of text over the messages, for example when a file is not there anymore. */
  notify: (text: string) => void;
  /** The saved messages of the open chat: what is loaded, and how to load more (change jchat-fast-open). */
  history: ChatHistoryUi;
};

export type ChatHistoryUi = {
  /** The open chat, or null for a new chat. */
  sessionId: string | null;
  /** A past chat whose messages are not here yet. */
  loading: boolean;
  /**
   * The chat has no message, and no read of it failed. The thread shows the screen of a new chat only then: the list of messages of
   * the thread fills one draw after the chat state, so the thread alone is empty for a moment when a past
   * chat opens.
   */
  empty: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  /** Counts the pages of older messages that were added. */
  olderLoads: number;
  loadOlder: () => Promise<void>;
};

export const JChatUiContext = createContext<JChatUi | null>(null);

export function useJChatUi(): JChatUi {
  const ui = useContext(JChatUiContext);
  if (!ui) throw new Error("JChatUiContext missing");
  return ui;
}
