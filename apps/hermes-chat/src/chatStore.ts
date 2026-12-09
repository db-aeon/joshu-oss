/**
 * The chat state of jChat, built from the events of the jChat relay (change jchat-full-chat, D7).
 *
 * The relay forwards Hermes gateway events as `{event, sessionId, payload, generation}`. Each assistant
 * message is an ordered list of parts (text, reasoning, steps, questions), so the steps appear between
 * the text in the order that they happened. Pure functions only, so tests can replay recorded events.
 */
import { applyOwnerPrompt, type OwnerPromptCard } from "./ownerPrompts";

export type StepStatus = "running" | "done" | "failed";

export type TextPart = { type: "text"; text: string };
export type ReasoningPart = { type: "reasoning"; text: string };
export type StepPart = {
  type: "step";
  id: string;
  name: string;
  context?: string;
  args?: unknown;
  result?: unknown;
  hasResult: boolean;
  isError?: boolean;
  durationS?: number;
  progress?: string;
  status: StepStatus;
};
export type ClarifyPart = {
  type: "clarify";
  promptId: string;
  generation: number;
  question: string;
  choices: string[];
  multiSelect: boolean;
  settled: boolean;
  answer?: string;
};
export type ChatPart = TextPart | ReasoningPart | StepPart | ClarifyPart;

export type ChatAttachment = { id: string; name: string; mime: string; previewUrl?: string };

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  /** The Hermes transcript row of an owner message; edit needs it. */
  rowId?: number;
  parts: ChatPart[];
  status: "running" | "done" | "stopped" | "error";
  error?: string;
  attachments?: ChatAttachment[];
  createdAt?: number;
  /** A notice from a goal that finished in the background, not a reply to a message. */
  notice?: boolean;
};

export type ChatState = {
  sessionId: string | null;
  messages: ChatMessage[];
  running: boolean;
  generation: number;
  /** The cards of the owner prompts of this chat (change owner-prompt-store). */
  ownerPrompts: OwnerPromptCard[];
};

export type RelayEvent = {
  event: string;
  sessionId?: string;
  payload?: Record<string, unknown>;
  generation?: number | null;
  replayed?: boolean;
};

export const emptyChat = (sessionId: string | null = null): ChatState => ({
  sessionId,
  messages: [],
  running: false,
  generation: 0,
  ownerPrompts: [],
});

let localCounter = 0;
export function localId(prefix: string): string {
  localCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${localCounter}`;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function lastAssistant(messages: ChatMessage[]): ChatMessage | null {
  const last = messages[messages.length - 1];
  return last && last.role === "assistant" && !last.notice ? last : null;
}

/** The running assistant message, made when needed (an event can come before `message.start`). */
function withRunningAssistant(state: ChatState, update: (message: ChatMessage) => ChatMessage): ChatState {
  const messages = [...state.messages];
  let current = lastAssistant(messages);
  if (!current || current.status !== "running") {
    current = { id: localId("assistant"), role: "assistant", parts: [], status: "running", createdAt: Date.now() / 1000 };
    messages.push(current);
  }
  messages[messages.length - 1] = update(current);
  return { ...state, messages, running: true };
}

function appendText(parts: ChatPart[], kind: "text" | "reasoning", text: string): ChatPart[] {
  if (!text) return parts;
  const next = [...parts];
  const last = next[next.length - 1];
  if (last && last.type === kind) {
    next[next.length - 1] = { ...last, text: last.text + text };
  } else {
    next.push({ type: kind, text });
  }
  return next;
}

function updateStep(parts: ChatPart[], id: string, update: (step: StepPart) => StepPart): ChatPart[] {
  return parts.map((part) => (part.type === "step" && part.id === id ? update(part) : part));
}

/** Apply one relay event to the chat state of the open session. Events of other sessions are ignored. */
export function applyRelayEvent(state: ChatState, ev: RelayEvent): ChatState {
  if (!state.sessionId || ev.sessionId !== state.sessionId) return state;
  const p = ev.payload ?? {};
  const generation = typeof ev.generation === "number" ? ev.generation : state.generation;
  const s: ChatState = generation !== state.generation ? { ...state, generation } : state;

  switch (ev.event) {
    case "message.start":
      return withRunningAssistant(s, (m) => m);
    case "message.delta":
    case "message.interim":
      return withRunningAssistant(s, (m) => ({ ...m, parts: appendText(m.parts, "text", str(p.text)) }));
    case "reasoning.delta":
      return withRunningAssistant(s, (m) => ({ ...m, parts: appendText(m.parts, "reasoning", str(p.text)) }));
    case "tool.start": {
      const id = str(p.tool_id ?? p.tool_call_id);
      return withRunningAssistant(s, (m) =>
        m.parts.some((part) => part.type === "step" && part.id === id)
          ? m
          : {
              ...m,
              parts: [
                ...m.parts,
                {
                  type: "step",
                  id,
                  name: str(p.name ?? p.tool_name),
                  context: str(p.context) || undefined,
                  args: p.args,
                  hasResult: false,
                  status: "running",
                },
              ],
            },
      );
    }
    case "tool.progress": {
      const id = str(p.tool_id ?? p.tool_call_id);
      const progress = str(p.message) || (typeof p.percent === "number" ? `${Math.round(p.percent)}%` : "");
      return withRunningAssistant(s, (m) => ({ ...m, parts: updateStep(m.parts, id, (step) => ({ ...step, progress })) }));
    }
    case "tool.complete": {
      const id = str(p.tool_id ?? p.tool_call_id);
      const isError = p.is_error === true;
      const apply = (step: StepPart): StepPart => ({
        ...step,
        args: p.args ?? step.args,
        result: p.result ?? p.result_text ?? p.summary,
        hasResult: p.result !== undefined || p.result_text !== undefined || p.summary !== undefined,
        isError,
        durationS: typeof p.duration_s === "number" ? p.duration_s : undefined,
        progress: undefined,
        status: isError ? "failed" : "done",
      });
      return withRunningAssistant(s, (m) => {
        if (m.parts.some((part) => part.type === "step" && part.id === id)) {
          return { ...m, parts: updateStep(m.parts, id, apply) };
        }
        const step: StepPart = apply({ type: "step", id, name: str(p.name ?? p.tool_name), context: str(p.context) || undefined, hasResult: false, status: "running" });
        return { ...m, parts: [...m.parts, step] };
      });
    }
    case "clarify.request": {
      const choices = Array.isArray(p.choices) ? p.choices.map(str) : [];
      return withRunningAssistant(s, (m) => ({
        ...m,
        parts: [
          ...m.parts,
          {
            type: "clarify",
            promptId: str(p.prompt_id),
            generation: typeof p.execution_generation === "number" ? p.execution_generation : generation,
            question: str(p.question),
            choices,
            multiSelect: p.multi_select === true,
            settled: false,
          },
        ],
      }));
    }
    case "clarify.settled":
    case "request.cancel": {
      const promptId = str(p.prompt_id);
      return {
        ...s,
        messages: s.messages.map((m) => ({
          ...m,
          parts: m.parts.map((part) => (part.type === "clarify" && part.promptId === promptId ? { ...part, settled: true } : part)),
        })),
      };
    }
    case "message.complete": {
      const status = str(p.status);
      const outcome = str(p.outcome);
      const finalText = str(p.text);
      const stopped = status === "interrupted" || outcome === "cancelled";
      const failed = status === "error" || outcome === "failed" || Boolean(p.error);
      const next = withRunningAssistant(s, (m) => {
        const hasText = m.parts.some((part) => part.type === "text" && part.text.trim());
        const parts = !hasText && finalText.trim() ? [...m.parts, { type: "text" as const, text: finalText }] : m.parts;
        return {
          ...m,
          parts: parts.map((part) => (part.type === "step" && part.status === "running" ? { ...part, status: stopped ? "done" : part.status } : part)),
          status: stopped ? "stopped" : failed ? "error" : "done",
          error: failed ? str(p.error) || "Your companion could not finish. Type continue to go on." : undefined,
        };
      });
      return { ...next, running: false };
    }
    case "prompt":
      return { ...s, ownerPrompts: applyOwnerPrompt(s.ownerPrompts, p) };
    case "session.info": {
      const running = typeof p.running === "boolean" ? p.running : s.running;
      const gen = typeof p.execution_generation === "number" ? p.execution_generation : s.generation;
      return running === s.running && gen === s.generation ? s : { ...s, running, generation: gen };
    }
    default:
      return s;
  }
}

const STOP_NOTE = /^\s*Operation interrupted\b/;

/** One row of `session.transcript`. */
export type TranscriptRow = {
  role: string;
  text?: string;
  row_id?: number;
  timestamp?: number;
  name?: string;
  context?: string;
  tool_call_id?: string;
  args?: unknown;
  content?: unknown;
  reasoning?: string;
  reasoning_content?: string;
  display_kind?: string;
};

/**
 * Saved rows to messages. An owner row starts a turn; the assistant and tool rows after it become one
 * assistant message with its reasoning, text, and steps in order. Saved tool rows have the inputs of
 * the step, and the result only when Hermes kept it.
 */
export function transcriptToMessages(rows: TranscriptRow[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let assistant: ChatMessage | null = null;
  for (const row of rows) {
    if (row.display_kind === "hidden") continue;
    if (row.role === "user") {
      assistant = null;
      messages.push({
        id: row.row_id ? `row-${row.row_id}` : localId("user"),
        role: "user",
        rowId: row.row_id,
        parts: [{ type: "text", text: str(row.text) }],
        status: "done",
        createdAt: row.timestamp,
      });
      continue;
    }
    if (row.role !== "assistant" && row.role !== "tool") continue;
    if (!assistant) {
      assistant = { id: row.row_id ? `row-${row.row_id}` : localId("assistant"), role: "assistant", parts: [], status: "done", createdAt: row.timestamp };
      messages.push(assistant);
    }
    if (row.role === "assistant") {
      const reasoning = str(row.reasoning ?? row.reasoning_content).trim();
      if (reasoning) assistant.parts.push({ type: "reasoning", text: reasoning });
      // Hermes saves a stopped turn with a note for the model; the owner sees "Stopped." instead.
      if (STOP_NOTE.test(str(row.text))) {
        assistant.status = "stopped";
        continue;
      }
      if (str(row.text).trim()) assistant.parts.push({ type: "text", text: str(row.text) });
    } else {
      const id = str(row.tool_call_id) || localId("step");
      assistant.parts.push({
        type: "step",
        id,
        name: str(row.name),
        context: str(row.context) || undefined,
        args: row.args,
        result: row.content,
        hasResult: row.content !== undefined && row.content !== null && row.content !== "",
        status: "done",
      });
    }
  }
  return messages;
}

/** Keep the results that the live events showed, when the saved transcript has none. */
export function keepLiveResults(saved: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  const results = new Map<string, StepPart>();
  for (const message of live) {
    for (const part of message.parts) if (part.type === "step" && part.hasResult) results.set(part.id, part);
  }
  if (results.size === 0) return saved;
  return saved.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      if (part.type !== "step" || part.hasResult) return part;
      const liveStep = results.get(part.id);
      return liveStep
        ? { ...part, result: liveStep.result, hasResult: true, isError: liveStep.isError, durationS: liveStep.durationS, status: liveStep.status }
        : part;
    }),
  }));
}

/** The plain text of a message, for copy and for the taskbar notice. */
export function messageText(message: ChatMessage): string {
  return message.parts
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}
