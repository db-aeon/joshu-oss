/**
 * Routes of the owner prompt store for plugin `joshu-owner-prompts` (change owner-prompt-store,
 * design.md, decisions 2 and 3). Every route is loopback only and needs the internal service key.
 *
 *   POST /api/owner-prompts                 open the owner prompt of a Hermes approval prompt
 *   GET  /api/owner-prompts/:id/wait        wait for its end (needs the resolve token)
 *   POST /api/owner-prompts/:id/cancel      the producer stopped waiting (needs the resolve token)
 *   POST /api/owner-prompts/reply           a reply in a Slack or Telegram chat (needs the resolve tokens)
 *
 * No route resolves an owner prompt with the key alone: the reply route changes only the owner
 * prompts whose resolve tokens the caller sends, and only the plugin holds them, in memory.
 */
import express, { type Request, type Response, type Router } from "express";

import { isInternalServiceRequest } from "../httpLocalhost.js";
import { COMMAND_MAX, describeStep, type StepDescription } from "./describe.js";
import { ORIGIN_DELIVERY } from "./latency.js";
import { originChannel } from "./origin.js";
import { handleOwnerReply } from "./reply.js";
import { sendOwnerPromptSms, type OwnerPromptSmsResult } from "./sms.js";
import { ownerPromptStore, tokenMatches, type OwnerPromptStore } from "./store.js";
import { ownerPromptMessage } from "./text.js";
import type { OwnerPrompt, OwnerPromptChoice } from "./types.js";

/** The longest single wait of route `wait`. The plugin waits again until the owner prompt ends. */
export const WAIT_STEP_MS = 25_000;
/** The approval timeout of Hermes when the request names none (Hermes default). */
const DEFAULT_TIMEOUT_SECONDS = 300;

export type OwnerPromptRouteOptions = {
  projectRoot?: string;
  apiKey: string;
  store?: OwnerPromptStore;
  /** The check of the jChat session index of the relay (design.md, decision 4). */
  isJChatSession: (sessionId: string) => boolean;
  /** The longest single wait; tests make it short. */
  waitStepMs?: number;
  /** Send the text of an owner prompt of route `sms` to the owner mobile (task 4.3); tests replace it. */
  sendSms?: (text: string) => Promise<OwnerPromptSmsResult>;
  /** Describe the step in plain words (change plain-approvals, decision 3); tests replace it. */
  describe?: (command: string, reason: string) => Promise<StepDescription>;
};

function text(value: unknown, max = 4000): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function choicesOf(value: unknown): OwnerPromptChoice[] {
  const list = Array.isArray(value) ? value.map(String) : ["once", "deny"];
  const allowed = (["once", "deny"] as const).filter((c) => list.includes(c));
  return allowed.includes("deny") ? [...allowed] : [...allowed, "deny"];
}

function tokenOf(req: Request): string {
  const header = req.headers["x-owner-prompt-token"];
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>).token : undefined;
  return text(typeof header === "string" ? header : body, 200);
}

function view(prompt: OwnerPrompt): Record<string, unknown> {
  return { id: prompt.id, state: prompt.state, choice: prompt.choice ?? null, expires_at: prompt.expiresAt };
}

export function registerOwnerPromptRoutes(router: Router, opts: OwnerPromptRouteOptions): void {
  const store = () => opts.store ?? ownerPromptStore(opts.projectRoot);
  const waitStep = opts.waitStepMs ?? WAIT_STEP_MS;
  // Hermes sends the whole script of a command, and a script can be long.
  const json = express.json({ limit: "1mb" });

  const authorized = (req: Request, res: Response): boolean => {
    if (isInternalServiceRequest(req, opts.apiKey)) return true;
    res.status(403).json({ ok: false, error: "internal service authentication required" });
    return false;
  };

  /** The owner prompt `:id` when the request has its resolve token, else null (the answer is sent). */
  const withToken = async (req: Request, res: Response): Promise<OwnerPrompt | null> => {
    const id = Number.parseInt(String(req.params.id ?? ""), 10);
    const prompt = Number.isInteger(id) ? await store().get(id) : null;
    if (!prompt || !tokenMatches(prompt, tokenOf(req))) {
      res.status(404).json({ ok: false, error: "no owner prompt with this id and token" });
      return null;
    }
    return prompt;
  };

  router.post("/api/owner-prompts", json, async (req: Request, res: Response) => {
    if (!authorized(req, res)) return;
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    if (body.kind !== "hermes_approval") {
      res.status(400).json({ ok: false, error: "kind must be hermes_approval" });
      return;
    }
    const sessionKey = text(body.session_key, 500);
    const sessionId = text(body.session_id, 200);
    const channel = originChannel({ sessionKey, sessionId }, opts.isJChatSession);
    const delivery = ORIGIN_DELIVERY[channel];
    if (delivery.route === "none") {
      res.json({ ok: true, deny_now: true, channel });
      return;
    }
    const seconds = Number(body.timeout_seconds);
    const timeoutSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_TIMEOUT_SECONDS;
    try {
      // One character more than the limit tells the description step that the command is cut.
      const described = await (opts.describe ?? describeStep)(text(body.command, COMMAND_MAX + 1), text(body.description, 500));
      if (!described) {
        // The owner has nothing to judge, so the box denies the step and asks nobody.
        res.json({ ok: true, deny_now: true, channel });
        return;
      }
      const { prompt, token } = await store().open({
        kind: "hermes_approval",
        origin: {
          channel,
          sessionKey,
          ...(sessionId ? { sessionId } : {}),
          ...(text(body.chat_id, 200) ? { chatId: text(body.chat_id, 200) } : {}),
          ...(text(body.thread_id, 200) ? { threadId: text(body.thread_id, 200) } : {}),
        },
        ...described,
        requestLabel: delivery.requestLabel,
        choices: choicesOf(body.choices),
        route: delivery.route,
        expiresInMs: timeoutSeconds * 1000,
        withToken: true,
      });
      const message = ownerPromptMessage(prompt);
      if (prompt.route === "sms") {
        const sent = await (opts.sendSms ?? ((t: string) => sendOwnerPromptSms(t, opts.projectRoot)))(message);
        if (!sent.ok) {
          // An owner prompt that never reached the owner ends now; the plugin then denies the step.
          await store().cancel(prompt.id, "producer_stopped");
          res.status(503).json({ ok: false, error: `the owner prompt did not reach the owner: ${sent.error}` });
          return;
        }
      }
      res.json({
        ok: true,
        id: prompt.id,
        token,
        channel,
        route: prompt.route,
        text: message,
        expires_at: prompt.expiresAt,
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: (error as Error).message });
    }
  });

  router.get("/api/owner-prompts/:id/wait", async (req: Request, res: Response) => {
    if (!authorized(req, res)) return;
    const prompt = await withToken(req, res);
    if (!prompt) return;
    await store().touch(prompt.id);
    const asked = Number(req.query.max_ms);
    const maxMs = Number.isFinite(asked) && asked >= 0 ? Math.min(asked, waitStep) : waitStep;
    const current = await store().wait(prompt.id, maxMs);
    res.json({ ok: true, ...view(current ?? prompt) });
  });

  router.post("/api/owner-prompts/:id/cancel", json, async (req: Request, res: Response) => {
    if (!authorized(req, res)) return;
    const prompt = await withToken(req, res);
    if (!prompt) return;
    if (prompt.kind !== "hermes_approval") {
      res.status(400).json({ ok: false, error: "only an owner prompt of Hermes can be cancelled here" });
      return;
    }
    const reason = (req.body as Record<string, unknown> | undefined)?.reason;
    if (reason !== "producer_stopped") {
      res.status(400).json({ ok: false, error: "reason must be producer_stopped" });
      return;
    }
    const result = await store().cancel(prompt.id, "producer_stopped");
    res.json({ ok: true, ...view(result.ok ? result.prompt : (result.prompt ?? prompt)) });
  });

  router.post("/api/owner-prompts/reply", json, async (req: Request, res: Response) => {
    if (!authorized(req, res)) return;
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const tokens = (Array.isArray(body.tokens) ? body.tokens : []).map((t) => text(t, 200)).filter(Boolean).slice(0, 50);
    if (tokens.length === 0) {
      res.json({ ok: true, handled: false });
      return;
    }
    const outcome = await handleOwnerReply(store(), text(body.text, 1000), (prompt) =>
      prompt.route === "chat" && tokens.some((token) => tokenMatches(prompt, token)),
    );
    res.json({
      ok: true,
      handled: outcome.handled,
      ...(outcome.replyText ? { reply_text: outcome.replyText } : {}),
      ...(outcome.prompt ? { prompt: view(outcome.prompt) } : {}),
    });
  });
}
