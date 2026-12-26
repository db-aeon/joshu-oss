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
  /** This window heard how the step ended. A saved step does not say whether it failed (change jchat-motion). */
  endedLive?: boolean;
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
  /** The question came while the chat was open, so its card moves into its place (change jchat-motion). */
  arrived?: boolean;
};
export type ChatPart = TextPart | ReasoningPart | StepPart | ClarifyPart;

/**
 * A file of an owner message. `url` opens the file on the box; `available` is false when the file is no longer
 * there (change jchat-history-attachments).
 */
export type ChatAttachment = { id: string; name: string; mime: string; previewUrl?: string; url?: string; available?: boolean };

/** The image types that the box checked from the bytes, so the window shows them as a preview. */
export const PREVIEW_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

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
  /** A notice that is a question or a nudge: it waits on the owner. */
  question?: boolean;
};

export type ChatState = {
  sessionId: string | null;
  messages: ChatMessage[];
  running: boolean;
  generation: number;
  /** The owner prompts of this chat: the open ones and the ended ones (change owner-prompt-store). */
  ownerPrompts: OwnerPromptCard[];
  /** A past chat whose saved messages are not here yet, so the window shows a loading state (change jchat-fast-open). */
  loading?: boolean;
  /** The saved messages did not load. The window says so and offers to try again. */
  loadError?: string;
  /** The chat has older messages than the loaded ones. */
  hasOlder?: boolean;
  /** A read of older messages is on its way. */
  loadingOlder?: boolean;
  /** Counts the pages of older messages that were added, so the view keeps its place after each one. */
  olderLoads?: number;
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

/** The step that runs now: Hermes asks for an approval inside a step, so this step asked. */
function runningStepId(state: ChatState): string | undefined {
  const steps = (lastAssistant(state.messages)?.parts ?? []).filter((part): part is StepPart => part.type === "step" && part.status === "running");
  return steps[steps.length - 1]?.id;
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
        endedLive: true,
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
            arrived: ev.replayed !== true,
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
      return { ...s, ownerPrompts: applyOwnerPrompt(s.ownerPrompts, p, Date.now(), runningStepId(s), true) };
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
  /** The files of an owner row: the relay adds them from the uploads of the chat. */
  attachments?: Array<{ id?: unknown; name?: unknown; mime?: unknown; available?: unknown }>;
};

/** The files of a saved owner row, with a link to each file that is still on the box. */
function rowAttachments(row: TranscriptRow, uploadUrl?: (id: string) => string): ChatAttachment[] | undefined {
  if (!Array.isArray(row.attachments) || row.attachments.length === 0) return undefined;
  return row.attachments
    .filter((file) => typeof file?.id === "string" && file.id)
    .map((file) => {
      const id = file.id as string;
      const mime = str(file.mime);
      const available = file.available !== false;
      const url = available && uploadUrl ? uploadUrl(id) : undefined;
      return { id, name: str(file.name) || "file", mime, available, url, previewUrl: url && PREVIEW_IMAGE.test(mime) ? url : undefined };
    });
}

/**
 * Saved rows to messages. An owner row starts a turn; the assistant and tool rows after it become one
 * assistant message with its reasoning, text, and steps in order. Saved tool rows have the inputs of
 * the step, and the result only when Hermes kept it. `uploadUrl` gives the link to the file of an upload.
 */
export function transcriptToMessages(rows: TranscriptRow[], uploadUrl?: (id: string) => string): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let assistant: ChatMessage | null = null;
  for (const row of rows) {
    if (row.display_kind === "hidden") continue;
    if (row.role === "user") {
      assistant = null;
      const attachments = rowAttachments(row, uploadUrl);
      messages.push({
        id: row.row_id ? `row-${row.row_id}` : localId("user"),
        role: "user",
        rowId: row.row_id,
        parts: [{ type: "text", text: str(row.text) }],
        status: "done",
        createdAt: row.timestamp,
        ...(attachments ? { attachments } : {}),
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

/** Keep how each step ended in the live events, and its result when the saved transcript has none. */
export function keepLiveResults(saved: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  const results = new Map<string, StepPart>();
  for (const message of live) {
    for (const part of message.parts) if (part.type === "step" && (part.hasResult || part.endedLive)) results.set(part.id, part);
  }
  if (results.size === 0) return saved;
  return saved.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      const liveStep = part.type === "step" ? results.get(part.id) : undefined;
      if (part.type !== "step" || !liveStep) return part;
      const { isError, durationS, status, endedLive } = liveStep;
      const result = part.hasResult ? part : liveStep;
      return { ...part, result: result.result, hasResult: result.hasResult, isError, durationS, status, endedLive };
    }),
  }));
}

/** True when the window heard each step end and no step failed. Only then do the steps get the done check. */
/**
 * The new list of messages, with each message that did not change as the same object as before (change
 * jchat-fast-open, D4). React then draws only the messages that changed. When nothing changed, the answer
 * is the list from before.
 */
export function reuseUnchanged(next: ChatMessage[], before: ChatMessage[]): ChatMessage[] {
  if (before.length === 0) return next;
  const known = new Map(before.map((message) => [message.id, message]));
  let same = next.length === before.length;
  const merged = next.map((message, index) => {
    const old = known.get(message.id);
    const kept = old && JSON.stringify(old) === JSON.stringify(message) ? old : message;
    if (kept !== before[index]) same = false;
    return kept;
  });
  return same ? before : merged;
}

/**
 * The messages without a request that was live at their end. The tab keeps a chat while another chat is
 * open and hears no event of it then, so the saved rows and the next events show that request.
 */
export function withoutLiveTurn(messages: ChatMessage[]): ChatMessage[] {
  let end = messages.length;
  while (end > 0 && !messages[end - 1].id.startsWith("row-")) end -= 1;
  return end === messages.length ? messages : messages.slice(0, end);
}

/**
 * The saved rows of a chat next to a request that runs in this window. The saved rows that the window
 * holds are from before the request, so the request itself is only in the live messages: the message of
 * the owner and the answer that the companion writes. They stay after the saved messages. A live message
 * has an id that the window made, and a saved message has the id of its row (`row-…`).
 */
export function keepLiveTurn(saved: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  let start = live.length;
  while (start > 0 && !live[start - 1].id.startsWith("row-")) start -= 1;
  const tail = live.slice(start);
  let owner = -1;
  for (let i = tail.length - 1; i >= 0 && owner < 0; i -= 1) if (tail[i].role === "user") owner = i;
  // With no message of the owner in the tail, only an answer that is not finished belongs to a running request.
  const turn = owner >= 0 ? tail.slice(owner) : tail.filter((message, index) => index === tail.length - 1 && message.role === "assistant" && message.status === "running");
  const known = new Set(saved.map((message) => message.id));
  const added = turn.filter((message) => !known.has(message.id));
  return added.length > 0 ? [...saved, ...added] : saved;
}

export function stepsDone(steps: StepPart[]): boolean {
  return steps.length > 0 && steps.every((step) => step.endedLive === true && step.status === "done");
}

/**
 * Hermes keeps the tools that the companion needs less often behind one tool, `tool_call`. The step card shows the
 * tool that ran in it, so this gives the step of that tool. Several tools in one call stay one step.
 */
export function calledStep(step: StepPart): StepPart {
  const calls = step.name === "tool_call" ? (step.args as { calls?: Array<{ name?: unknown; arguments?: unknown }> } | undefined)?.calls : undefined;
  const call = Array.isArray(calls) && calls.length === 1 ? calls[0] : undefined;
  return typeof call?.name === "string" ? { ...step, name: call.name, args: call.arguments, context: undefined } : step;
}

/** The plain text of a message, for copy and for the taskbar notice. */
export function messageText(message: ChatMessage): string {
  return message.parts
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}
