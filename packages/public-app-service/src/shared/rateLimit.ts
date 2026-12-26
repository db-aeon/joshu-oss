/**
 * A fixed-window request limiter, kept in memory. The shared chat routes of the Joshu API and the
 * public app gate both use it (change public-apps, design.md, D5).
 */

type Bucket = { count: number; resetAt: number };

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export type RateLimitOptions = { limit: number; windowMs: number };

/** Above this number of keys, a check first removes the windows that have ended. */
const PRUNE_ABOVE = 20_000;

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Count one request of `key`. The first request of a key starts its window. */
  check(key: string, opts: RateLimitOptions): RateLimitResult {
    const now = this.now();
    if (this.buckets.size > PRUNE_ABOVE) this.prune(now);
    let bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + opts.windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= opts.limit) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)), remaining: 0 };
    }
    bucket.count += 1;
    return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, opts.limit - bucket.count) };
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) if (now >= bucket.resetAt) this.buckets.delete(key);
  }

  reset(): void {
    this.buckets.clear();
  }
}
