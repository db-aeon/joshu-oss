/**
 * Twilio PSTN SMS gateway: inbound Messaging webhook → platform joshu_sms of the Hermes gateway.
 * Owner-only (Telephone owner mobile or TWILIO_OWNER_CALLER). Uses the box subaccount credentials.
 * Action-guard Y/N replies are handled before a text goes to the Hermes gateway.
 */

import type { Request, Router } from "express";
import express from "express";
import twilio from "twilio";

import { handleSmsApprovalIngress } from "./actionGuard/smsIngress.js";
import {
  envTrim,
  normalizePhone,
  ownerSmsPhone,
  phonesMatch,
  sendSms,
  twilioSmsAccountReady,
} from "./twilioSmsSend.js";
import { isStandaloneSelfHost } from "./boxSecrets/resolve.js";
import { recordOwnerSmsIn } from "./ownerChannel/outbox/recordWriters.js";
import { forwardOwnerSms, type OwnerSmsInbound } from "./ownerChannel/outbox/smsPlatform.js";

export { twilioSmsGatewayEnabled } from "./twilioSmsSend.js";

function normalizePublicBasePath(raw: string): string {
  if (!raw) return "";
  const p = raw.startsWith("/") ? raw : `/${raw}`;
  return p.replace(/\/+$/, "") || "";
}

function smsInboundWebhookUrl(): string | undefined {
  const explicit = envTrim("TWILIO_SMS_WEBHOOK_URL");
  if (explicit) return explicit;
  const voice = envTrim("TWILIO_VOICE_WEBHOOK_URL");
  if (!voice) return undefined;
  return voice.replace(/\/voice\/inbound\/?$/, "/sms/inbound");
}

function signatureValidationUrls(req: Request, publicBasePath: string): string[] {
  const out = new Set<string>();
  const add = (raw?: string) => {
    const u = raw?.trim();
    if (!u) return;
    out.add(u);
    if (u.endsWith("/")) out.add(u.replace(/\/+$/, ""));
    else out.add(`${u}/`);
  };

  add(smsInboundWebhookUrl());

  const proto =
    (typeof req.headers["x-forwarded-proto"] === "string"
      ? req.headers["x-forwarded-proto"].split(",")[0]?.trim()
      : undefined) || "https";
  const host =
    (typeof req.headers["x-forwarded-host"] === "string"
      ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
      : undefined) ||
    (typeof req.headers.host === "string" ? req.headers.host : "");
  if (host) {
    const base = normalizePublicBasePath(publicBasePath);
    add(`${proto}://${host}${base}/api/twilio/sms/inbound`);
  }

  return [...out];
}

function validateTwilioSmsSignature(
  authToken: string,
  signature: string,
  req: Request,
  publicBasePath: string,
): boolean {
  const params = req.body as Record<string, string>;
  for (const url of signatureValidationUrls(req, publicBasePath)) {
    if (twilio.validateRequest(authToken, signature, url, params)) return true;
  }
  return false;
}

function keywordBody(body: string): string {
  return body.trim().replace(/\s+/g, " ").toUpperCase();
}

/** The SMS send of the webhook (tests replace it). */
let gatewaySendSms: (to: string, body: string) => Promise<unknown> = sendSms;

export function setTwilioSmsGatewaySendForTests(send?: (to: string, body: string) => Promise<unknown>): void {
  gatewaySendSms = send ?? sendSms;
}

/** The fixed reply to a carrier keyword (STOP, HELP, START), or null for any other text. */
export function carrierKeywordReply(body: string): string | null {
  const kw = keywordBody(body);
  if (kw === "STOP" || kw === "STOPALL" || kw === "UNSUBSCRIBE" || kw === "CANCEL" || kw === "END" || kw === "QUIT") {
    return "You are unsubscribed from Joshu SMS. Reply START to opt back in.";
  }
  if (kw === "HELP" || kw === "INFO") {
    const help = "Joshu owner-only SMS with your box. Msg frequency varies. Reply STOP to cancel.";
    // The number of a self-hosted box is not a number of Joshu, so the reply names no support address.
    return isStandaloneSelfHost() ? help : `${help} Support: info@joshu.me`;
  }
  if (kw === "START" || kw === "UNSTOP") return "Joshu SMS enabled for this number. Text your box anytime.";
  return null;
}

export type OwnerProjectsSmsDeps = {
  projectRoot?: string;
  ownerMobile?: () => string;
  sendSms?: (to: string, body: string) => Promise<unknown>;
  approvalIngress?: (from: string, body: string, projectRoot: string) => Promise<boolean>;
  forward?: (message: OwnerSmsInbound, projectRoot: string) => Promise<unknown>;
  record?: (projectRoot: string, input: { from: string; text: string }) => Promise<unknown>;
};

/**
 * An owner text (change owner-projects, design decision 4): after the
 * owner check, the approval replies, and STOP, START, and HELP, every other text goes to the
 * listener of platform joshu_sms. The Hermes gateway answers it in the joshu_sms session. Returns
 * what happened.
 */
export async function handleOwnerProjectsSms(
  input: { from: string; body: string; messageSid: string },
  deps: OwnerProjectsSmsDeps = {},
): Promise<"not_owner" | "approval" | "keyword" | "empty" | "forwarded" | "no_owner"> {
  const projectRoot = deps.projectRoot ?? process.cwd();
  const send = deps.sendSms ?? gatewaySendSms;
  const ownerCaller = (deps.ownerMobile ?? (() => ownerSmsPhone()))();
  const { from, body, messageSid } = input;
  if (!ownerCaller) {
    console.warn("[twilio-sms] inbound ignored — set owner mobile in Telephone (or TWILIO_OWNER_CALLER)");
    return "no_owner";
  }
  if (!phonesMatch(from, ownerCaller)) {
    await send(from, "Joshu SMS is owner-only. This number does not accept texts from unknown senders.");
    return "not_owner";
  }
  const keywordReply = carrierKeywordReply(body);
  if (keywordReply) {
    await send(from, keywordReply);
    return "keyword";
  }
  // A reply to an owner prompt, after the carrier keywords and before a companion turn.
  if (await (deps.approvalIngress ?? handleSmsApprovalIngress)(from, body, projectRoot)) return "approval";
  const text = body.trim();
  if (!text) return "empty";
  const chatId = normalizePhone(ownerCaller);
  await (deps.record ?? recordOwnerSmsIn)(projectRoot, { from: chatId, text });
  const message: OwnerSmsInbound = { chat_id: chatId, user_id: chatId, text, message_id: messageSid };
  await (deps.forward ?? ((m, root) => forwardOwnerSms(m, root, { sendSms: send })))(message, projectRoot);
  return "forwarded";
}

export function registerTwilioSmsRoutes(
  router: Router,
  publicBasePath = envTrim("PUBLIC_BASE_PATH"),
): void {
  if (!twilioSmsAccountReady()) {
    console.info(
      "[twilio-sms] disabled (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, TWILIO_SMS_WEBHOOK_URL or TWILIO_VOICE_WEBHOOK_URL)",
    );
    return;
  }

  const authToken = envTrim("TWILIO_AUTH_TOKEN");
  const webhookUrl = smsInboundWebhookUrl()!;

  router.post("/api/twilio/sms/inbound", express.urlencoded({ extended: false }), async (req, res) => {
    const sig = req.headers["x-twilio-signature"];
    if (typeof sig !== "string") {
      res.status(403).send("missing signature");
      return;
    }
    if (!validateTwilioSmsSignature(authToken, sig, req, publicBasePath)) {
      console.warn("[twilio-sms] invalid Twilio signature");
      res.status(403).send("bad signature");
      return;
    }

    const from = typeof req.body?.From === "string" ? req.body.From : "";
    const body = typeof req.body?.Body === "string" ? req.body.Body : "";
    const messageSid = typeof req.body?.MessageSid === "string" ? req.body.MessageSid : "";
    console.info(`[twilio-sms] inbound from=${from} sid=${messageSid} body=${body.slice(0, 120)}`);

    // Ack immediately. The joshu_sms platform answers; its pending file keeps the text when the
    // listener is down.
    res.type("text/xml").send("<Response></Response>");
    void handleOwnerProjectsSms({ from, body, messageSid }).catch((error) => {
      console.warn("[twilio-sms] inbound handler error:", error);
    });
  });

  router.get("/api/twilio/sms/health", (_req, res) => {
    res.json({
      ok: true,
      gateway: "twilio-sms",
      webhookUrlConfigured: Boolean(webhookUrl),
      ownerConfigured: Boolean(ownerSmsPhone()),
      messagingServiceConfigured: Boolean(envTrim("TWILIO_MESSAGING_SERVICE_SID")),
    });
  });

  console.info("[twilio-sms] webhook expects POST URL:", webhookUrl);
}
