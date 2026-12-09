/**
 * Hindsight recall for apps — semantic search over conversation memory bank.
 */

import type { Request, Response, Router } from "express";

export function registerHindsightRecallRoute(
  router: Router,
  deps: {
    hindsightApiUrl: string;
    hindsightApiKey: string;
    bankId: string;
    proxyHindsightJson: (
      pathname: string,
      query?: URLSearchParams,
      jsonBody?: unknown,
    ) => Promise<{ status: number; body: unknown }>;
  },
): void {
  router.get("/api/hindsight/recall", async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!q) return res.status(400).json({ error: "q is required" });

    const limit = Math.max(1, Math.min(50, Number.parseInt(String(req.query.limit ?? "10"), 10) || 10));
    const bankId = deps.bankId || "joshu";

    // Hindsight recall: POST /v1/default/banks/{bank}/memories/recall with the query. The route
    // /memories/search does not exist in Hindsight (0.7.2 or 1.3.1), so the earlier GET failed.
    const pathname = `v1/default/banks/${encodeURIComponent(bankId)}/memories/recall`;
    const body = { query: q, budget: "mid", max_tokens: 2048 };

    try {
      const upstream = await deps.proxyHindsightJson(pathname, undefined, body);
      const result = upstream.body as { results?: unknown[] } | null;
      if (upstream.status === 200 && result && Array.isArray(result.results)) {
        return res.status(200).json({ ...result, results: result.results.slice(0, limit) });
      }
      return res.status(upstream.status).json(upstream.body);
    } catch (error) {
      return res.status(503).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
