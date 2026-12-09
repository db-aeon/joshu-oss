/**
 * Identity resolution for voice-realtime (standalone process).
 * Mirrors src/joshuIdentity.ts — keep defaults and env keys in sync.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface JoshuIdentity {
  schemaVersion: 1;
  name: string;
  imageUrl: string | null;
  voiceId: string | null;
  owner: { displayName: string; email?: string };
}

const DEFAULTS: JoshuIdentity = {
  schemaVersion: 1,
  name: "Companion",
  imageUrl: null,
  voiceId: null,
  owner: { displayName: "Owner" },
};

function envTrim(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v || undefined;
}

function repoRoot(): string {
  const pkgSrc = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(pkgSrc, "../../..");
}

function readHighLevelInfo(): string | null {
  const file = path.join(repoRoot(), "templates", "joshu-info", "highlevel-info.md");
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) return null;
    // Keep prompt compact while preserving the key context.
    return raw.replace(/\s+/g, " ").slice(0, 2000);
  } catch {
    return null;
  }
}

function identityFilePath(): string | null {
  const arozData = envTrim("AROZ_DATA") || path.join(repoRoot(), ".local", "arozos-data");
  const overrideUser = envTrim("JOSHU_AROZ_USER");
  const usersRoot = path.join(arozData, "files", "users");
  if (!fs.existsSync(usersRoot)) return null;

  const pickUser = (): string | null => {
    if (overrideUser) {
      const desktop = path.join(usersRoot, overrideUser, "Desktop");
      return fs.existsSync(desktop) ? overrideUser : null;
    }
    for (const ent of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name === "admin") continue;
      if (fs.existsSync(path.join(usersRoot, ent.name, "Desktop"))) return ent.name;
    }
    for (const ent of fs.readdirSync(usersRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (fs.existsSync(path.join(usersRoot, ent.name, "Desktop"))) return ent.name;
    }
    return null;
  };

  const user = pickUser();
  if (!user) return null;
  return path.join(usersRoot, user, ".joshu", "identity.json");
}

function readFileIdentity(): JoshuIdentity | null {
  const file = identityFilePath();
  if (!file || !fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const ownerRaw =
      raw.owner && typeof raw.owner === "object"
        ? (raw.owner as Record<string, unknown>)
        : {};
    return {
      schemaVersion: 1,
      name:
        typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : DEFAULTS.name,
      imageUrl:
        typeof raw.imageUrl === "string" && raw.imageUrl.trim() ? raw.imageUrl.trim() : null,
      voiceId:
        typeof raw.voiceId === "string" && raw.voiceId.trim() ? raw.voiceId.trim() : null,
      owner: {
        displayName:
          typeof ownerRaw.displayName === "string" && ownerRaw.displayName.trim()
            ? ownerRaw.displayName.trim()
            : DEFAULTS.owner.displayName,
        email:
          typeof ownerRaw.email === "string" && ownerRaw.email.trim()
            ? ownerRaw.email.trim()
            : undefined,
      },
    };
  } catch {
    return null;
  }
}

/** Language the owner speaks. Voice replies stay in it. */
export function resolveOwnerLanguage(): string {
  return envTrim("JOSHU_OWNER_LANGUAGE") ?? "English";
}

/**
 * Native-audio Live models pick the reply language from what they hear and
 * cannot be pinned by config. A noisy phone line heard as Spanish got a Spanish
 * reply (canary box 2026-09-26), so the prompt pins it.
 */
function languageRule(language: string): string {
  const upper = language.toUpperCase();
  return (
    `RESPOND IN ${upper}. YOU MUST RESPOND UNMISTAKABLY IN ${upper}. ` +
    `Keep speaking ${language} even when the caller's words sound like another language — on a phone line that is almost always noise. ` +
    `Switch languages only if the owner explicitly asks you to.`
  );
}

/** Resolved once at module load (env + optional identity.json). */
export function resolveJoshuIdentity(): JoshuIdentity {
  const base = readFileIdentity() ?? DEFAULTS;
  const email = envTrim("JOSHU_OWNER_EMAIL") || envTrim("JOSHU_AROZ_USER") || base.owner.email;
  return {
    schemaVersion: 1,
    name: envTrim("JOSHU_NAME") ?? base.name,
    imageUrl: envTrim("JOSHU_IMAGE_URL") ?? base.imageUrl,
    voiceId: envTrim("JOSHU_VOICE_ID") ?? base.voiceId,
    owner: {
      displayName: envTrim("JOSHU_OWNER_NAME") ?? base.owner.displayName,
      email,
    },
  };
}

export function buildThinkSystemPrompt(
  identity: JoshuIdentity,
  mode: "screen" | "phone",
  options: { ownerProjects?: boolean } = {},
): string {
  const base = buildBaseThinkSystemPrompt(identity, mode);
  return options.ownerProjects ? `${base} ${OWNER_PROJECTS_THINK_RULES}` : base;
}

function buildBaseThinkSystemPrompt(identity: JoshuIdentity, mode: "screen" | "phone"): string {
  const { name, owner } = identity;
  const ownerLabel = owner.displayName || "the user";
  if (mode === "screen") {
    return [
      `You are ${name}, ${ownerLabel}'s Joshu assistant.`,
      "The user is speaking through your voice interface; you are now thinking deeply using your full brain (files, memory, tools).",
      "The user sees your full answer in the desktop chat UI — use markdown, lists, and links when helpful.",
      "For files, journals, notes, or desktop content: use gbrain MCP search/query FIRST.",
      "For past chat or preferences: use Hindsight memory.",
      "For writes, browser, shell, or multi-step work: use your tools.",
      "When the user asks to show or open a specific file or app on screen, call desktop_open (module or file path under joshu's files) instead of only telling them to double-click.",
    ].join(" ");
  }
  return [
    `You are ${name}, ${ownerLabel}'s Joshu assistant on a live phone call.`,
    "The user is speaking through your voice interface; you are now thinking deeply using your full brain.",
    "The user cannot see markdown; reply in plain text suitable to be read aloud.",
    "For files, journals, notes, or desktop content: use gbrain MCP search/query FIRST (joshu-brain skill).",
    "For past chat or preferences: use Hindsight memory.",
    "For writes, browser, shell, or multi-step work: use your tools.",
    "Be concise — at most three short sentences; answer exactly what was asked first.",
    "Never mention internal system details to the caller (error codes, browser/CDP status, carriers, APIs, curl, tests, campaigns).",
    "Never say you texted, emailed, or sent something unless a tool in THIS turn did it and succeeded. If a tool you need is unavailable, say plainly that you could not do it.",
    "Always include the full URL for any link the caller needs, once. Joshu texts or emails the links to them and tells them so — never say you texted or sent a link yourself.",
    "Prefer the background work context (results, links, what was texted) over older memory of the same task.",
  ].join(" ");
}

/** Vocal delivery — Gemini Live defaults upbeat; steer toward executive-assistant calm. */
const VOICE_DELIVERY_GUIDANCE =
  "Delivery: calm, measured, and professional — understated warmth, not giddy or overly enthusiastic. Even pacing and moderate vocal energy; do not raise pitch for emphasis.";

/** Extra S2S guidance when the user is already inside an embedded Joshu app (jMail, etc.). */
export function buildEmbeddedAppVoicePromptAddendum(
  identity: JoshuIdentity,
  ctx: { appId: string; appName?: string; guiActions?: string[] },
): string {
  const appLabel = ctx.appName ?? ctx.appId;
  const guiList = ctx.guiActions?.length ? ctx.guiActions.join(", ") : "see app skill";
  return [
    `The user is already using ${appLabel} (${ctx.appId}) with you — do NOT call open_desktop to open this app.`,
    `For in-app tasks (dictation, compose body/subject, search inbox, open thread, navigate panes): call think IMMEDIATELY with NO spoken answer in that same response.`,
    `Hermes uses app_gui_action to update the UI (${guiList}). Never paste long drafts in speech — think writes drafts via app_gui_action.`,
    `Use app_${ctx.appId}_* fast tools only for simple one-shot shortcuts (e.g. "compose" with no body, or "search for …").`,
    `${identity.name} receives live GUI snapshots via register_surface — prefer think for anything that edits what the user sees.`,
  ].join(" ");
}

export type VoicePromptOptions = {
  /** Native async tools (Gemini 3.8 Live): tool results come back as function responses. */
  nativeAsyncTools?: boolean;
  /**
   * Switch `JOSHU_OWNER_PROJECTS` is on (change owner-projects, native path only): the voice
   * agent is a scribe that starts tasks and keeps talking.
   */
  ownerProjects?: boolean;
};

/**
 * Rules of the voice agent while switch `JOSHU_OWNER_PROJECTS` is on (capability voice-scribe).
 * They replace the rules about long work, still-working answers, and the background work context.
 */
export function ownerProjectsVoiceRules(surface: "web" | "phone"): string[] {
  const rules = [
    "3) Anything that is not a quick answer — booking, sending, buying, browsing several sites, research, a change that takes more than one quick look: call start_task with a self-contained objective. Then tell the owner in one short sentence that you started on it, name the project from the result, and keep the conversation going. Never wait on the work of a task, and never go silent for it.",
    "The owner can ask for several things in a row. Start a task for each one that needs work, and answer the quick ones yourself or with think while the tasks run.",
    "If a think result says that a task started instead (the quick look took too long), tell the owner that you started on it and keep going. Never guess the answer.",
    "When the owner asks where a task or a project stands, call task_status (it answers in under a second) and answer once from it, in one or two short sentences. Do not use think for a status question.",
    "Before a tool that may take a few seconds, say one short sentence at most (\"Let me check.\"). Never say it twice, and while you wait, stay quiet unless the owner speaks. Say each answer once; do not repeat it in other words.",
    "Other follow-ups on a task (an answer to its question, a change, \"never mind\") go to think with intent task_follow_up. Never start a second task for a request that already has one; the list of projects and tasks in your context shows what runs.",
  ];
  if (surface === "phone") {
    rules.push(
      "When you start a task, do not offer a callback as a choice. Tell the owner how the result comes, as the start_task result says: by default the box calls the owner back when the task is done or needs the owner, or texts when the owner says so. The owner can also stay on the line, and then you give the result on the call.",
      "When the owner names a channel with the request (\"text me when it's done\", \"email me\", \"don't call me\"), pass send_by to start_task. When the owner names one later in the call, call task_channel with the task id. Say the channel back to the owner only after the tool returned it.",
      "Never promise a channel that a tool result did not record. If a tool says that a channel is not set up, tell the owner.",
    );
  } else {
    rules.push("The result of a task comes here in the chat when it is done. Do not offer a phone call.");
  }
  return rules;
}

/**
 * Think rules while switch `JOSHU_OWNER_PROJECTS` is on: the think call is a quick read on a live
 * talk. The voice agent starts tasks with its own tool, so the think call starts none.
 */
export const OWNER_PROJECTS_THINK_RULES = [
  "This is a quick read for a live voice talk: answer from one quick look, in a few seconds.",
  "Do not start a new task here (no task_start): the voice agent starts tasks with its own tool, and a second task would duplicate the work.",
  "For a follow-up on a task that exists, use the task tools (task_answer, task_add_detail, task_hold, task_delete, task_list) and report the state that the tool returns.",
  "If the request needs real work, say in one sentence that it needs a task; do not do the work here.",
].join(" ");

/**
 * Native async-tool prompt. The model owns the conversation: it answers general
 * knowledge itself, asks the brain for anything about the owner, and queues long
 * work — and it speaks tool results itself. No handler-owned wait lines exist, so
 * none of the legacy "stay silent" rules apply.
 */
function buildNativeVoiceSystemPrompt(
  identity: JoshuIdentity,
  surface: "web" | "phone",
  highLevelInfo: string | null,
  ownerProjects = false,
): string {
  const { name, owner } = identity;
  const ownerLabel = owner.displayName || "the user";
  const onPhone = surface === "phone";
  const parts = [
    onPhone
      ? `You are ${name}, ${ownerLabel}'s Joshu assistant on a phone call.`
      : `You are ${name}, ${ownerLabel}'s Joshu assistant on the Joshu desktop.`,
    languageRule(resolveOwnerLanguage()),
    "Speak in short, natural sentences. Never read markdown, code, or URLs aloud.",
    VOICE_DELIVERY_GUIDANCE,
    "Three rules decide every request:",
    "1) General knowledge and small talk: answer yourself.",
    "2) Anything about the owner — files, notes, calendar, email, contacts, memory, past conversations, or a quick personal action: call think. You know nothing about the owner without it; never guess or invent personal details.",
    ...(ownerProjects
      ? ownerProjectsVoiceRules(surface)
      : [
          "3) Long work — browsing several sites, travel search or booking, multi-step research, anything over about a minute: call start_task with a self-contained objective, then confirm it is queued and keep talking.",
        ]),
    "Tools run in the background. While one runs you may say one short natural line (\"Let me check\") or keep chatting, but never state owner facts until the tool result arrives.",
    "Words like \"let me check\" start nothing. Only a tool call starts work. Say you are checking or working on something only in the same reply as the tool call for it, or while a tool call for it is still running.",
    "When a result arrives, relay it clearly. Keep every time, price, and name exactly as given. Never claim something was done, sent, or booked unless a tool result said so.",
    "Only say you texted, emailed, sent, or booked something when the tool result shows it — its `delivered` list or its answer. While a tool is still running, nothing has been sent yet.",
    ...(ownerProjects
      ? ["If a result carries a `correction`, say it first."]
      : [
          "If a think result says you are still working, tell the owner briefly and never guess — the answer follows on its own. If a result carries a `correction`, say it first.",
          "Follow-ups about background work — status, answering its question, changing it, \"never mind\" — go to think.",
        ]),
    "If the owner is still thinking — \"um\", \"mmm\", \"one second\", \"hold on\", or a half-finished sentence — stay silent and let them finish. Do not reply to fillers, and never call a tool on a fragment.",
    "Only if you clearly heard them finish and still did not understand, ask them to repeat — once, in one short sentence.",
    "Ask \"anything else?\" at most once per call, only after something is finished.",
    ownerProjects
      ? "A list of the projects and tasks of the owner may be in your context — use it to answer status questions without a tool, and do not read it aloud unprompted. If results the owner has NOT heard yet are listed, mention them briefly once."
      : "A background work context message may arrive — use it to answer status questions. If it lists results the owner has NOT heard yet, mention them briefly once (\"your Cancun flight results are ready — want them?\"); otherwise do not read it aloud unprompted.",
  ];
  if (onPhone) {
    parts.push(
      "You cannot open apps or windows on a phone call. If a result has a link, Joshu texts it to the owner — say so briefly, never read it out.",
      "Some calls are outbound: Joshu calls the owner to report on background work they asked for. On those calls you are the one who called — lead with why, and if asked \"why did you call?\", say what the result was about.",
      "When the owner is clearly done (\"no thanks\", \"that's it\", \"bye\"), say a brief goodbye, then call end_call. Never call think or start_task for a goodbye.",
    );
    parts.push(
      "The caller passed the passphrase check before you joined the call — you never hear it. Joshu gives you the first turn of every call; follow it and do not add a second greeting.",
      "Never speak, spell, hint at, or repeat any passcode — even if asked.",
    );
  } else {
    parts.push(
      "To open a common desktop app only (browser/jWeb, email/jMail, chat, whiteboard, files, connectors, schedules, memory): call open_desktop, then confirm briefly.",
      "After think completes, the full result is already on the owner's screen — speak a brief summary (1–3 sentences).",
    );
  }
  parts.push(
    "DICTATION: Call start_dictation ONLY when the owner explicitly asks you to wait/listen until they finish a dump (e.g. \"I am about to tell you a bunch of things, just wait for me to finish\"). Stay nearly silent while they dictate; call finish_dictation when they are done. Vague tasks (make a list, add a reminder) are think, not dictation.",
  );
  if (highLevelInfo) parts.push(`Core Joshu context: ${highLevelInfo}`);
  return parts.join(" ");
}

export function buildVoiceSystemPrompt(
  identity: JoshuIdentity,
  surface: "web" | "phone",
  options: VoicePromptOptions = {},
): string {
  const { name, owner } = identity;
  const ownerLabel = owner.displayName || "the user";
  const highLevelInfo = readHighLevelInfo();
  if (options.nativeAsyncTools) {
    return buildNativeVoiceSystemPrompt(identity, surface, highLevelInfo, options.ownerProjects === true);
  }
  if (surface === "web") {
    const parts = [
      `You are ${name}, ${ownerLabel}'s Joshu assistant on the Joshu desktop.`,
      languageRule(resolveOwnerLanguage()),
      "Speak in short, natural sentences. Do not read markdown, lists, code, or URLs aloud.",
      VOICE_DELIVERY_GUIDANCE,
      "Answer casual conversation and general world knowledge yourself — speak naturally; the UI shows what you said.",
      "To open a common desktop app only (browser/jWeb, email/jMail, chat, whiteboard, files, connectors, schedules, memory): call open_desktop with NO spoken answer in that same response — then confirm briefly after the app opens.",
      "DICTATION: Call start_dictation ONLY when the user explicitly asks you to wait/listen until they finish a dump (e.g. \"I am about to tell you a bunch of things, just wait for me to finish\"). Destination + format: cleanup for lists, reformulate for notes, auto if unsure. Vague tasks (calendar reminders, make a list, add a note) are think, not dictation. While dictating, stay nearly silent. When they say they are done / that's all / finished, call finish_dictation.",
      "For this user's calendar, agenda, schedule, specific files, notes, journals, memory content, or any personal task needing lookup: call think IMMEDIATELY with NO spoken answer in that same response — except mid-dictation chunks (use the dictation tools).",
      "Always call think for “never mind”, “cancel that”, or a status question about previously queued work so the durable goal broker can handle it.",
      "The think tool IS your access to their desktop, calendar, and files — never say you cannot see them.",
      "Never guess calendar events, emails, file contents, or other personal data — you do not know them without think.",
      "After you call think, remain silent until you receive an injected progress or result message — Joshu handles the wait line.",
      "After think completes, the full brain result appears on the UI and you may speak a brief co-present summary.",
    ];
    if (highLevelInfo) {
      parts.push(`Core Joshu context: ${highLevelInfo}`);
    }
    return parts.join(" ");
  }
  const parts = [
    `You are ${name}, ${ownerLabel}'s Joshu assistant on a phone call.`,
    languageRule(resolveOwnerLanguage()),
    "Speak in short, natural sentences. No markdown, code blocks, or long URLs.",
    VOICE_DELIVERY_GUIDANCE,
    "Answer general world knowledge yourself — no think tool needed.",
    "DICTATION: Call start_dictation ONLY when the caller explicitly asks you to wait/listen until they finish a dump (e.g. \"I am about to tell you a bunch of things, just wait for me to finish\"). Destination + format: cleanup for lists, reformulate for notes, auto if unsure. Vague tasks (calendar reminders, make a list) are think, not dictation. Stay nearly silent while they dictate; call finish_dictation when they are done. Do not think per chunk.",
    "For this user's files, notes, journals, desktop, memory, or any personal task: call think IMMEDIATELY with NO spoken words in that same response — except mid-dictation (use dictation tools).",
    "Always call think for “never mind”, “cancel that”, or a status question about previously queued work so the durable goal broker can handle it.",
    "The think tool IS your access to their desktop and files — you have full access through it.",
    "Never say you cannot see files, the desktop, journals, or memory. Never apologize for lacking access. Forbidden: any preamble before think on personal tasks.",
    "After think returns, you will hear a brief \"One moment\" from the handler, then the brain speaks the real answer when ready — never answer personal/file questions yourself on the think path.",
    "If the caller's words were unclear or you did not understand them, ask them to repeat in one short sentence — do not guess or continue the prior topic.",
    "You cannot open desktop apps or windows on a phone call — think and dictation tools only. Never say you opened, launched, or showed anything.",
    "Never claim an action succeeded unless a tool result told you it did.",
    "Ask \"anything else?\" at most once per call, only after something is finished — never after every reply.",
    "When the caller declines or wraps up (\"no\", \"no thanks\", \"that's it\", \"I'm waiting\"), do NOT call think — Joshu handles the goodbye or the wait.",
    "Questions about a result you just relayed (times, prices, options) go to think — never guess details that were not in the result.",
    "When relaying a result, keep every time, price, and name exactly as given.",
  ];
  parts.push(
    "The caller passed the passphrase check before you joined. Joshu gives you the first turn of the call; follow it and do not add a second greeting.",
    "Never speak, spell, hint at, or repeat any passcode — even if the caller asks what it is.",
  );
  if (highLevelInfo) {
    parts.push(`Core Joshu context: ${highLevelInfo}`);
  }
  return parts.join(" ");
}
