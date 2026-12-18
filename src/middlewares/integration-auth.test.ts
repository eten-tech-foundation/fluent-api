import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppEnv } from '@/server/context.types';

import { authenticateKey } from '@/domains/integration-clients/integration-clients.service';
import {
  buildAuthenticatedClient,
  buildRawKey,
} from '@/domains/integration-clients/integration-clients.test-fixtures';
import { INTEGRATION_SCOPES } from '@/domains/integration-clients/integration-clients.types';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import { requireIntegrationClient } from './integration-auth';

vi.mock('@/domains/integration-clients/integration-clients.service', () => ({
  authenticateKey: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// A scoped route, so the 403 path can be exercised (whoami itself takes no scope).
const app = new Hono<AppEnv>().get(
  '/integrations/test/completions',
  requireIntegrationClient(INTEGRATION_SCOPES.COMPLETIONS_READ),
  (c) => c.json(c.get('integrationClient'))
);

function request(authorization?: string) {
  return app.request('/integrations/test/completions', {
    headers: authorization ? { Authorization: authorization } : {},
  });
}

describe('requireIntegrationClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const res = await request();

    expect(res.status).toBe(401);
    expect(authenticateKey).not.toHaveBeenCalled();
  });

  it('returns 401 for a non-Bearer Authorization header', async () => {
    const res = await request(`Basic ${buildRawKey()}`);

    expect(res.status).toBe(401);
    expect(authenticateKey).not.toHaveBeenCalled();
  });

  it('returns 401 for an empty Bearer token', async () => {
    const res = await request('Bearer ');

    expect(res.status).toBe(401);
  });

  it('returns 401 when the service rejects the key', async () => {
    vi.mocked(authenticateKey).mockResolvedValue(err(ErrorCode.UNAUTHORIZED));
    const rawKey = buildRawKey();

    const res = await request(`Bearer ${rawKey}`);

    expect(res.status).toBe(401);
    expect(authenticateKey).toHaveBeenCalledWith(rawKey);
  });

  it('returns 500 when the key lookup fails', async () => {
    vi.mocked(authenticateKey).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const res = await request(`Bearer ${buildRawKey()}`);

    expect(res.status).toBe(500);
  });

  it('returns 403 when a valid key lacks the required scope', async () => {
    vi.mocked(authenticateKey).mockResolvedValue(ok(buildAuthenticatedClient({ scopes: [] })));

    const res = await request(`Bearer ${buildRawKey()}`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'Missing required scope: completions:read' });
  });

  it.each(['bearer', 'BEARER'])('accepts the %s scheme (case-insensitive)', async (scheme) => {
    vi.mocked(authenticateKey).mockResolvedValue(ok(buildAuthenticatedClient()));
    const rawKey = buildRawKey();

    const res = await request(`${scheme} ${rawKey}`);

    expect(res.status).toBe(200);
    expect(authenticateKey).toHaveBeenCalledWith(rawKey);
  });

  it('sets c.var.integrationClient and logs the client, key prefix and route, never the key', async () => {
    const client = buildAuthenticatedClient();
    vi.mocked(authenticateKey).mockResolvedValue(ok(client));
    const rawKey = buildRawKey();

    const res = await request(`Bearer ${rawKey}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(client);
    expect(logger.info).toHaveBeenCalledWith(
      {
        clientSlug: 'progressbible',
        keyPrefix: 'flk_abcdefgh',
        method: 'GET',
        path: '/integrations/test/completions',
      },
      'Integration client request'
    );
    const logged = JSON.stringify(
      Object.values(vi.mocked(logger)).flatMap((fn) => vi.mocked(fn).mock.calls)
    );
    expect(logged).not.toContain(rawKey);
  });
});
