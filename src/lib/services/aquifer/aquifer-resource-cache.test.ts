import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import env from '@/env';
import { err, ErrorCode, ok } from '@/lib/types';

import { createBoundedResourceCache } from './aquifer-resource-cache';
import {
  AQUIFER_RESOURCE_CACHE_TTL_MS,
  clearAquiferResourceCache,
  getResource,
} from './aquifer.client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const detailsBody = {
  id: 101,
  referenceId: 101,
  name: 'faith',
  localizedName: 'Faith',
  content: [{ tiptap: { type: 'doc', content: [] } }],
  grouping: { type: 'Guide', name: 'Guide', mediaType: 'Text' },
  language: { id: 1, code: 'eng', displayName: 'English', scriptDirection: 'LTR' },
};

describe('createBoundedResourceCache', () => {
  it('reuses cached ok values within TTL and isolates distinct keys', async () => {
    let now = 1_000;
    const cache = createBoundedResourceCache<string>({
      ttlMs: 5_000,
      maxEntries: 10,
      now: () => now,
    });
    const fetcher = vi.fn(async (label: string) => ok(label));

    const first = await cache.getOrFetch('k1', () => fetcher('v1'));
    const second = await cache.getOrFetch('k1', () => fetcher('v1-again'));
    const distinct = await cache.getOrFetch('k2', () => fetcher('v2'));

    expect(first).toEqual(ok('v1'));
    expect(second).toEqual(ok('v1'));
    expect(distinct).toEqual(ok('v2'));
    expect(fetcher).toHaveBeenCalledTimes(2);

    now += 5_000;
    const refreshed = await cache.getOrFetch('k1', () => fetcher('v1-refreshed'));
    expect(refreshed).toEqual(ok('v1-refreshed'));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('deduplicates concurrent in-flight requests for the same key', async () => {
    const cache = createBoundedResourceCache<string>({
      ttlMs: 5_000,
      maxEntries: 10,
    });

    let resolveFetch!: (value: ReturnType<typeof ok<string>>) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<ReturnType<typeof ok<string>>>((resolve) => {
          resolveFetch = resolve;
        })
    );

    const firstPromise = cache.getOrFetch('shared', fetcher);
    const secondPromise = cache.getOrFetch('shared', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);

    resolveFetch(ok('payload'));
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).toEqual(ok('payload'));
    expect(second).toEqual(ok('payload'));
  });

  it('never caches error results and lets subsequent retries recover', async () => {
    const cache = createBoundedResourceCache<string>({
      ttlMs: 5_000,
      maxEntries: 10,
    });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(err(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE))
      .mockResolvedValueOnce(ok('recovered'));

    const failed = await cache.getOrFetch('k1', fetcher);
    expect(failed.ok).toBe(false);

    const recovered = await cache.getOrFetch('k1', fetcher);
    expect(recovered).toEqual(ok('recovered'));

    const reused = await cache.getOrFetch('k1', fetcher);
    expect(reused).toEqual(ok('recovered'));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('evicts the least-recently-used entry when maxEntries is reached', async () => {
    const cache = createBoundedResourceCache<string>({
      ttlMs: 5_000,
      maxEntries: 2,
    });
    const fetcher = vi.fn(async (value: string) => ok(value));

    await cache.getOrFetch('k1', () => fetcher('v1'));
    await cache.getOrFetch('k2', () => fetcher('v2'));
    // Touch k1 so k2 becomes least-recently-used.
    await cache.getOrFetch('k1', () => fetcher('v1-unused'));
    await cache.getOrFetch('k3', () => fetcher('v3'));

    expect(fetcher).toHaveBeenCalledTimes(3);

    // k1 should still be cached; k2 was evicted and must re-fetch.
    await cache.getOrFetch('k1', () => fetcher('v1-unused'));
    expect(fetcher).toHaveBeenCalledTimes(3);

    await cache.getOrFetch('k2', () => fetcher('v2-refetched'));
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('prevents an in-flight fetch started before clear from populating the cache', async () => {
    const cache = createBoundedResourceCache<string>({
      ttlMs: 5_000,
      maxEntries: 10,
    });

    let resolveFetch!: (value: ReturnType<typeof ok<string>>) => void;
    const firstFetcher = vi.fn(
      () =>
        new Promise<ReturnType<typeof ok<string>>>((resolve) => {
          resolveFetch = resolve;
        })
    );

    const pending = cache.getOrFetch('k1', firstFetcher);
    cache.clear();
    resolveFetch(ok('stale'));
    await pending;

    const secondFetcher = vi.fn(async () => ok('fresh'));
    const result = await cache.getOrFetch('k1', secondFetcher);
    expect(result).toEqual(ok('fresh'));
    expect(secondFetcher).toHaveBeenCalledTimes(1);
  });
});

describe('aquifer.client getResource detail reuse', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAquiferResourceCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAquiferResourceCache();
  });

  it('reuses successful detail fetches across concurrent and repeated calls until TTL expires', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => jsonResponse(detailsBody));

    const [first, second] = await Promise.all([getResource(101), getResource(101)]);
    const third = await getResource(101);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(AQUIFER_RESOURCE_CACHE_TTL_MS);
    const refreshed = await getResource(101);
    expect(refreshed.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('scopes cached detail fetches by content id and normalized upstream base URL', async () => {
    const originalUrl = env.AQUIFER_API_URL;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const id = Number(String(input).split('/').pop());
      return jsonResponse({ ...detailsBody, id, name: `item-${id}` });
    });

    try {
      env.AQUIFER_API_URL = 'https://aquifer.example.test';
      await getResource(101);
      await getResource(102);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // Equivalent URL with uppercase host, default HTTPS port, and trailing slash hits cache.
      env.AQUIFER_API_URL = 'https://AQUIFER.EXAMPLE.TEST:443/';
      await getResource(101);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      env.AQUIFER_API_URL = 'https://other-aquifer.example.test';
      await getResource(101);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      env.AQUIFER_API_URL = originalUrl;
    }
  });

  it('does not reuse warm cached details after upstream API key changes', async () => {
    const originalKey = env.AQUIFER_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const apiKey = headers?.['api-key'] ?? 'unknown';
      return jsonResponse({ ...detailsBody, name: `payload-for-${apiKey}` });
    });

    try {
      env.AQUIFER_API_KEY = 'synthetic-aquifer-key-alpha';
      const first = await getResource(101);
      const warmHit = await getResource(101);
      expect(first.ok).toBe(true);
      expect(warmHit.ok).toBe(true);
      if (first.ok && warmHit.ok) {
        expect(first.data.name).toBe('payload-for-synthetic-aquifer-key-alpha');
        expect(warmHit.data.name).toBe('payload-for-synthetic-aquifer-key-alpha');
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      env.AQUIFER_API_KEY = 'synthetic-aquifer-key-beta';
      const rotated = await getResource(101);
      expect(rotated.ok).toBe(true);
      if (rotated.ok) {
        expect(rotated.data.name).toBe('payload-for-synthetic-aquifer-key-beta');
      }
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      env.AQUIFER_API_KEY = originalKey;
    }
  });

  it('does not join an in-flight request started under a previous upstream API key', async () => {
    const originalKey = env.AQUIFER_API_KEY;
    const resolvers = new Map<string, (response: Response) => void>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const apiKey = headers?.['api-key'] ?? 'unknown';
      return new Promise<Response>((resolve) => {
        resolvers.set(apiKey, resolve);
      });
    });

    try {
      env.AQUIFER_API_KEY = 'synthetic-aquifer-key-alpha';
      const alphaPromise = getResource(101);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      env.AQUIFER_API_KEY = 'synthetic-aquifer-key-beta';
      const betaPromise = getResource(101);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      resolvers.get('synthetic-aquifer-key-alpha')?.(
        jsonResponse({ ...detailsBody, name: 'in-flight-alpha' })
      );
      resolvers.get('synthetic-aquifer-key-beta')?.(
        jsonResponse({ ...detailsBody, name: 'in-flight-beta' })
      );

      const [alphaResult, betaResult] = await Promise.all([alphaPromise, betaPromise]);
      expect(alphaResult.ok).toBe(true);
      expect(betaResult.ok).toBe(true);
      if (alphaResult.ok && betaResult.ok) {
        expect(alphaResult.data.name).toBe('in-flight-alpha');
        expect(betaResult.data.name).toBe('in-flight-beta');
      }
    } finally {
      env.AQUIFER_API_KEY = originalKey;
    }
  });

  it('does not cache HTTP 429 responses and recovers on the next call', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ message: 'rate limited' }, 429))
      .mockResolvedValueOnce(jsonResponse(detailsBody));

    const failed = await getResource(101);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(failed.error.message).toContain('HTTP 429');
    }

    const recovered = await getResource(101);
    expect(recovered.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('fails closed when AQUIFER_API_KEY is missing even after a resource was cached', async () => {
    const originalKey = env.AQUIFER_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(detailsBody));

    try {
      env.AQUIFER_API_KEY = 'synthetic-aquifer-key-alpha';
      const first = await getResource(101);
      expect(first.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      env.AQUIFER_API_KEY = '';
      const second = await getResource(101);
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
        expect(second.error.message).toContain('AQUIFER_API_KEY is not configured');
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      env.AQUIFER_API_KEY = originalKey;
    }
  });

  it('fails closed on invalid config even after a resource was cached', async () => {
    const originalUrl = env.AQUIFER_API_URL;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(detailsBody));

    const first = await getResource(101);
    expect(first.ok).toBe(true);

    try {
      env.AQUIFER_API_URL = 'http://aquifer.example.test';
      const second = await getResource(101);
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
        expect(second.error.message).toContain('must use HTTPS');
      }
    } finally {
      env.AQUIFER_API_URL = originalUrl;
    }
  });
});
