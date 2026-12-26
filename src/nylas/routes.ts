import type { Request, Response, Router } from "express";
import {
  createAgentAccount,
  createEvent,
  destroyEvent,
  getEvent,
  getMessage,
  listEvents,
  listMessages,
  sendMessage,
  updateEvent,
  updateMessage,
  type NylasMessageDetail,
} from "./client.js";
import {
  buildQuotedParentHtml,
  buildReplyRecipientError,
  recipientsNotOnThread,
  replyAllRecipients,
  REPLY_RECIPIENT_NOT_ON_THREAD,
  withAddedRecipients,
} from "./replyAll.js";
import { resolveOwnerEmails } from "../ea/agentAuthorization.js";
import { resolveJoshuAgentEmails } from "../ea/ingestFilters.js";
import { isNylasConfigured } from "./config.js";
import { DEFAULT_ASSISTANT_NAME, readAgentProfile, updateAgentProfile, type NylasAgentProfile } from "./profile.js";
import { resolveJoshuIdentity } from "../joshuIdentity.js";
import { resolveEventWindow, resolveListEventsWindow, type LocalSlotInput } from "./localSlot.js";
import { buildJoshuSignedEmailHtml } from "../email/joshuEmailSignature.js";
import { readAgentGrant, writeAgentGrant } from "./store.js";
import { companionGrantPushAllowed } from "../connectors/apiAccess.js";
import { parseOptionalRecipients, parseRequiredTo, type MailRecipient } from "./recipients.js";
import { agentRestWriteBlocked } from "../actionGuard/agentRestGate.js";
import { gateNylasSendRequest, isJmailOwnerSend } from "../actionGuard/nylasSendGate.js";
import { respondNylasSendGate } from "../actionGuard/nylasSendGateResponse.js";
import { applySchedulingSendFollowup } from "../ea/schedulingSendFollowup.js";
import { resolveJoshuFilesPaths } from "../joshuFilesPaths.js";
import { claimOwnerOkQuestion, type OwnerOkQuestionClaim } from "../ea/ownerOkQuestionClaim.js";
import { authorizeCompanionSend, OWNER_OK_NOT_NEEDED, recordCompanionSend } from "./sendAuthorization.js";
import {
  ensureOwnerCcOnExternalSend,
  resolveOwnerThreadVisibilityFromSourcePath,
} from "../ea/ownerMailVisibility.js";
import { buildReplySubjectMismatchError, replySubjectsMatch } from "./replySubject.js";
import { loadNylasSendAttachments } from "./attachments.js";
import { TaskFileStore } from "../ownerTasks/taskFile.js";
import { taskFilesDir } from "../ownerTasks/paths.js";

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The task of the owner whose worker sends this email, or undefined (change
 * owner-email-companion-turn, task 3.1). The worker passes kanbanTaskId; it counts only when the
 * Kanban task has a task file, so a send of another worker
 * records no task.
 */
async function ownerTaskOfSend(projectRoot: string, body: Record<string, unknown>): Promise<string | undefined> {
  const id = readString(body.kanbanTaskId) || readString(body.kanban_task_id);
  if (!id) return undefined;
  try {
    const file = await new TaskFileStore(taskFilesDir(projectRoot)).read(id);
    return file ? file.taskId : undefined;
  } catch {
    return undefined;
  }
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function slotInputFromRecord(raw: Record<string, unknown>): LocalSlotInput {
  return {
    date: readString(raw.date) || undefined,
    startLocal: readString(raw.startLocal) || readString(raw.start_local) || readString(raw.startTimeLocal) || undefined,
    endLocal: readString(raw.endLocal) || readString(raw.end_local) || readString(raw.endTimeLocal) || undefined,
    timezone: readString(raw.timezone) || readString(raw.timeZone) || undefined,
    startTime: readNumber(raw.startTime ?? raw.start),
    endTime: readNumber(raw.endTime ?? raw.end),
  };
}

function slotInputFromQuery(query: Request["query"]): LocalSlotInput {
  const q = query as Record<string, unknown>;
  return slotInputFromRecord(q);
}

function parseParticipantList(
  raw: unknown,
): Array<{ email: string; name?: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ email: string; name?: string }> = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const row = p as Record<string, unknown>;
    const email = readString(row.email);
    if (!email) continue;
    const name = readString(row.name);
    out.push(name ? { email, name } : { email });
  }
  return out.length > 0 ? out : undefined;
}

export function registerNylasRoutes(router: Router, opts: { projectRoot: string }): void {
  router.get("/api/nylas/status", (_req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    res.json({
      configured: isNylasConfigured(),
      agent: agent
        ? { provisioned: true, grantId: agent.grantId, email: agent.email, createdAt: agent.createdAt }
        : { provisioned: false },
      profile: readAgentProfile(opts.projectRoot),
    });
  });

  router.post("/api/nylas/agent", async (req: Request, res: Response) => {
    if (!isNylasConfigured()) {
      res.status(503).json({ error: "Set NYLAS_API_KEY on the Joshu server" });
      return;
    }
    const email = readString((req.body as { email?: unknown })?.email);
    if (!email) {
      res.status(400).json({ error: "email is required (e.g. agent@yourdomain.com)" });
      return;
    }
    try {
      const record = await createAgentAccount(email);
      writeAgentGrant(record, opts.projectRoot);
      updateAgentProfile({ assistantEmail: record.email }, opts.projectRoot);
      res.json({ ok: true, agent: record });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  /**
   * Import a grant created by the control plane (signup provisioning). Open to the internet,
   * because the control plane pushes over HTTPS; it never replaces another grant.
   */
  router.post("/api/nylas/agent/import", async (req: Request, res: Response) => {
    const body = req.body as { grantId?: unknown; email?: unknown };
    const grantId = readString(body.grantId);
    const email = readString(body.email);
    if (!grantId || !email) {
      res.status(400).json({ error: "grantId and email are required" });
      return;
    }
    const saved = readAgentGrant(opts.projectRoot);
    if (!companionGrantPushAllowed(saved, { grantId, email })) {
      console.warn(`[nylas] companion grant push refused grant=${grantId} (box has another grant)`);
      res.status(409).json({ error: "grant_already_set" });
      return;
    }
    if (saved?.grantId === grantId) {
      res.json({ ok: true, agent: saved });
      return;
    }
    console.info(`[nylas] companion grant imported grant=${grantId}`);
    const record = {
      grantId,
      email,
      createdAt: new Date().toISOString(),
    };
    writeAgentGrant(record, opts.projectRoot);
    updateAgentProfile({ assistantEmail: email }, opts.projectRoot);
    res.json({ ok: true, agent: record });
  });

  router.post("/api/nylas/messages/send", async (req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox — provision via jMail first" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const subject = readString(body.subject);
    const text = readString(body.body);
    let to: ReturnType<typeof parseRequiredTo>;
    let cc: ReturnType<typeof parseOptionalRecipients>;
    let bcc: ReturnType<typeof parseOptionalRecipients>;
    let addRecipients: MailRecipient[];
    try {
      to = parseRequiredTo(body.to);
      cc = parseOptionalRecipients(body.cc, "cc");
      bcc = parseOptionalRecipients(body.bcc, "bcc");
      // People the owner asked to add to a thread. They go in CC when the worker did not place them.
      addRecipients = parseOptionalRecipients(body.addRecipients, "addRecipients") ?? [];
      cc = withAddedRecipients({ to, cc, bcc, add: addRecipients });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    if (!subject || !text) {
      res.status(400).json({ error: "subject and body are required" });
      return;
    }
    const filesPaths = resolveJoshuFilesPaths(opts.projectRoot);
    let attachments;
    try {
      attachments = loadNylasSendAttachments(body.attachments, filesPaths?.desktopRoot);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    const replyToMessageId = readString(body.replyToMessageId) || undefined;
    const sourcePath = readString(body.sourcePath) || readString(body.source_path) || undefined;
    const filesRoot = filesPaths?.filesRoot ?? null;
    const sendAuth = await authorizeCompanionSend({
      projectRoot: opts.projectRoot,
      filesRoot,
      recipients: [...to, ...(cc ?? []), ...(bcc ?? [])].map((r) => r.email),
      replyToMessageId,
      sourcePath,
      ownerSentFromJmail: isJmailOwnerSend(req),
      ownerOkQuestion: body.ownerOkQuestion === true || body.owner_ok_question === true,
    });
    if (!sendAuth.allowed) {
      if (sendAuth.ownerOkNotNeeded) {
        res.status(409).json({ error: OWNER_OK_NOT_NEEDED, reason: sendAuth.reason });
        return;
      }
      res.status(403).json({ error: "mail_send_not_authorized", reason: sendAuth.reason });
      return;
    }
    // Fail (do not mutate) when a reply would fork Gmail threading via subject decoration.
    // Runs before action guard so the owner is not asked to approve a send that cannot thread.
    let parent: NylasMessageDetail | undefined;
    if (replyToMessageId) {
      try {
        parent = await getMessage(agent.grantId, replyToMessageId);
        const expectedSubject = (parent.subject ?? "").trim();
        if (expectedSubject && !replySubjectsMatch(subject, expectedSubject)) {
          res.status(400).json(
            buildReplySubjectMismatchError({ got: subject, expected: expectedSubject }),
          );
          return;
        }
      } catch (err) {
        res.status(400).json({
          error: "reply_parent_message_unavailable",
          reason: (err as Error).message,
          hint: "replyToMessageId must be a Nylas message id that exists in the agent mailbox. Use the message_id / external_id from the thread mirror.",
        });
        return;
      }
    }
    // A reply of the companion goes only to the reply-all recipients of the parent message and the
    // owner (spec companion-email-send). The owner writing in jMail picks recipients freely.
    const companionReplyParent = parent && !isJmailOwnerSend(req) ? parent : undefined;
    let addedRecipients: string[] = [];
    if (companionReplyParent) {
      const replyAll = replyAllRecipients(companionReplyParent, resolveJoshuAgentEmails(opts.projectRoot));
      const ownerEmails = resolveOwnerEmails(opts.projectRoot);
      const notOnThread = recipientsNotOnThread({
        recipients: [...to, ...(cc ?? []), ...(bcc ?? [])],
        replyAll: [...replyAll, ...addRecipients.map((r) => r.email.toLowerCase())],
        ownerEmails,
      });
      if (notOnThread.length > 0) {
        console.warn(
          `[nylas-send] ${REPLY_RECIPIENT_NOT_ON_THREAD} reply_to=${replyToMessageId} refused=${notOnThread.join(",")}`,
        );
        res.status(400).json(buildReplyRecipientError({ recipients: notOnThread, allowed: replyAll }));
        return;
      }
      addedRecipients = recipientsNotOnThread({ recipients: addRecipients, replyAll, ownerEmails });
      if (addedRecipients.length > 0) {
        console.info(
          `[nylas-send] reply_recipients_added reply_to=${replyToMessageId} added=${addedRecipients.join(",")}`,
        );
      }
    }
    // Owner visibility: auto-CC primary work email on external sends; surface thread context for action guard.
    let ownerOnThread: boolean | undefined;
    let ownerCcAdded = false;
    let threadContextSnippet: string | undefined;
    if (!isJmailOwnerSend(req)) {
      const ccResult = ensureOwnerCcOnExternalSend({
        to,
        cc,
        bcc,
        projectRoot: opts.projectRoot,
      });
      cc = ccResult.cc;
      ownerCcAdded = ccResult.ownerCcAdded;
      if (ownerCcAdded) {
        const threadRef =
          readString(body.threadId) ||
          readString(body.thread_id) ||
          sourcePath ||
          "";
        console.info(
          `[nylas-send] owner_cc_enforced to=${to.map((r) => r.email).join(",")} thread=${threadRef}`,
        );
      }
      if (sourcePath) {
        if (filesRoot) {
          const visibility = await resolveOwnerThreadVisibilityFromSourcePath({
            filesRoot,
            sourcePath,
            projectRoot: opts.projectRoot,
          });
          if (visibility) {
            ownerOnThread = visibility.ownerOnThread;
            threadContextSnippet = visibility.threadContextSnippet;
          }
        }
      }
    }
    const gateBody: Record<string, unknown> = {
      ...body,
      cc,
      ...(ownerOnThread !== undefined ? { ownerOnThread } : {}),
      ...(ownerCcAdded ? { ownerCcAdded: true } : {}),
      ...(addedRecipients.length > 0 ? { addedRecipients } : {}),
      ...(threadContextSnippet ? { threadContextSnippet } : {}),
    };
    const gate = await gateNylasSendRequest(req, gateBody, opts.projectRoot);
    if (!respondNylasSendGate(res, gate)) {
      return;
    }
    // One owner-OK question for one matter: claim it right before the send, so that a worker that
    // asks about another thread of the same matter at the same time gets the refusal.
    let ownerOkClaim: OwnerOkQuestionClaim | undefined;
    if (sendAuth.needsOwnerOkClaim && sendAuth.ownerOkQuestionThreadId && filesRoot) {
      ownerOkClaim = await claimOwnerOkQuestion({
        filesRoot,
        projectRoot: opts.projectRoot,
        threadId: sendAuth.ownerOkQuestionThreadId,
      });
      if (!ownerOkClaim.claimed) {
        res.status(409).json({ error: OWNER_OK_NOT_NEEDED, reason: ownerOkClaim.reason });
        return;
      }
    }
    try {
      const identity = resolveJoshuIdentity(opts.projectRoot);
      const signedHtml = buildJoshuSignedEmailHtml(text, {
        name: identity.name,
        portraitImageUrl: identity.imageUrl ?? undefined,
        ownerDisplayName: identity.owner.displayName,
      });
      // The quoted parent message goes after the signature, as in Gmail. It is safe: every
      // recipient of the reply already got the parent message, or is the owner.
      const bodyHtml = companionReplyParent
        ? signedHtml +
          buildQuotedParentHtml(companionReplyParent, readAgentProfile(opts.projectRoot)?.timezone)
        : signedHtml;
      const id = await sendMessage(agent.grantId, {
        from: agent.email,
        to,
        cc,
        bcc,
        subject,
        body: bodyHtml,
        replyToMessageId,
        attachments,
      });
      await recordCompanionSend({
        filesRoot,
        sendAuth,
        messageId: id,
        replyToMessageId,
        sourcePath,
        subject,
        ownerTaskId: await ownerTaskOfSend(opts.projectRoot, body),
        matterThreadIds: ownerOkClaim?.claimed ? ownerOkClaim.matterThreadIds : undefined,
      });
      // After sync approval (or guard off), rewrite meeting block_reason so
      // "awaiting owner approval" does not linger once mail has left.
      void applySchedulingSendFollowup({
        projectRoot: opts.projectRoot,
        body,
        outcome: { kind: "delivered", messageId: id },
      });
      res.json({
        ok: true,
        messageId: id,
        from: agent.email,
        to: to.map((r) => r.email),
        cc: cc?.map((r) => r.email),
        attachments: attachments.map((att) => ({
          filename: att.filename,
          contentType: att.contentType,
          size: att.size,
        })),
      });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    } finally {
      if (ownerOkClaim?.claimed) ownerOkClaim.release();
    }
  });

  router.get("/api/nylas/messages", async (req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const limit = Number(req.query.limit ?? 25);
    const unread = req.query.unread === "true";
    const search = readString(req.query.q) || readString(req.query.search_query_native);
    try {
      const messages = await listMessages(agent.grantId, {
        limit: Number.isFinite(limit) ? limit : 25,
        unread,
        searchQueryNative: search || undefined,
      });
      res.json({ messages, grantId: agent.grantId, email: agent.email });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.get("/api/nylas/messages/:messageId", async (req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const messageId = readString(req.params.messageId);
    if (!messageId) {
      res.status(400).json({ error: "messageId is required" });
      return;
    }
    try {
      const message = await getMessage(agent.grantId, messageId);
      res.json({ message, email: agent.email });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.patch("/api/nylas/messages/:messageId", async (req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const messageId = readString(req.params.messageId);
    if (!messageId) {
      res.status(400).json({ error: "messageId is required" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: { unread?: boolean; starred?: boolean } = {};
    if (typeof body.unread === "boolean") patch.unread = body.unread;
    if (typeof body.starred === "boolean") patch.starred = body.starred;
    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: "Provide unread and/or starred booleans" });
      return;
    }
    try {
      const message = await updateMessage(agent.grantId, messageId, patch);
      res.json({ ok: true, message });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.post("/api/nylas/test-send", async (req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox" });
      return;
    }
    const to = readString((req.body as { to?: unknown })?.to);
    if (!to) {
      res.status(400).json({ error: "to is required (recipient email)" });
      return;
    }
    const testBody = {
      to,
      subject: "Joshu agent mailbox test",
      body: "This is a test message from your Nylas Agent Account.",
    };
    const gate = await gateNylasSendRequest(req, testBody, opts.projectRoot);
    if (!respondNylasSendGate(res, gate)) {
      return;
    }
    try {
      const identity = resolveJoshuIdentity(opts.projectRoot);
      const bodyHtml = buildJoshuSignedEmailHtml(
        "This is a test message from your Nylas Agent Account.",
        {
          name: identity.name,
          portraitImageUrl: identity.imageUrl ?? undefined,
          ownerDisplayName: identity.owner.displayName,
        },
      );
      const id = await sendMessage(agent.grantId, {
        from: agent.email,
        to: [{ email: to }],
        subject: "Joshu agent mailbox test",
        body: bodyHtml,
      });
      res.json({ ok: true, messageId: id, from: agent.email, to });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.get("/api/nylas/events", async (req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const limit = readNumber(req.query.limit) ?? 50;
    const calendarId = readString(req.query.calendar_id) || readString(req.query.calendarId) || "primary";
    let start: number;
    let end: number;
    try {
      const window = resolveListEventsWindow(slotInputFromQuery(req.query));
      start = window.start;
      end = window.end;
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    try {
      const events = await listEvents(agent.grantId, { calendarId, start, end, limit });
      res.json({ events, grantId: agent.grantId, email: agent.email, calendarId, start, end });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.get("/api/nylas/events/:eventId", async (req: Request, res: Response) => {
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const eventId = readString(req.params.eventId);
    if (!eventId) {
      res.status(400).json({ error: "eventId is required" });
      return;
    }
    const calendarId = readString(req.query.calendar_id) || readString(req.query.calendarId) || "primary";
    try {
      const event = await getEvent(agent.grantId, eventId, calendarId);
      res.json({ event, email: agent.email });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.post("/api/nylas/events", async (req: Request, res: Response) => {
    if (agentRestWriteBlocked(req)) {
      res.status(403).json({
        error:
          "Nylas calendar writes are disabled for agents. Book on the owner Google calendar with connectors MCP google_calendar_create_event.",
      });
      return;
    }
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title = readString(body.title);
    let startTime: number;
    let endTime: number;
    let timezone: string | undefined;
    try {
      const window = resolveEventWindow(slotInputFromRecord(body));
      startTime = window.startTime;
      endTime = window.endTime;
      timezone = window.timezone;
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    if (!title) {
      res.status(400).json({ error: "title is required" });
      return;
    }
    const participants = parseParticipantList(body.participants);

    try {
      const event = await createEvent(agent.grantId, {
        calendarId: readString(body.calendarId) || readString(body.calendar_id) || "primary",
        title,
        startTime,
        endTime,
        timezone,
        description: readString(body.description) || undefined,
        location: readString(body.location) || undefined,
        participants,
        notifyParticipants: typeof body.notifyParticipants === "boolean" ? body.notifyParticipants : undefined,
      });
      res.json({ ok: true, event });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.patch("/api/nylas/events/:eventId", async (req: Request, res: Response) => {
    if (agentRestWriteBlocked(req)) {
      res.status(403).json({
        error:
          "Nylas calendar writes are disabled for agents. Update the owner Google calendar with connectors MCP google_calendar_update_event.",
      });
      return;
    }
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const eventId = readString(req.params.eventId);
    if (!eventId) {
      res.status(400).json({ error: "eventId is required" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const participants = parseParticipantList(body.participants);
    let startTime: number | undefined;
    let endTime: number | undefined;
    let timezone: string | undefined;
    const hasSlotFields =
      readNumber(body.startTime) != null ||
      readNumber(body.endTime) != null ||
      readString(body.date) ||
      readString(body.startLocal) ||
      readString(body.endLocal);
    if (hasSlotFields) {
      try {
        const window = resolveEventWindow(slotInputFromRecord(body));
        startTime = window.startTime;
        endTime = window.endTime;
        timezone = window.timezone;
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
    }

    try {
      const event = await updateEvent(agent.grantId, eventId, {
        calendarId: readString(body.calendarId) || readString(body.calendar_id) || "primary",
        title: readString(body.title) || undefined,
        startTime,
        endTime,
        timezone: timezone ?? (readString(body.timezone) || undefined),
        description: readString(body.description) || undefined,
        location: readString(body.location) || undefined,
        participants,
        notifyParticipants: typeof body.notifyParticipants === "boolean" ? body.notifyParticipants : undefined,
      });
      res.json({ ok: true, event });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.delete("/api/nylas/events/:eventId", async (req: Request, res: Response) => {
    if (agentRestWriteBlocked(req)) {
      res.status(403).json({ error: "Delete actions are disabled for agents." });
      return;
    }
    const agent = readAgentGrant(opts.projectRoot);
    if (!agent) {
      res.status(404).json({ error: "No agent mailbox provisioned" });
      return;
    }
    const eventId = readString(req.params.eventId);
    if (!eventId) {
      res.status(400).json({ error: "eventId is required" });
      return;
    }
    const calendarId = readString(req.query.calendar_id) || readString(req.query.calendarId) || "primary";
    try {
      await destroyEvent(agent.grantId, eventId, calendarId);
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.get("/api/nylas/profile", (_req: Request, res: Response) => {
    res.json({ profile: readAgentProfile(opts.projectRoot) });
  });

  router.post("/api/nylas/profile", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const defaults = resolveJoshuIdentity(opts.projectRoot);
    const fields: NylasAgentProfile = {
      ownerName: readString(body.ownerName),
      assistantName: readString(body.assistantName) || defaults.name || DEFAULT_ASSISTANT_NAME,
      assistantEmail: readString(body.assistantEmail),
      primaryWorkEmail: readString(body.primaryWorkEmail),
      personalEmail: readString(body.personalEmail),
      timezone: readString(body.timezone),
      targetMarket: readString(body.targetMarket),
      targetGeography: readString(body.targetGeography),
      spendingThreshold: readString(body.spendingThreshold),
      urgentChannel: readString(body.urgentChannel),
      workingHoursStart: readString(body.workingHoursStart),
      workingHoursEnd: readString(body.workingHoursEnd),
    };
    const ok = updateAgentProfile(fields, opts.projectRoot);
    if (!ok) {
      res.status(404).json({ error: "Could not write agent profile — is ArozOS data available?" });
      return;
    }
    res.json({ ok: true, profile: readAgentProfile(opts.projectRoot) });
  });

  /** @deprecated Use POST /api/nylas/profile */
  router.post("/api/nylas/tools", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const defaults = resolveJoshuIdentity(opts.projectRoot);
    const ok = updateAgentProfile(
      {
        ownerName: readString(body.ownerName),
        assistantName: readString(body.assistantName) || defaults.name || DEFAULT_ASSISTANT_NAME,
        assistantEmail: readString(body.assistantEmail),
        primaryWorkEmail: readString(body.primaryWorkEmail),
        personalEmail: readString(body.personalEmail),
        timezone: readString(body.timezone),
        targetMarket: readString(body.targetMarket),
        targetGeography: readString(body.targetGeography),
        spendingThreshold: readString(body.spendingThreshold),
        urgentChannel: readString(body.urgentChannel),
        workingHoursStart: readString(body.workingHoursStart),
        workingHoursEnd: readString(body.workingHoursEnd),
      },
      opts.projectRoot,
    );
    if (!ok) {
      res.status(404).json({ error: "Could not write agent profile — is ArozOS data available?" });
      return;
    }
    res.json({ ok: true, profile: readAgentProfile(opts.projectRoot) });
  });
}
