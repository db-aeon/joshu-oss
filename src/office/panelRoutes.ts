/**
 * Routes of the Office panel (change office-companion-edits):
 * - The Office app (desktop session only, never a localhost request of a box process): the event
 *   stream, the answers to a tool call, the suggestions, the decisions, and the formula results.
 * - Plugin joshu-office (direct localhost request only): POST /api/office/tool. It can read the
 *   open file and make suggestions. It cannot decide on a suggestion.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Request, Response, Router } from "express";
import { parseRoot } from "../filesApi.js";
import { isDirectLocalhostRequest, verifyArozosDesktopSession } from "../httpLocalhost.js";
import { SSE_HEADERS, sseSend, startSseHeartbeat } from "../httpSse.js";
import { HERMES_SCRATCH_DIR } from "../joshuFilesPaths.js";
import { isOfficeChangeMode, onOfficeChangeMode, readOfficeChangeMode, writeOfficeChangeMode } from "./changeMode.js";
import { formulaResults, OfficeBlobs, type FormulaChange } from "./formulaResults.js";
import { download, localEditorUrl, officeFileType, officeSecret, type OfficeTarget } from "./officeEditor.js";
import { OfficePanelHub, ASK_TIMEOUT_MS, RECONNECT_WAIT_MS, type OfficeWindow, type PanelAnswer } from "./panelHub.js";
import type { OfficeRouteOptions } from "./routes.js";
import type { OfficeSessions } from "./sessions.js";
import { newSuggestionId, type OfficeSuggestion, type OfficeSuggestionStore } from "./suggestions.js";
import type { OfficeUseLog } from "./use.js";

/** How often the box looks for another writer of an open file (spec: the owner knows within 15 seconds). */
const WATCH_MS = 5_000;
const MAX_CHANGES = 40;
/** With "Make changes without asking", the tool waits this long to tell the companion which changes are in the file. */
const APPLY_WAIT_MS = 15_000;

export interface OfficePanelRouteOptions extends OfficeRouteOptions {
  sessions: OfficeSessions;
  suggestions: OfficeSuggestionStore;
  use: OfficeUseLog;
  resolveTarget: (target: OfficeTarget) => string | null;
}

/** One result of the office bridge for one suggested change. */
interface MadeResult {
  id: string;
  ok: boolean;
  error?: string;
  suggestion?: Pick<OfficeSuggestion, "place" | "old" | "new" | "format" | "reason" | "target">;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const PANEL_ID = /^[a-z0-9]{8,40}$/;

/** Returns the hub of the open Office windows, for a rename. */
export function registerOfficePanelRoutes(router: Router, opts: OfficePanelRouteOptions): OfficePanelHub {
  const { sessions, suggestions, use } = opts;
  const hub = new OfficePanelHub(opts.panelTimes ?? { ask: ASK_TIMEOUT_MS, reconnect: RECONNECT_WAIT_MS });
  const blobs = new OfficeBlobs();

  /** The owner in the browser. A localhost request can come from the companion, so it does not count. */
  const owner = async (req: Request, res: Response): Promise<boolean> => {
    const local = isDirectLocalhostRequest(req);
    if (local ? opts.trustLocalhost === true : await verifyArozosDesktopSession(req)) return true;
    res.status(401).json({ error: "desktop_session_required" });
    return false;
  };

  /** The open file that the request names, or null after a 400 answer. */
  const fileOf = (source: Record<string, unknown>, res: Response): string | null => {
    const target = { root: parseRoot(source.root), path: text(source.path).replace(/^\/+/, "").replace(/\\/g, "/") };
    const abs = opts.resolveTarget(target);
    if (abs && officeFileType(abs)) return abs;
    res.status(400).json({ error: "invalid_path" });
    return null;
  };

  onOfficeChangeMode((changes) => hub.broadcastAll("setting", { changes }));
  const changed = (file: string) => hub.broadcast(file, "suggestions", { suggestions: suggestions.list(file) });

  // ---------- The Office app ----------

  router.get("/api/office/events", async (req, res) => {
    if (!(await owner(req, res))) return;
    const file = fileOf(req.query, res);
    if (!file) return;
    const id = text(req.query.panel);
    const key = text(req.query.key);
    if (!PANEL_ID.test(id)) {
      res.status(400).json({ error: "invalid_panel" });
      return;
    }
    res.set(SSE_HEADERS);
    res.flushHeaders?.();
    const window: OfficeWindow = { id, file, fileType: officeFileType(file)!, res };
    hub.connect(window);
    sseSend(res, "setting", { changes: readOfficeChangeMode(opts.projectRoot) });
    sseSend(res, "suggestions", { suggestions: suggestions.open(file) });

    // Another writer: look at the file only when its size or change time is new.
    let seen = "";
    let told = false;
    const look = () => {
      let now = "gone";
      try {
        const stat = fs.statSync(window.file);
        now = `${stat.size}:${stat.mtimeMs}`;
      } catch {
        /* gone */
      }
      if (told || now === seen) return;
      seen = now;
      const ownerCopy = sessions.conflict(key);
      if (!ownerCopy) return;
      told = true;
      sseSend(res, "changed", { ownerCopy });
    };
    look();
    const watch = setInterval(look, opts.panelTimes?.watch ?? WATCH_MS);
    const stopHeartbeat = startSseHeartbeat(res);
    res.on("close", () => {
      clearInterval(watch);
      stopHeartbeat();
    });
  });

  router.post("/api/office/answer", async (req, res) => {
    if (!(await owner(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const taken = hub.answer(text(body.panel), text(body.n), {
      result: body.result,
      error: text(body.error) || undefined,
    });
    res.status(taken ? 200 : 404).json({ ok: taken });
  });

  // The menus next to Approve and Deny. The Safety app has the same setting.
  router.post("/api/office/setting", async (req, res) => {
    if (!(await owner(req, res))) return;
    const { changes } = (req.body ?? {}) as Record<string, unknown>;
    if (!isOfficeChangeMode(changes)) {
      res.status(400).json({ error: "invalid_setting" });
      return;
    }
    writeOfficeChangeMode(changes, opts.projectRoot);
    res.json({ ok: true });
  });

  router.post("/api/office/suggestions/decide", async (req, res) => {
    if (!(await owner(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const file = fileOf(body, res);
    if (!file) return;
    if (body.decision !== "approved" && body.decision !== "denied") {
      res.status(400).json({ error: "invalid_decision" });
      return;
    }
    const ok = suggestions.decide(file, text(body.id), body.decision);
    res.status(ok ? 200 : 409).json({ ok });
  });

  // The state that the office bridge found in the file after a decision.
  router.post("/api/office/suggestions/finish", async (req, res) => {
    if (!(await owner(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const file = fileOf(body, res);
    if (!file) return;
    const state = body.state;
    if (state !== "approved" && state !== "denied" && state !== "refused" && state !== "withdrawn" && state !== "undone") {
      res.status(400).json({ error: "invalid_state" });
      return;
    }
    const before = suggestions.finish(file, text(body.id), state, {
      note: text(body.note).slice(0, 500) || undefined,
      undo: Array.isArray(body.undo) ? body.undo : undefined,
    });
    if (before) {
      use.add(state === "approved" && before.auto ? "applied" : state, officeFileType(file)!);
      changed(file);
    }
    res.status(before ? 200 : 409).json({ ok: Boolean(before) });
  });

  router.post("/api/office/formula-results", async (req, res) => {
    if (!(await owner(req, res))) return;
    const secret = officeSecret();
    const body = (req.body ?? {}) as { copyUrl?: unknown; changes?: unknown };
    const url = localEditorUrl(text(body.copyUrl));
    const changes = Array.isArray(body.changes) ? (body.changes as FormulaChange[]).slice(0, MAX_CHANGES) : [];
    if (!secret || !url || changes.length === 0) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    try {
      const deps = { fetch, secret, blobs, blobBase: `${opts.localApiBase}/api/office/blob` };
      res.json({ results: await formulaResults(deps, await download(deps, url), changes) });
    } catch (err) {
      // The card then shows the formulas without a result.
      console.warn(`[office] formula results failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(502).json({ error: "no_result" });
    }
  });

  // ---------- The office editor on loopback ----------

  router.get("/api/office/blob/:id", (req, res) => {
    const bytes = isDirectLocalhostRequest(req) ? blobs.get(String(req.params.id)) : undefined;
    if (!bytes) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.set({ "Content-Type": "application/octet-stream", "Cache-Control": "no-store" }).end(bytes);
  });

  // ---------- Plugin joshu-office ----------

  const explain = (answer: PanelAnswer): string =>
    answer.error === "timeout"
      ? "The Office window did not answer in time. Call office_read to see what is in the file now."
      : `The Office window answered with an error: ${answer.error}`;

  async function suggest(window: OfficeWindow, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const asked = Array.isArray(args.changes) ? (args.changes as Array<Record<string, unknown>>) : [];
    if (asked.length === 0) return { ok: false, error: "changes is empty" };
    const setting = readOfficeChangeMode(opts.projectRoot);
    if (setting === "off") {
      return {
        ok: false,
        error: 'The owner does not want you to change files in Office. Answer questions about the file only. Tell the owner that they can change this in the Safety app: "Changes in Office", with the choices "Ask me each time" and "Make changes without asking".',
      };
    }
    if (asked.length > MAX_CHANGES) return { ok: false, error: `at most ${MAX_CHANGES} changes in one call; send the rest in another call` };
    const changes = asked.map((c) => ({ ...c, id: newSuggestionId(), reason: text(c?.reason).slice(0, 300) }));
    const store = (answer: PanelAnswer) => {
      const { results = [], withdrawn = [] } = (answer.result ?? {}) as { results?: MadeResult[]; withdrawn?: string[] };
      const gone = withdrawn.filter((id) => suggestions.finish(window.file, id, "withdrawn"));
      for (const _ of gone) use.add("withdrawn", window.fileType);
      const now = new Date().toISOString();
      const made = results.flatMap((r): OfficeSuggestion[] =>
        r.ok && r.suggestion ? [{ ...r.suggestion, id: r.id, state: "open", createdAt: now, ...(setting === "apply" ? { decision: "approved", decidedAt: now, auto: window.id } : {}) }] : [],
      );
      if (made.length === 0 && gone.length === 0) return;
      suggestions.add(window.file, made);
      for (const _ of made) use.add("made", window.fileType);
      changed(window.file);
    };
    const answer = await hub.ask(window, "suggest", { changes, selectionOnly: args.about_selection === true }, store);
    if (answer.error) return { ok: false, error: explain(answer) };
    const { results = [], withdrawn = [] } = answer.result as { results?: MadeResult[]; withdrawn?: string[] };
    if (setting === "apply") {
      // The panel now makes the changes. The companion must know which ones are in the file.
      const ids = new Set(results.filter((r) => r.ok).map((r) => r.id));
      const now = () => suggestions.list(window.file).filter((s) => ids.has(s.id));
      for (const end = Date.now() + APPLY_WAIT_MS; now().some((s) => s.state === "open") && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
      const states = new Map(now().map((s) => [s.id, s]));
      return {
        ok: results.some((r) => states.get(r.id)?.state === "approved"),
        results: results.map((r, i) => {
          const s = states.get(r.id);
          const made = s?.state === "approved";
          return { change: i + 1, made, place: r.suggestion?.place, error: made ? undefined : (r.error ?? s?.note ?? "this change is not in the file yet; the owner sees it in the Office panel") };
        }),
        note: "The owner chose to get your changes without being asked. Each change that was made is in the file now, and the owner can undo it in the Office panel.",
      };
    }
    return {
      ok: results.some((r) => r.ok),
      results: results.map((r, i) => ({ change: i + 1, made: r.ok, place: r.suggestion?.place, error: r.error })),
      replaced_open_suggestions: withdrawn.length || undefined,
      note: "The owner sees each suggestion that was made in the Office panel and decides on it. The file is not changed yet.",
    };
  }

  async function copyFile(window: OfficeWindow): Promise<Record<string, unknown>> {
    const answer = await hub.ask(window, "copy", {});
    const url = localEditorUrl(text((answer.result as { url?: unknown } | undefined)?.url));
    if (answer.error || !url) return { ok: false, error: explain(answer.error ? answer : { error: "no copy" }) };
    const secret = officeSecret();
    if (!secret) return { ok: false, error: "The office editor is off." };
    const dir = path.join(HERMES_SCRATCH_DIR, `office-${randomBytes(4).toString("hex")}`);
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, path.basename(window.file));
    fs.writeFileSync(copy, await download({ fetch, secret }, url));
    return { ok: true, copy, original: window.file, note: "Change the copy, then save it next to the original under a new name. Do not write to the original." };
  }

  router.post("/api/office/tool", async (req, res) => {
    if (!isDirectLocalhostRequest(req)) {
      res.status(403).json({ ok: false, error: "localhost only" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const args = (body.args && typeof body.args === "object" ? body.args : {}) as Record<string, unknown>;
    const window = await hub.find(text(body.panel));
    if (!window) {
      res.json({ ok: false, error: "The file is not open in Office any more, so you cannot read or change it there." });
      return;
    }
    try {
      if (body.tool === "suggest") res.json(await suggest(window, args));
      else if (body.tool === "read" && args.copy === true) res.json(await copyFile(window));
      else if (body.tool === "read") {
        const answer = await hub.ask(window, "read", args);
        res.json(answer.error ? { ok: false, error: explain(answer) } : { ok: true, file: path.basename(window.file), ...(answer.result as object) });
      } else res.status(400).json({ ok: false, error: "unknown tool" });
    } catch (err) {
      res.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return hub;
}
