import type { Result } from '@/lib/types';

import { ok } from '@/lib/types';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface BoundedResourceCacheOptions {
  ttlMs: number;
  maxEntries: number;
  now?: () => number;
}

interface BoundedResourceCache<T> {
  getOrFetch: (key: string, fetcher: () => Promise<Result<T>>) => Promise<Result<T>>;
  clear: () => void;
}

/**
 * Short-lived, bounded LRU cache with in-flight single-flight deduplication.
 * Caches successful Result.ok values only; errors are never cached and in-flight
 * entries are always removed on settlement so retries hit upstream again.
 */
export function createBoundedResourceCache<T>(
  options: BoundedResourceCacheOptions
): BoundedResourceCache<T> {
  const { ttlMs, maxEntries, now = () => Date.now() } = options;
  const entries = new Map<string, CacheEntry<T>>();
  const inFlight = new Map<string, Promise<Result<T>>>();
  let generation = 0;

  function pruneExpired(currentTime: number): void {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= currentTime) {
        entries.delete(key);
      }
    }
  }

  function set(key: string, value: T, currentTime: number): void {
    if (maxEntries <= 0 || ttlMs <= 0) return;

    entries.delete(key);

    if (entries.size >= maxEntries) {
      pruneExpired(currentTime);
    }

    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }

    entries.set(key, {
      value,
      expiresAt: currentTime + ttlMs,
    });
  }

  async function getOrFetch(key: string, fetcher: () => Promise<Result<T>>): Promise<Result<T>> {
    const currentTime = now();
    const cached = entries.get(key);
    if (cached) {
      if (cached.expiresAt > currentTime) {
        entries.delete(key);
        entries.set(key, cached);
        return ok(cached.value);
      }
      entries.delete(key);
    }

    const existing = inFlight.get(key);
    if (existing) {
      return existing;
    }

    const startGeneration = generation;
    const pending = fetcher()
      .then((result) => {
        if (result.ok && generation === startGeneration) {
          set(key, result.data, now());
        }
        return result;
      })
      .finally(() => {
        if (inFlight.get(key) === pending) {
          inFlight.delete(key);
        }
      });

    inFlight.set(key, pending);
    return pending;
  }

  function clear(): void {
    generation += 1;
    entries.clear();
    inFlight.clear();
  }

  return { getOrFetch, clear };
}
