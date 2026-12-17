import type { Context, Next } from 'hono';

import * as HttpStatusCodes from 'stoker/http-status-codes';

import type { AppBindings } from '@/lib/types';

import env from '@/env';
import { logger } from '@/lib/logger';
import { clientIp } from '@/lib/request-origin';

interface RateLimitOptions {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Max requests allowed per client within one window. */
  max: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Minimal fixed-window, per-client-IP rate limiter for anonymous endpoints.
 * State is in-memory (per process), so limits apply per instance — sufficient
 * as a scraping/abuse guard for intentionally unauthenticated routes. better-auth
 * rate-limits /api/auth/* separately; this covers everything else.
 */
export function rateLimit(options: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();

  return async (c: Context<AppBindings>, next: Next) => {
    const now = Date.now();
    // Requests with no address we can trust share one bucket.
    const key = clientIp(c) ?? 'unknown';
    const bucket = buckets.get(key);

    // Hard cap on tracked buckets; when full, expired entries are swept and,
    // if necessary, oldest-inserted entries are evicted so memory stays bounded.
    const maxBuckets = env.RATE_LIMIT_MAX_BUCKETS;

    if (!bucket || bucket.resetAt <= now) {
      if (buckets.size >= maxBuckets) {
        for (const [k, b] of buckets) {
          if (b.resetAt <= now) buckets.delete(k);
        }
        // Map iteration order is insertion order, so this evicts oldest first.
        if (buckets.size >= maxBuckets) {
          for (const k of buckets.keys()) {
            buckets.delete(k);
            if (buckets.size < maxBuckets) break;
          }
        }
      }
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
    } else if (bucket.count >= options.max) {
      logger.warn('Rate limit exceeded', {
        client: key,
        path: c.req.path,
        limit: options.max,
        windowMs: options.windowMs,
      });
      c.header('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return c.json({ message: 'Too many requests' }, HttpStatusCodes.TOO_MANY_REQUESTS);
    } else {
      bucket.count += 1;
    }

    await next();
  };
}
