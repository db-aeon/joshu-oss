import type { Request, RequestHandler, Response, Router } from "express";
import { boxStateGate } from "../boxStateAccess.js";
import type { HermesApiRunner } from "../hermesApi.js";
import { syncHermesLlmEnv } from "../hermesApi.js";
import {
  BOX_SECRETS_UI_KEYS,
  readBoxSecretsOverrides,
  writeBoxSecretsOverrides,
  type BoxSecretsUiKey,
} from "./localEnv.js";
import { isProvisionLockedSecret, readBoxSecretsStatus } from "./resolve.js";
import { provisionEnvTrim } from "../provisionInstanceEnv.js";

function readUpdateBody(body: unknown): Partial<Record<BoxSecretsUiKey, string>> | null {
  if (!body || typeof body !== "object") return null;
  const o = body as Record<string, unknown>;
  const out: Partial<Record<BoxSecretsUiKey, string>> = {};
  for (const key of BOX_SECRETS_UI_KEYS) {
    const raw = o[key];
    if (typeof raw === "string" && raw.trim()) out[key] = raw.trim();
  }
  if (!out.OPENROUTER_API_KEY && !out.GEMINI_API_KEY && !out.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY) {
    return null;
  }
  if (out.OPENROUTER_API_KEY && !out.HINDSIGHT_API_LLM_API_KEY) {
    out.HINDSIGHT_API_LLM_API_KEY = out.OPENROUTER_API_KEY;
  }
  const embeddingsProvider = provisionEnvTrim("HINDSIGHT_API_EMBEDDINGS_PROVIDER") || "google";
  if (embeddingsProvider === "google") {
    if (out.GEMINI_API_KEY && !out.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY) {
      out.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY = out.GEMINI_API_KEY;
    } else if (out.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY && !out.GEMINI_API_KEY) {
      out.GEMINI_API_KEY = out.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY;
    }
  }
  return out;
}

export function registerBoxSecretsRoutes(
  router: Router,
  opts: { projectRoot: string; runner?: HermesApiRunner; gate?: RequestHandler },
): void {
  const { projectRoot, runner, gate = boxStateGate() } = opts;

  // Only the signed-in owner: a stranger who can save a key sends the chats to their own account.
  router.use("/api/box-secrets", gate);

  router.get("/api/box-secrets/status", (_req: Request, res: Response) => {
    try {
      res.json(readBoxSecretsStatus(projectRoot));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.put("/api/box-secrets", async (req: Request, res: Response) => {
    const updates = readUpdateBody(req.body);
    if (!updates) {
      res.status(400).json({
        error: "OPENROUTER_API_KEY, GEMINI_API_KEY, or HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY required",
      });
      return;
    }
    for (const key of BOX_SECRETS_UI_KEYS) {
      if (updates[key] && isProvisionLockedSecret(key)) {
        res.status(403).json({
          error: `${key} is managed by provisioning and cannot be changed in Welcome`,
        });
        return;
      }
    }
    try {
      writeBoxSecretsOverrides(updates, projectRoot);
      const openRouterChanged = Boolean(updates.OPENROUTER_API_KEY);
      await syncHermesLlmEnv(projectRoot);
      let gateway = runner ? await runner.getGatewayStatus().catch(() => null) : null;
      // Gemini-only saves must not block Welcome on a full gateway boot (~30–90s).
      if (runner && openRouterChanged) {
        gateway = await runner.restartGateway(projectRoot);
      }
      res.json({
        ok: true,
        status: readBoxSecretsStatus(projectRoot),
        gateway,
        restartedGateway: openRouterChanged,
        message: openRouterChanged
          ? "AI keys saved. Hermes gateway restarted."
          : updates.GEMINI_API_KEY || updates.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY
            ? "AI keys saved. Restart the box (or wait for the next boot) for file brain and voice to pick them up."
            : "AI keys saved.",
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/api/box-secrets/local", (_req: Request, res: Response) => {
    try {
      const local = readBoxSecretsOverrides(projectRoot);
      res.json({
        openRouterConfigured: Boolean(local.OPENROUTER_API_KEY),
        geminiConfigured: Boolean(local.GEMINI_API_KEY),
        embeddingsGeminiConfigured: Boolean(local.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY),
        // Never return secret values — UI uses password fields only.
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
