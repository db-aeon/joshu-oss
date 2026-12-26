/**
 * How a public app goes online on the request of the companion (change public-apps, design.md, D6;
 * spec public-apps, "Only the owner puts a public app online").
 *
 * The tool of the companion never sets the state online. It opens an owner prompt of kind
 * `public_app_publish` that names the public app and who gets in. The owner answers on a card in
 * jChat or by text message. Only an approved owner prompt makes this module set the state online.
 * The action guard has no part in it: the owner prompt opens also when the action guard is off,
 * because a public address is a lasting exposure and the owner must have chosen it.
 */
import { accessSentence, accessWords, appTitle, type PublicApp, type PublicAppAccess } from "@joshu/public-app-service";

import { ORIGIN_DELIVERY } from "../ownerPrompts/latency.js";
import { originChannel } from "../ownerPrompts/origin.js";
import type { OwnerPromptSmsResult } from "../ownerPrompts/sms.js";
import type { OwnerPromptStore } from "../ownerPrompts/store.js";
import { ownerPromptMessage } from "../ownerPrompts/text.js";
import type { OwnerPrompt } from "../ownerPrompts/types.js";
import { ONLINE_LIMIT_MESSAGE, type PublicAppRegistry } from "./registry.js";

/** How long the owner has to answer. The same time as a Hermes approval prompt. */
export const PUBLISH_PROMPT_MS = 5 * 60_000;
/** How long the box keeps an app passcode that no tool result has carried yet. */
const UNCOLLECTED_MS = 30 * 60_000;

export type PublishDeps = {
  store: OwnerPromptStore;
  registry: PublicAppRegistry;
  isJChatSession: (sessionId: string) => boolean;
  sendSms: (text: string) => Promise<OwnerPromptSmsResult>;
  /** Called after an approved owner prompt set the public app online. */
  onOnline?: (name: string) => Promise<void>;
  promptMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

export type PublishRequest = { name: string; access?: unknown; sessionKey?: string; sessionId?: string };

export type PublishStart =
  | { ok: true; online: true; app: PublicApp; passcode?: string }
  | { ok: true; online: false; promptId: number; route: "card" | "sms"; expiresAt: string }
  | { ok: false; status: number; reason: string; message: string };

export type PublishOutcome =
  | { state: "open"; expiresAt: string }
  | { state: "online"; app: PublicApp; passcode?: string }
  | { state: "not_online"; why: "denied" | "expired" | "cancelled" | "failed"; message: string }
  | { state: "unknown" };

type Applied = { ok: true; app: PublicApp } | { ok: false; message: string };

export function publishStep(app: PublicApp, access: PublicAppAccess): string {
  const question = app.state === "online" ? `Change who can open "${appTitle(app)}"?` : `Put "${appTitle(app)}" online?`;
  return `${question} ${accessSentence(access)}`;
}

function isPublishPrompt(prompt: OwnerPrompt): prompt is OwnerPrompt & { publicApp: NonNullable<OwnerPrompt["publicApp"]> } {
  return prompt.kind === "public_app_publish" && Boolean(prompt.publicApp);
}

export class PublishFlow {
  /** The end of each approved owner prompt of this process: the public app as it is online, or why not. */
  private readonly applied = new Map<number, Promise<Applied>>();
  /** App passcodes that the box made and that no tool result has carried yet, by public app name. */
  private readonly uncollected = new Map<string, { passcode: string; at: number }>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly onChange = (prompt: OwnerPrompt): void => {
    if (!isPublishPrompt(prompt) || prompt.state !== "approved" || this.applied.has(prompt.id)) return;
    this.applied.set(prompt.id, this.apply(prompt));
  };

  constructor(private readonly deps: PublishDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((line) => console.log(`[public-apps] ${line}`));
  }

  /** Listen to the owner prompt store. Without it, an approval changes nothing. */
  start(): void {
    this.deps.store.on("change", this.onChange);
  }

  stop(): void {
    this.deps.store.off("change", this.onChange);
  }

  /** The owner agreed: set the public app online with the setting that the owner prompt named. */
  private async apply(prompt: OwnerPrompt & { publicApp: NonNullable<OwnerPrompt["publicApp"]> }): Promise<Applied> {
    const { name, access } = prompt.publicApp;
    try {
      const result = await this.deps.registry.setOnline(name, access);
      if (!result.ok) {
        this.log(`owner prompt ${prompt.id} approved, but "${name}" did not go online: ${result.message}`);
        return { ok: false, message: result.message };
      }
      if (result.passcode) this.uncollected.set(name, { passcode: result.passcode, at: this.now() });
      await this.deps.onOnline?.(name);
      this.log(`public app "${name}" is online for ${accessWords(access)} (owner prompt ${prompt.id}, ${prompt.endedBy})`);
      return { ok: true, app: result.app };
    } catch (error) {
      this.log(`owner prompt ${prompt.id} approved, but "${name}" did not go online: ${(error as Error).message}`);
      return { ok: false, message: "The box could not write the public app registry." };
    }
  }

  /** The app passcode of `name` that no tool result has carried yet. A second call gives nothing. */
  private takePasscode(name: string): string | undefined {
    const entry = this.uncollected.get(name);
    this.uncollected.delete(name);
    return entry && this.now() - entry.at <= UNCOLLECTED_MS ? entry.passcode : undefined;
  }

  /** The app passcode of a deleted or changed public app must not reach a later tool result. */
  forget(name: string): void {
    this.uncollected.delete(name);
  }

  /** The request of the companion to put a public app online: open the owner prompt, or say why not. */
  async request(input: PublishRequest): Promise<PublishStart> {
    const app = await this.deps.registry.get(input.name);
    if (!app) return { ok: false, status: 404, reason: "not_found", message: `The box has no public app with the name "${input.name}".` };
    if (input.access !== "anyone" && input.access !== "passcode") {
      return {
        ok: false,
        status: 400,
        reason: "access_needed",
        message: 'The request does not say who gets in. Ask the owner: anyone with the address ("anyone"), or only people with the passcode ("passcode")? Then call the tool again with the answer.',
      };
    }
    const access: PublicAppAccess = input.access;
    if (app.state === "online" && app.access === access) {
      const passcode = this.takePasscode(app.name);
      return { ok: true, online: true, app, ...(passcode ? { passcode } : {}) };
    }
    if (await this.deps.registry.overOnlineLimit(app.name)) return { ok: false, status: 409, reason: "online_limit", message: ONLINE_LIMIT_MESSAGE };

    const keyChannel = originChannel({ sessionKey: input.sessionKey, sessionId: input.sessionId }, this.deps.isJChatSession);
    // A tool call does not always carry the session key of Hermes. The session id alone is enough for
    // jChat, because the jChat session index of the relay knows each jChat session.
    const channel = keyChannel === "other" && input.sessionId && this.deps.isJChatSession(input.sessionId) ? "jchat" : keyChannel;
    // A card in jChat when the request came from jChat, and a text on the owner text channel otherwise.
    const route = channel === "jchat" ? "card" : "sms";

    // One open owner prompt for each public app: a second request does not put a second card in front of the owner.
    const open = await this.deps.store.list((p) => isPublishPrompt(p) && p.state === "open" && p.publicApp.name === app.name);
    for (const old of open) {
      if (old.publicApp?.access === access && old.route === route && old.origin.sessionId === (input.sessionId || undefined)) {
        return { ok: true, online: false, promptId: old.id, route, expiresAt: old.expiresAt };
      }
      await this.deps.store.cancel(old.id, "producer_stopped");
    }

    const { prompt } = await this.deps.store.open({
      kind: "public_app_publish",
      origin: {
        channel,
        ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
      step: publishStep(app, access),
      detail: `Address: https://${app.hostname}`,
      effect: "publish",
      requestLabel: ORIGIN_DELIVERY[channel].requestLabel,
      choices: ["once", "deny"],
      route,
      expiresInMs: this.deps.promptMs ?? PUBLISH_PROMPT_MS,
      publicApp: { name: app.name, access },
    });
    if (route === "sms") {
      const sent = await this.deps.sendSms(ownerPromptMessage(prompt, this.now()));
      if (!sent.ok) {
        // An owner prompt that never reached the owner ends now, and the public app stays as it is.
        await this.deps.store.cancel(prompt.id, "producer_stopped");
        return { ok: false, status: 503, reason: "owner_not_reached", message: `The question did not reach the owner (${sent.error}), so the public app is not online. The owner can put it online in the desktop app Apps, or ask again in jChat.` };
      }
    }
    return { ok: true, online: false, promptId: prompt.id, route, expiresAt: prompt.expiresAt };
  }

  /** Wait up to `maxMs` for the end of owner prompt `promptId` of public app `name`. */
  async outcome(name: string, promptId: number, maxMs: number): Promise<PublishOutcome> {
    const first = await this.deps.store.get(promptId);
    if (!first || !isPublishPrompt(first) || first.publicApp.name !== name) return { state: "unknown" };
    const prompt = (await this.deps.store.wait(promptId, maxMs)) ?? first;
    switch (prompt.state) {
      case "open":
        return { state: "open", expiresAt: prompt.expiresAt };
      case "denied":
        return { state: "not_online", why: "denied", message: "The owner chose Not now. The public app is not online." };
      case "expired":
        return { state: "not_online", why: "expired", message: "The owner did not answer in time. The public app is not online. Ask the owner before you try again." };
      case "cancelled":
        return { state: "not_online", why: "cancelled", message: "The question to the owner ended before the owner answered. The public app is not online." };
      case "approved": {
        const applied = await this.applied.get(promptId);
        if (applied && !applied.ok) return { state: "not_online", why: "failed", message: applied.message };
        const app = applied?.app ?? (await this.deps.registry.get(name));
        if (!app || app.state !== "online") {
          // The Joshu API started again between the answer of the owner and the change of the registry.
          return { state: "not_online", why: "failed", message: "The owner agreed, but the box restarted before the public app went online. Call the tool again." };
        }
        const passcode = this.takePasscode(name);
        return { state: "online", app, ...(passcode ? { passcode } : {}) };
      }
    }
  }
}
