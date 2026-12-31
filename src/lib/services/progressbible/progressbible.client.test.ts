import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import env from '@/env';
import { logger } from '@/lib/logger';
import { ErrorCode } from '@/lib/types';

import {
  getProgressBibleOrganizations,
  isProgressBibleConfigured,
  PROGRESSBIBLE_ORGANIZATIONS_PATH,
} from './progressbible.client';

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_KEY = 'test-progressbible-key-0123456789abcdef';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const original = {
  url: env.PROGRESSBIBLE_API_URL,
  key: env.PROGRESSBIBLE_API_KEY,
  header: env.PROGRESSBIBLE_API_KEY_HEADER,
};

describe('progressbible.client', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    env.PROGRESSBIBLE_API_URL = 'https://api.progress.example';
    env.PROGRESSBIBLE_API_KEY = TEST_KEY;
    env.PROGRESSBIBLE_API_KEY_HEADER = 'X-DreamFactory-API-Key';
  });

  afterEach(() => {
    env.PROGRESSBIBLE_API_URL = original.url;
    env.PROGRESSBIBLE_API_KEY = original.key;
    env.PROGRESSBIBLE_API_KEY_HEADER = original.header;
  });

  it('is configured only when a key is set', () => {
    expect(isProgressBibleConfigured()).toBe(true);
    env.PROGRESSBIBLE_API_KEY = undefined;
    expect(isProgressBibleConfigured()).toBe(false);
  });

  it('fetches the organization view with the key in the configured header and maps the rows', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        resource: [
          { OrganizationId: 1, OrganizationName: 'Alpha Translators' },
          { OrganizationId: 42, OrganizationName: '  Beta Bible Society  ' },
        ],
      })
    );

    const result = await getProgressBibleOrganizations();

    expect(result).toEqual({
      ok: true,
      data: {
        organizations: [
          { id: 1, name: 'Alpha Translators' },
          { id: 42, name: 'Beta Bible Society' },
        ],
        skippedInvalid: 0,
      },
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe(`https://api.progress.example${PROGRESSBIBLE_ORGANIZATIONS_PATH}`);
    expect(init?.method).toBe('GET');
    expect(init?.headers).toEqual(expect.objectContaining({ 'X-DreamFactory-API-Key': TEST_KEY }));
  });

  it('skips invalid rows, logs each at warn, and keeps the valid ones', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        resource: [
          { OrganizationId: 1, OrganizationName: 'Alpha' },
          { OrganizationId: 'two', OrganizationName: 'Bad ID' },
          { OrganizationId: 3, OrganizationName: '   ' },
          null,
        ],
      })
    );

    const result = await getProgressBibleOrganizations();

    expect(result).toEqual({
      ok: true,
      data: { organizations: [{ id: 1, name: 'Alpha' }], skippedInvalid: 3 },
    });
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ index: 1, organizationId: 'two', field: 'OrganizationId' }),
      'Skipping invalid ProgressBible organization row'
    );
  });

  it('returns PROGRESSBIBLE_SERVICE_UNAVAILABLE without calling out when no key is set', async () => {
    env.PROGRESSBIBLE_API_KEY = undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await getProgressBibleOrganizations();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE);
      expect(result.error.message).toContain('PROGRESSBIBLE_API_KEY is not configured');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a non-HTTPS base URL, so the key is never sent in clear text', async () => {
    env.PROGRESSBIBLE_API_URL = 'http://api.progress.example';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await getProgressBibleOrganizations();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('must use HTTPS');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports an HTTP error with the upstream body, with the key redacted', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ error: { code: 401, message: `Invalid API key ${TEST_KEY}` } }, 401)
    );

    const result = await getProgressBibleOrganizations();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE);
      expect(result.error.message).toContain('HTTP 401');
      expect(result.error.message).toContain('Invalid API key [redacted]');
      expect(result.error.message).not.toContain(TEST_KEY);
    }
  });

  it.each([
    ['a body that is not JSON', '<html>maintenance</html>'],
    ['JSON without a resource array', { rows: [] }],
  ])('rejects %s', async (_label, body) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(body));

    const result = await getProgressBibleOrganizations();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('without a "resource" array');
  });

  it('reports a timeout', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      })
    );

    const result = await getProgressBibleOrganizations(5);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('timed out after 5ms');
  });

  it('reports a network failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));

    const result = await getProgressBibleOrganizations();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('unreachable');
  });
});
