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
};

export const JChatUiContext = createContext<JChatUi | null>(null);

export function useJChatUi(): JChatUi {
  const ui = useContext(JChatUiContext);
  if (!ui) throw new Error("JChatUiContext missing");
  return ui;
}
