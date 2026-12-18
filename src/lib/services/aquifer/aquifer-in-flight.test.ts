import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import env from '@/env';
import { err, ErrorCode, ok } from '@/lib/types';

import { createInFlightResourceCoalescer } from './aquifer-in-flight';
import { clearAquiferResourceInFlight, getResource } from './aquifer.client';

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

describe('createInFlightResourceCoalescer', () => {
  it('coalesces concurrent in-flight requests for the same key and isolates unrelated keys', async () => {
    const coalescer = createInFlightResourceCoalescer<string>();
    const resolvers = new Map<string, (value: ReturnType<typeof ok<string>>) => void>();

    const fetcher = vi.fn(
      (key: string) =>
        new Promise<ReturnType<typeof ok<string>>>((resolve) => {
          resolvers.set(key, resolve);
        })
    );

    const sharedFirst = coalescer.getOrFetch('k1', () => fetcher('k1'));
    const sharedSecond = coalescer.getOrFetch('k1', () => fetcher('k1'));
    const unrelated = coalescer.getOrFetch('k2', () => fetcher('k2'));

    expect(fetcher).toHaveBeenCalledTimes(2);

    resolvers.get('k1')?.(ok('v1'));
    resolvers.get('k2')?.(ok('v2'));

    const [first, second, distinct] = await Promise.all([sharedFirst, sharedSecond, unrelated]);
    expect(first).toEqual(ok('v1'));
    expect(second).toEqual(ok('v1'));
    expect(distinct).toEqual(ok('v2'));
  });

  it('does not cache settled results so a subsequent denial and later recovery hit upstream', async () => {
    const coalescer = createInFlightResourceCoalescer<string>();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(ok('initial'))
      .mockResolvedValueOnce(err(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE))
      .mockResolvedValueOnce(ok('recovered'));

    const first = await coalescer.getOrFetch('k1', fetcher);
    const denied = await coalescer.getOrFetch('k1', fetcher);
    const recovered = await coalescer.getOrFetch('k1', fetcher);

    expect(first).toEqual(ok('initial'));
    expect(denied.ok).toBe(false);
    expect(recovered).toEqual(ok('recovered'));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('detaches pending requests on clear without disrupting a newer in-flight request', async () => {
    const coalescer = createInFlightResourceCoalescer<string>();

    let resolveFirst!: (value: ReturnType<typeof ok<string>>) => void;
    let resolveSecond!: (value: ReturnType<typeof ok<string>>) => void;
    const firstFetcher = vi.fn(
      () =>
        new Promise<ReturnType<typeof ok<string>>>((resolve) => {
          resolveFirst = resolve;
        })
    );
    const secondFetcher = vi.fn(
      () =>
        new Promise<ReturnType<typeof ok<string>>>((resolve) => {
          resolveSecond = resolve;
        })
    );

    const firstPending = coalescer.getOrFetch('k1', firstFetcher);
    coalescer.clear();

    const secondPending = coalescer.getOrFetch('k1', secondFetcher);
    const joinedSecond = coalescer.getOrFetch('k1', secondFetcher);
    expect(secondFetcher).toHaveBeenCalledTimes(1);

    resolveFirst(ok('stale'));
    await firstPending;

    // Resolving the cleared first request must not evict the active second request.
    const joinedAfterFirstSettled = coalescer.getOrFetch('k1', secondFetcher);
    expect(secondFetcher).toHaveBeenCalledTimes(1);

    resolveSecond(ok('fresh'));
    const [second, joined, afterFirst] = await Promise.all([
      secondPending,
      joinedSecond,
      joinedAfterFirstSettled,
    ]);
    expect(second).toEqual(ok('fresh'));
    expect(joined).toEqual(ok('fresh'));
    expect(afterFirst).toEqual(ok('fresh'));
  });
});

describe('aquifer.client getResource in-flight coalescing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAquiferResourceInFlight();
  });

  afterEach(() => {
    clearAquiferResourceInFlight();
  });

  it('coalesces concurrent overlapping calls for the same id while keeping unrelated ids independent', async () => {
    const resolvers = new Map<number, (response: Response) => void>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const id = Number(String(input).split('/').pop());
      return new Promise<Response>((resolve) => {
        resolvers.set(id, resolve);
      });
    });

    const first101 = getResource(101);
    const second101 = getResource(101);
    const unrelated102 = getResource(102);

    expect(fetchSpy).toHaveBeenCalledTimes(2);

    resolvers.get(101)?.(jsonResponse({ ...detailsBody, id: 101, name: 'item-101' }));
    resolvers.get(102)?.(jsonResponse({ ...detailsBody, id: 102, name: 'item-102' }));

    const [r1, r2, r3] = await Promise.all([first101, second101, unrelated102]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    if (r1.ok && r2.ok && r3.ok) {
      expect(r1.data.name).toBe('item-101');
      expect(r2.data.name).toBe('item-101');
      expect(r3.data.name).toBe('item-102');
    }
  });

  it('surfaces a fresh upstream denial after a prior success and recovers on a later success', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ ...detailsBody, name: 'initial-ok' }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Forbidden' }, 403))
      .mockResolvedValueOnce(jsonResponse({ ...detailsBody, name: 'recovered-ok' }));

    const initial = await getResource(101);
    expect(initial.ok).toBe(true);
    if (initial.ok) {
      expect(initial.data.name).toBe('initial-ok');
    }

    const denied = await getResource(101);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(denied.error.message).toContain('HTTP 403');
    }

    const recovered = await getResource(101);
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.data.name).toBe('recovered-ok');
    }

    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('scopes in-flight coalescing by normalized upstream base URL', async () => {
    const originalUrl = env.AQUIFER_API_URL;
    const resolvers = new Map<string, (response: Response) => void>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const href = new URL(String(input)).href;
      return new Promise<Response>((resolve) => {
        resolvers.set(href, resolve);
      });
    });

    try {
      env.AQUIFER_API_URL = 'https://aquifer.example.test';
      const first = getResource(101);

      // Equivalent URL with uppercase host, default HTTPS port, and trailing slash coalesces.
      env.AQUIFER_API_URL = 'https://AQUIFER.EXAMPLE.TEST:443/';
      const coalesced = getResource(101);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      env.AQUIFER_API_URL = 'https://other-aquifer.example.test';
      const distinctHost = getResource(101);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      resolvers.get('https://aquifer.example.test/resources/101')?.(
        jsonResponse({ ...detailsBody, name: 'primary-host' })
      );
      resolvers.get('https://other-aquifer.example.test/resources/101')?.(
        jsonResponse({ ...detailsBody, name: 'other-host' })
      );

      const [r1, r2, r3] = await Promise.all([first, coalesced, distinctHost]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r3.ok).toBe(true);
      if (r1.ok && r2.ok && r3.ok) {
        expect(r1.data.name).toBe('primary-host');
        expect(r2.data.name).toBe('primary-host');
        expect(r3.data.name).toBe('other-host');
      }
    } finally {
      env.AQUIFER_API_URL = originalUrl;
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

  it('fails closed when AQUIFER_API_KEY is missing even after a prior success', async () => {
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
        expect(second.error.message).toContain(
          'GET /resources/101 — AQUIFER_API_KEY is not configured'
        );
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      env.AQUIFER_API_KEY = originalKey;
    }
  });

  it('fails closed on invalid config even after a prior success', async () => {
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
        expect(second.error.message).toContain(
          'GET /resources/101 — AQUIFER_API_URL must use HTTPS'
        );
      }
    } finally {
      env.AQUIFER_API_URL = originalUrl;
    }
  });
});
