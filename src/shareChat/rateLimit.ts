/**
 * The request limiter of the shared chat routes. The limiter itself is the shared module of package
 * `@joshu/public-app-service`, which the public app gate uses too (change public-apps, design.md, D5).
 * The limits of the shared chat routes are as before: 30 requests in 60 seconds for each key.
 */
import { RateLimiter, type RateLimitResult } from "@joshu/public-app-service";

export type { RateLimitResult };

const limiter = new RateLimiter();

/**
 * Fixed-window limiter keyed by share UUID (+ optional client id).
 * Default: 30 requests / 60s per key.
 */
export function checkShareChatRateLimit(key: string, opts?: { limit?: number; windowMs?: number }): RateLimitResult {
  return limiter.check(key, { limit: opts?.limit ?? 30, windowMs: opts?.windowMs ?? 60_000 });
}

/** Test helper */
export function resetShareChatRateLimits(): void {
  limiter.reset();
}
