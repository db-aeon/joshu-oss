import type { Request, Response, Router } from "express";
import { isDirectLocalhostRequest, verifyArozosDesktopSession, verifySignedInDesktopOwner } from "../httpLocalhost.js";
import { directChannelSetUp } from "../ownerTasks/channelSetup.js";
import { DIRECT_CHANNELS, type DirectChannel } from "../ownerTasks/types.js";
import { ownerEmailAvailable, validateOwnerChannelChoice, validateOwnerChannelOrder } from "../ownerTextChannel.js";
import { voiceLocalServiceAuthorized } from "../realtimeGoals/voiceCallback.js";
import { reconcileOnboardingInBackground, saveOwnerMobileFromCall } from "./ownerMobileFromCall.js";
import {
  normalizeE164,
  normalizeOwnerMobile,
  readTelephoneStatus,
  channelChoiceOf,
  resolveOwnerChannelChoice,
  resolveOwnerChannelOrder,
  resolveThinkPassword,
  type TelephoneStatus,
} from "./resolve.js";
import { isOwnerChannelChoice, writeTelephoneSettingsFile, type TelephoneSettingsUpdate } from "./store.js";

/** Two spoken English words (or a short phrase) — keep STT-friendly. */
function validateThinkPassword(raw: string): string {
  const value = raw.trim().replace(/\s+/g, " ");
  if (value.length < 3) {
    throw new Error("Passphrase must be at least 3 characters");
  }
  if (value.length > 64) {
    throw new Error("Passphrase must be 64 characters or fewer");
  }
  // Prefer words/spaces/apostrophes; reject control chars.
  if (!/^[\w\s'-]+$/u.test(value)) {
    throw new Error("Passphrase may only use letters, numbers, spaces, apostrophes, and hyphens");
  }
  return value;
}

/** Weak PINs are the first thing anyone tries. */
const WEAK_PINS = /^(\d)\1+$|^(0123|1234|2345|3456|4567|5678|6789|123456|234567|345678|456789|12345678|0000|1111|4321|654321|87654321)$/;

function validatePin(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  if (!/^\d{4,8}$/.test(value)) throw new Error("PIN must be 4 to 8 digits");
  if (WEAK_PINS.test(value)) throw new Error("That PIN is too easy to guess — avoid repeated or sequential digits");
  return value;
}

/**
 * Caddy sends every /joshu/* request here without a login check. Only the
 * ArozOS desktop of the owner (or a direct localhost client) may read or change
 * the Telephone settings.
 */
async function requireDesktopSession(req: Request, res: Response): Promise<boolean> {
  if (await verifyArozosDesktopSession(req)) return true;
  res.status(401).json({ error: "desktop_session_required" });
  return false;
}

/**
 * A change, and the route that returns the passphrase, need the signed-in owner, also on localhost:
 * a shell command of the companion is a localhost request, and these settings decide who may talk
 * to the companion by phone (change telephone-settings-owner-only). JOSHU_OFFICE_TRUST_LOCALHOST=1
 * turns this check off for a local start with no ArozOS, as in the Safety settings routes.
 */
async function requireSignedInOwner(req: Request, res: Response): Promise<boolean> {
  if (!(await requireDesktopSession(req, res))) return false;
  if (process.env.JOSHU_OFFICE_TRUST_LOCALHOST === "1" || (await verifySignedInDesktopOwner(req))) return true;
  res.status(403).json({ error: "owner_session_required" });
  return false;
}

/** Spoken by the companion and shown by the apps after a change of the channel choice. */
function channelChoiceNote(choice: "sms" | "email"): string {
  return choice === "email"
    ? "Joshu will email you instead of texting. Approval requests still come by text message."
    : "Joshu will text you again.";
}

/** Channel choice from a request body: undefined when absent, throws when invalid or not possible. */
function channelChoiceUpdate(projectRoot: string, raw: unknown): "sms" | "email" | undefined {
  if (raw === undefined) return undefined;
  if (!isOwnerChannelChoice(raw)) throw new Error('ownerChannelChoice must be "sms" or "email"');
  const problem = validateOwnerChannelChoice(projectRoot, raw);
  if (problem) throw new Error(problem);
  return raw;
}

/**
 * For each direct channel, whether it is set up on the box, with the checks of directChannelSetUp
 * (the same checks as the capabilities of the task outbox). For Slack and Telegram, set up means
 * that the box has the bot token; the outbox also needs a direct chat of the owner there.
 */
export function ownerChannelSetup(projectRoot: string): Record<DirectChannel, boolean> {
  return Object.fromEntries(DIRECT_CHANNELS.map((c) => [c, directChannelSetUp(projectRoot, c)])) as Record<
    DirectChannel,
    boolean
  >;
}

const CHANNEL_NAMES: Record<DirectChannel, string> = {
  sms: "text message",
  email: "email",
  call: "phone call",
  slack: "Slack",
  telegram: "Telegram",
};

function channelList(channels: readonly DirectChannel[]): string {
  const names = channels.map((c) => CHANNEL_NAMES[c]);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")}, then ${names[names.length - 1]}`;
}

/** Spoken by the companion and shown by the apps after a change of the channel order. */
function channelOrderNote(order: readonly DirectChannel[], setup: Record<DirectChannel, boolean>): string {
  const parts = [`Joshu will try ${channelList(order)}.`];
  const notSetUp = order.filter((c) => !setup[c]);
  if (notSetUp.length) {
    parts.push(`Not set up on the box yet, so Joshu skips them: ${notSetUp.map((c) => CHANNEL_NAMES[c]).join(", ")}.`);
  }
  parts.push("Approval requests still come by text message.");
  return parts.join(" ");
}

/** The channel order and the channel setup, as the GET and PUT routes return them. */
function channelOrderView(projectRoot: string) {
  const order = resolveOwnerChannelOrder(projectRoot);
  return {
    ownerChannelOrder: order,
    ownerChannelChoice: channelChoiceOf(order),
    channelSetup: ownerChannelSetup(projectRoot),
    approvalRequests: "sms" as const,
  };
}

/** Telephone status for the apps. The passphrase only comes back from the passphrase route. */
function telephoneStatusForApps(
  projectRoot: string,
): Omit<TelephoneStatus, "thinkPassword"> & { channelSetup: Record<DirectChannel, boolean> } {
  const { thinkPassword: _passphrase, ...status } = readTelephoneStatus(projectRoot);
  return { ...status, channelSetup: ownerChannelSetup(projectRoot) };
}

export function registerTelephoneRoutes(
  router: Router,
  opts: {
    projectRoot: string;
    /** Tests replace the background onboarding reconcile. */
    reconcileOnboarding?: (projectRoot: string, reason: string) => void;
  },
): void {
  const { projectRoot } = opts;
  const reconcileOnboarding = opts.reconcileOnboarding ?? reconcileOnboardingInBackground;

  router.get("/api/telephone", async (req: Request, res: Response) => {
    if (!(await requireDesktopSession(req, res))) return;
    try {
      res.json({ ok: true, telephone: telephoneStatusForApps(projectRoot) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Button Show of the Telephone app. POST, so that no prefetch or cache keeps the passphrase. */
  router.post("/api/telephone/passphrase", async (req: Request, res: Response) => {
    if (!(await requireSignedInOwner(req, res))) return;
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, thinkPassword: resolveThinkPassword(projectRoot) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.put("/api/telephone", async (req: Request, res: Response) => {
    if (!(await requireSignedInOwner(req, res))) return;
    const body = (req.body ?? {}) as {
      thinkPassword?: string;
      phoneNumber?: string;
      ownerCaller?: string;
      pin?: string;
      trustVerifiedCallerId?: boolean;
      ownerChannelChoice?: unknown;
      ownerChannelOrder?: unknown;
    };
    try {
      const updates: TelephoneSettingsUpdate = {};
      if (typeof body.pin === "string") updates.pin = validatePin(body.pin);
      if (typeof body.trustVerifiedCallerId === "boolean") {
        updates.trustVerifiedCallerId = body.trustVerifiedCallerId;
      }
      if (typeof body.thinkPassword === "string") {
        updates.thinkPassword = validateThinkPassword(body.thinkPassword);
      }
      if (typeof body.phoneNumber === "string") {
        const n = normalizeE164(body.phoneNumber);
        if (body.phoneNumber.trim() && !n) {
          throw new Error("Phone number looks invalid");
        }
        updates.phoneNumber = n;
      }
      if (typeof body.ownerCaller === "string") {
        const n = normalizeOwnerMobile(body.ownerCaller);
        if (body.ownerCaller.trim() && !n) {
          throw new Error("Owner mobile looks invalid — use a full number with country code (e.g. +1…)");
        }
        updates.ownerCaller = n;
      }
      if (body.ownerChannelChoice !== undefined && !isOwnerChannelChoice(body.ownerChannelChoice)) {
        throw new Error('ownerChannelChoice must be "sms" or "email"');
      }
      // Checked before any write, so that a refused order saves nothing.
      const order = body.ownerChannelOrder !== undefined ? validateOwnerChannelOrder(body.ownerChannelOrder) : undefined;
      const choiceChanged =
        body.ownerChannelChoice !== undefined && body.ownerChannelChoice !== resolveOwnerChannelChoice(projectRoot);
      if (!Object.keys(updates).length && body.ownerChannelChoice === undefined && !order) {
        res.status(400).json({
          error:
            "Provide thinkPassword, phoneNumber, ownerCaller, pin, trustVerifiedCallerId, ownerChannelChoice, and/or ownerChannelOrder",
        });
        return;
      }
      if (Object.keys(updates).length) writeTelephoneSettingsFile(updates, projectRoot);
      if (order) {
        updates.ownerChannelOrder = order;
        writeTelephoneSettingsFile({ ownerChannelOrder: order }, projectRoot);
        console.info(`[telephone] channel order set to ${order.join(",")} from the Telephone app`);
      }
      // After the owner mobile is saved, so that "sms" with a new mobile in the same save passes.
      if (choiceChanged) {
        updates.ownerChannelChoice = channelChoiceUpdate(projectRoot, body.ownerChannelChoice);
        writeTelephoneSettingsFile({ ownerChannelChoice: updates.ownerChannelChoice }, projectRoot);
      }
      if (updates.ownerCaller !== undefined) reconcileOnboarding(projectRoot, "telephone save");
      const notes: string[] = [];
      if (updates.thinkPassword !== undefined) {
        notes.push("Passphrase saved. New inbound calls will use it immediately.");
      }
      if (updates.pin !== undefined) {
        notes.push(updates.pin ? "PIN saved. Callers can key it in instead of saying the passphrase." : "PIN removed.");
      }
      if (updates.trustVerifiedCallerId !== undefined) {
        notes.push(
          updates.trustVerifiedCallerId
            ? "Calls from your verified mobile number skip the passphrase."
            : "Every call asks for the passphrase again.",
        );
      }
      if (updates.ownerChannelChoice !== undefined) notes.push(channelChoiceNote(updates.ownerChannelChoice));
      if (updates.ownerChannelOrder !== undefined) {
        notes.push(channelOrderNote(resolveOwnerChannelOrder(projectRoot), ownerChannelSetup(projectRoot)));
      }
      if (updates.ownerCaller !== undefined) {
        notes.push(
          updates.ownerCaller
            ? "Owner mobile saved. SMS approvals and the owner voice greeting use it immediately."
            : "Owner mobile cleared. SMS approvals stay off until a number is set again.",
        );
      }
      res.json({
        ok: true,
        telephone: telephoneStatusForApps(projectRoot),
        note: notes.join(" ") || "Saved.",
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Channel choice for the companion (tools owner_channel_get and
   * owner_channel_set of the connectors MCP server). Localhost only: Caddy
   * must not reach these routes.
   */
  router.get("/api/owner-channel", (req: Request, res: Response) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ ok: false, error: "owner channel API is localhost-only" });
      return;
    }
    const status = readTelephoneStatus(projectRoot);
    res.json({
      ok: true,
      ...channelOrderView(projectRoot),
      ownerMobileSet: status.ownerCallerConfigured,
      emailAvailable: ownerEmailAvailable(projectRoot),
    });
  });

  router.put("/api/owner-channel", (req: Request, res: Response) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ ok: false, error: "owner channel API is localhost-only" });
      return;
    }
    const raw = (req.body ?? {}) as { ownerChannelChoice?: unknown; channel?: unknown };
    try {
      const choice = channelChoiceUpdate(projectRoot, raw.ownerChannelChoice ?? raw.channel);
      if (!choice) throw new Error('ownerChannelChoice ("sms" or "email") is required');
      // The store moves the channel to the front of a saved channel order.
      writeTelephoneSettingsFile({ ownerChannelChoice: choice }, projectRoot);
      console.info(`[telephone] channel choice set to ${choice}`);
      res.json({ ok: true, ...channelOrderView(projectRoot), note: channelChoiceNote(choice) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Channel order for the companion (tools owner_channel_order_get and owner_channel_order_set of
   * the connectors MCP server). Localhost only, like /api/owner-channel.
   */
  router.get("/api/owner-channel/order", (req: Request, res: Response) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ ok: false, error: "owner channel API is localhost-only" });
      return;
    }
    res.json({ ok: true, ...channelOrderView(projectRoot), channels: DIRECT_CHANNELS });
  });

  router.put("/api/owner-channel/order", (req: Request, res: Response) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ ok: false, error: "owner channel API is localhost-only" });
      return;
    }
    const raw = (req.body ?? {}) as { order?: unknown; ownerChannelOrder?: unknown };
    try {
      const order = validateOwnerChannelOrder(raw.order ?? raw.ownerChannelOrder);
      writeTelephoneSettingsFile({ ownerChannelOrder: order }, projectRoot);
      console.info(`[telephone] channel order set to ${order.join(",")}`);
      const view = channelOrderView(projectRoot);
      res.json({ ok: true, ...view, note: channelOrderNote(view.ownerChannelOrder, view.channelSetup) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Owner mobile offer: the voice service saves the caller ID of an unlocked
   * call after the owner said yes. Never replaces an owner mobile.
   */
  router.post("/api/telephone/owner-mobile/from-call", (req: Request, res: Response) => {
    if (!voiceLocalServiceAuthorized(req)) {
      res.status(403).json({ error: "voice service auth required" });
      return;
    }
    const body = (req.body ?? {}) as { callSid?: unknown; caller?: unknown };
    const callSid = typeof body.callSid === "string" ? body.callSid.trim() : "";
    const caller = typeof body.caller === "string" ? body.caller.trim() : "";
    if (!callSid || !caller) {
      res.status(400).json({ status: "invalid", error: "callSid and caller are required" });
      return;
    }
    try {
      const result = saveOwnerMobileFromCall(projectRoot, caller, reconcileOnboarding);
      const lastDigits = caller.replace(/\D/g, "").slice(-4);
      console.info(`[telephone] owner mobile from call call=${callSid} number=…${lastDigits} status=${result.status}`);
      const httpStatus = result.status === "saved" ? 200 : result.status === "already_set" ? 409 : 400;
      res.status(httpStatus).json(result);
    } catch (err) {
      res.status(500).json({ status: "error", error: err instanceof Error ? err.message : String(err) });
    }
  });
}
