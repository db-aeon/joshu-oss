/**
 * Twilio PSTN SMS gateway: inbound Messaging webhook → Hermes chat → SMS reply.
 * Owner-only (Telephone owner mobile or TWILIO_OWNER_CALLER). Uses the box subaccount credentials.
 * Action-guard Y/N replies are handled before routing to Hermes chat.
 */

import type { Request, Router } from "express";
import express from "express";
import twilio from "twilio";

import { handleSmsApprovalIngress } from "./actionGuard/smsIngress.js";
import type { HermesApiRunner, HermesChatMessage } from "./hermesApi.js";
import { buildOwnerTimeSystemMessage } from "./ownerLocalTime.js";
import { ownerSmsTextFromHermesTurn, SMS_EMPTY_REPLY_FALLBACK } from "./smsHermesReply.js";
import { recordProactiveFeedback, parseFeedbackKeyword, parseTaskActionKeyword } from "./proactive/feedback.js";
import { handleProactiveTaskAction } from "./proactive/replyRouter.js";
import { composeProactiveMessage } from "./proactive/composeMessage.js";
import { resolveProactiveOwnerReply } from "./proactive/resolveOwnerReply.js";
import { readProactiveState } from "./proactive/state.js";
import { resolveJoshuFilesPaths } from "./joshuFilesPaths.js";
import {
  envTrim,
  normalizePhone,
  ownerSmsPhone,
  phonesMatch,
  sendSms,
  twilioSmsAccountReady,
} from "./twilioSmsSend.js";
import { resolveOwnerSmsSessionKey } from "./twilioSmsSession.js";
import {
  resolveProactiveFollowUpWindowMs,
  shouldRouteOwnerReplyToProactiveResolve,
} from "./proactive/ownerReplyRouting.js";
import { ownerReminderService } from "./ownerReminders/service.js";
import { tryCompletePendingHandoffForOwnerSession } from "./browserHandoff/ownerHandoffConfirm.js";
import { defaultTwilioSmsSystemPrompt } from "./twilioSmsConfig.js";
import {
  smsTurnDeadline,
  smsTurnStopReason,
  stoppedSmsTurnDeferredReply,
  stoppedSmsTurnObjective,
  stoppedSmsTurnPlainReply,
  type SmsTurnStopped,
} from "./smsTurnDeadline.js";
import { withOwnerSmsMutex } from "./twilioSmsOwnerMutex.js";
import type { RealtimeGoalBroker } from "./realtimeGoals/broker.js";
import type { RealtimeGoalOrigin } from "./realtimeGoals/types.js";
import { isOwnerProjectsEnabled } from "./ownerTasks/switch.js";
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

/** Sent once when an SMS turn is still running after `smsInterimAfterMs()`. */
export const SMS_WORKING_INTERIM = "Working on it — I'll text you when it's done.";

/** `JOSHU_SMS_INTERIM_SECONDS` (default 25; 0 turns the interim text off). */
export function smsInterimAfterMs(): number {
  const raw = Number.parseInt(process.env.JOSHU_SMS_INTERIM_SECONDS ?? "", 10);
  const seconds = Number.isFinite(raw) && raw >= 0 ? raw : 25;
  return seconds === 0 ? 2 ** 31 - 1 : seconds * 1000;
}

/**
 * The deadline stopped an SMS turn: hand the rest to a realtime goal when the
 * broker runs, and return the SMS for the owner.
 */
export async function continueStoppedSmsTurn(
  realtimeGoals: Pick<RealtimeGoalBroker, "defer"> | undefined,
  origin: RealtimeGoalOrigin,
  ownerText: string,
  stop: SmsTurnStopped,
): Promise<string> {
  if (!realtimeGoals) return stoppedSmsTurnPlainReply(stop);
  const intakeReply = stoppedSmsTurnDeferredReply(stop);
  try {
    await realtimeGoals.defer(
      { origin, text: stoppedSmsTurnObjective(ownerText, stop) },
      ownerText.trim(),
      { intakeReply },
    );
    return intakeReply;
  } catch (error) {
    console.warn("[twilio-sms] defer of stopped SMS turn failed:", error);
    return stoppedSmsTurnPlainReply(stop);
  }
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
    return "Joshu owner-only SMS with your box. Msg frequency varies. Reply STOP to cancel. Support: info@joshu.me";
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
 * An owner text while switch JOSHU_OWNER_PROJECTS is on (task 5.1, design decision 4): after the
 * owner check, the approval replies, and STOP, START, and HELP, every other text goes to the
 * listener of platform joshu_sms. No nudge keyword, no realtime-goal router, and no SMS turn of
 * Joshu: the Hermes gateway answers it in the joshu_sms session. Returns what happened.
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
  runner: HermesApiRunner,
  publicBasePath = envTrim("PUBLIC_BASE_PATH"),
  realtimeGoals?: RealtimeGoalBroker,
): void {
  if (!twilioSmsAccountReady()) {
    console.info(
      "[twilio-sms] disabled (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, TWILIO_SMS_WEBHOOK_URL or TWILIO_VOICE_WEBHOOK_URL)",
    );
    return;
  }

  const authToken = envTrim("TWILIO_AUTH_TOKEN");
  const webhookUrl = smsInboundWebhookUrl()!;
  const systemPrompt = envTrim("TWILIO_SMS_SYSTEM_PROMPT") || defaultTwilioSmsSystemPrompt();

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

    if (isOwnerProjectsEnabled()) {
      // The joshu_sms platform answers; its pending file keeps the text when the listener is down.
      res.type("text/xml").send("<Response></Response>");
      void handleOwnerProjectsSms({ from, body, messageSid }).catch((error) => {
        console.warn("[twilio-sms] owner-projects inbound handler error:", error);
      });
      return;
    }

    const configuredOwnerCaller = ownerSmsPhone();
    let durableInboundId: string | undefined;
    if (
      realtimeGoals &&
      messageSid &&
      body.trim() &&
      configuredOwnerCaller &&
      phonesMatch(from, configuredOwnerCaller)
    ) {
      try {
        durableInboundId = await realtimeGoals.reserveInbound({
          origin: {
            channel: "sms",
            sessionKey: `sms:${normalizePhone(from)}`,
            messageId: messageSid,
            replyAddress: from,
          },
          text: body.trim(),
        });
      } catch (error) {
        // Do not ACK an owner message that could not be durably reserved;
        // Twilio will retry the signed webhook.
        console.warn("[twilio-sms] durable inbound reservation failed:", error);
        res.status(503).send("temporary intake failure");
        return;
      }
    }

    // Ack immediately; reply via REST (long Hermes turn or approval handling).
    res.type("text/xml").send("<Response></Response>");

    void (async () => {
      let intakeHandled = true;
      try {
        const ownerCaller = configuredOwnerCaller;
        if (!ownerCaller) {
          console.warn(
            "[twilio-sms] inbound ignored — set owner mobile in Telephone (or TWILIO_OWNER_CALLER)",
          );
          return;
        }
        if (!phonesMatch(from, ownerCaller)) {
          await gatewaySendSms(
            from,
            "Joshu SMS is owner-only. This number does not accept texts from unknown senders.",
          );
          return;
        }

        const keywordReply = carrierKeywordReply(body);
        if (keywordReply) {
          await gatewaySendSms(from, keywordReply);
          return;
        }

        // A reply to an owner prompt, after the carrier keywords and before Hermes chat.
        if (await handleSmsApprovalIngress(from, body, process.cwd())) {
          return;
        }
        if (!body.trim()) return;

        const projectRoot = process.cwd();
        const sessionKey = resolveOwnerSmsSessionKey(from, projectRoot);
        const handoffCompleted = tryCompletePendingHandoffForOwnerSession(projectRoot, sessionKey);
        if (handoffCompleted) {
          console.info(
            `[browser-handoff] owner SMS auto-completed pending handoff=${handoffCompleted.id.slice(0, 8)}`,
          );
        }
        const taskAction = parseTaskActionKeyword(body);
        if (taskAction === "DONE") {
          // DONE soon after an owner reminder SMS stops that owner reminder (not the last nudge).
          const stopped = await ownerReminderService(projectRoot)
            .retireForOwnerDone({
              lastNudgeSentAt: readProactiveState(projectRoot).lastNudge?.sentAt,
              windowMs: resolveProactiveFollowUpWindowMs(),
            })
            .catch((error) => {
              console.warn("[owner-reminders] DONE handling failed:", error);
              return undefined;
            });
          if (stopped) {
            await gatewaySendSms(from, `Done. I stopped the reminder "${stopped.title}".`);
            return;
          }
        }
        if (taskAction) {
          const paths = resolveJoshuFilesPaths(projectRoot);
          if (paths?.filesRoot) {
            const acted = await handleProactiveTaskAction({
              action: taskAction,
              body: body.trim(),
              filesRoot: paths.filesRoot,
              projectRoot,
            });
            if (acted.action === "completed" || acted.action === "kept") {
              const ack = await composeProactiveMessage({
                kind: "reply_ack",
                projectRoot,
                ownerReplySnippet: body.trim(),
              });
              await gatewaySendSms(from, ack);
              return;
            }
          }
        }

        const feedbackKeyword = parseFeedbackKeyword(body);
        if (feedbackKeyword) {
          const fb = await recordProactiveFeedback(body, projectRoot);
          if (fb.ok) {
            await gatewaySendSms(from, fb.message);
          }
          return;
        }

        if (realtimeGoals) {
          const brokerResult = await realtimeGoals.route({
            origin: {
              channel: "sms",
              // Broker identity stays stable across Hermes' 30-minute SMS
              // transcript rotation so status/cancel still find active goals.
              sessionKey: `sms:${normalizePhone(from)}`,
              sessionId: sessionKey,
              messageId: messageSid || undefined,
              replyAddress: from,
            },
            text: body.trim(),
          });
          if (brokerResult.action === "reply") {
            await gatewaySendSms(from, brokerResult.text);
            return;
          }
        }

        // One Hermes turn at a time per owner — avoids mid-turn history injection
        // when the owner texts again before the prior streamHermesChat finishes.
        await withOwnerSmsMutex(from, async () => {
          const paths = resolveJoshuFilesPaths(projectRoot);
          const state = readProactiveState(projectRoot);
          const hasProactiveRef = shouldRouteOwnerReplyToProactiveResolve(state, body);
          // SMS rides api_server (no Hermes platform idle-reset — that would hit jChat).
          // sessionKey resolved above (handoff confirm + Hermes turn).

          if (hasProactiveRef && paths?.filesRoot) {
            const resolved = await resolveProactiveOwnerReply({
              body: body.trim(),
              filesRoot: paths.filesRoot,
              projectRoot,
              sessionKey,
              baseSystemPrompt: systemPrompt,
              runner,
            });
            if (resolved.action === "resolved" && resolved.replyText) {
              await gatewaySendSms(from, resolved.replyText);
              return;
            }
            if (resolved.action === "error" && resolved.replyText) {
              await gatewaySendSms(from, resolved.replyText);
              return;
            }
            if (resolved.action === "fallback_routed") {
              let ack = await composeProactiveMessage({
                kind: "reply_ack",
                projectRoot,
                ownerReplySnippet: body.trim(),
              });
              if (resolved.schedulingWokenTaskIds?.length) {
                ack = `${ack} I'm also picking up the scheduling follow-up now.`;
              }
              await gatewaySendSms(from, ack);
              return;
            }
            if (resolved.action === "error") {
              console.warn("[twilio-sms] proactive resolve failed:", resolved.reason);
            }
            // ignored → fall through to normal SMS chat
          }

          await runner.ensureGatewayReady();
          const smsOrigin = {
            channel: "sms" as const,
            sessionKey: `sms:${normalizePhone(from)}`,
            sessionId: sessionKey,
            messageId: messageSid || undefined,
            replyAddress: from,
          };
          const brokerContext = await realtimeGoals
            ?.buildHermesContextSnapshot(smsOrigin, { setupMention: true })
            .catch(() => undefined);
          const messages: HermesChatMessage[] = [
            buildOwnerTimeSystemMessage(process.cwd()),
            { role: "system", content: systemPrompt },
            ...(brokerContext ? [{ role: "system" as const, content: brokerContext }] : []),
            { role: "user", content: body.trim() },
          ];
          // A slow turn gets one interim text so the owner is not left guessing.
          const interim = setTimeout(() => {
            void gatewaySendSms(from, SMS_WORKING_INTERIM).catch(() => undefined);
          }, smsInterimAfterMs());
          interim.unref?.();
          // A turn that keeps making progress (a checkout) runs on; a stalled one stops.
          const deadline = smsTurnDeadline();
          let finalText: string;
          try {
            ({ finalText } = await runner.streamHermesChat(
              {
                sessionId: sessionKey,
                sessionKey,
                messages,
                signal: deadline.signal,
              },
              {
                onTool: deadline.progress,
                onDelta: deadline.progress,
                onReasoning: deadline.progress,
              },
            ));
          } catch (error) {
            const stop = smsTurnStopReason(deadline.signal);
            if (!stop) throw error;
            console.warn(`[twilio-sms] ${stop.message}`);
            await gatewaySendSms(from, await continueStoppedSmsTurn(realtimeGoals, smsOrigin, body, stop));
            return;
          } finally {
            clearTimeout(interim);
            deadline.dispose();
          }
          const reply = await ownerSmsTextFromHermesTurn(sessionKey, finalText);
          if (!reply) {
            await gatewaySendSms(from, SMS_EMPTY_REPLY_FALLBACK);
            return;
          }
          await gatewaySendSms(from, reply);
          await realtimeGoals?.recordBoxTurn(smsOrigin, reply, "hermes").catch(() => undefined);
        });
      } catch (err) {
        intakeHandled = false;
        console.warn("[twilio-sms] inbound handler error:", err);
        try {
          await gatewaySendSms(from, "Joshu hit an error processing that text. Please try again shortly.");
          intakeHandled = true;
        } catch {
          /* ignore secondary failure */
        }
      } finally {
        if (durableInboundId && intakeHandled) {
          await realtimeGoals?.completeInbound(durableInboundId).catch((error) => {
            console.warn("[twilio-sms] durable inbound completion failed:", error);
          });
        }
      }
    })();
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
