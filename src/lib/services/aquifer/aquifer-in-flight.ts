import type { Result } from '@/lib/types';

interface InFlightResourceCoalescer<T> {
  getOrFetch: (key: string, fetcher: () => Promise<Result<T>>) => Promise<Result<T>>;
  clear: () => void;
}

/**
 * In-flight single-flight coalescer for Aquifer resource detail fetches.
 * Deduplicates concurrent overlapping requests for the same scoped key without
 * caching settled results across later requests, so a prior success cannot mask
 * a later upstream refusal or error.
 */
export function createInFlightResourceCoalescer<T>(): InFlightResourceCoalescer<T> {
  const inFlight = new Map<string, Promise<Result<T>>>();

  function getOrFetch(key: string, fetcher: () => Promise<Result<T>>): Promise<Result<T>> {
    const existing = inFlight.get(key);
    if (existing) {
      return existing;
    }

    const pending = fetcher().finally(() => {
      if (inFlight.get(key) === pending) {
        inFlight.delete(key);
      }
    });

    inFlight.set(key, pending);
    return pending;
  }

  function clear(): void {
    inFlight.clear();
  }

  return { getOrFetch, clear };
}
