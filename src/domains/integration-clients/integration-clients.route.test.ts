import { beforeEach, describe, expect, it, vi } from 'vitest';

import { auth } from '@/lib/auth';
import { err, ErrorCode, ok } from '@/lib/types';
import { server } from '@/server/server';

import { authenticateKey } from './integration-clients.service';
import { buildAuthenticatedClient, buildRawKey } from './integration-clients.test-fixtures';
import './integration-clients.route';

vi.mock('@/lib/auth', () => ({
  auth: {
    api: { getSession: vi.fn() },
    handler: vi.fn(),
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Only the key check is mocked; the route's response mapping is the real one.
vi.mock('./integration-clients.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./integration-clients.service')>()),
  authenticateKey: vi.fn(),
}));

function whoami(authorization?: string) {
  return server.request('/integrations/v1/whoami', {
    headers: authorization ? { Authorization: authorization } : {},
  });
}

describe('GET /integrations/v1/whoami', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the client slug, scopes and allowed org IDs for a valid key', async () => {
    vi.mocked(authenticateKey).mockResolvedValue(
      ok(buildAuthenticatedClient({ clientId: 2, slug: 'rev79', allowedOrgIds: [5] }))
    );

    const res = await whoami(`Bearer ${buildRawKey()}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      slug: 'rev79',
      scopes: ['completions:read'],
      allowedOrgIds: [5],
    });
  });

  it('is not handled by the session authenticate middleware', async () => {
    vi.mocked(authenticateKey).mockResolvedValue(ok(buildAuthenticatedClient()));

    await whoami(`Bearer ${buildRawKey()}`);

    expect(auth.api.getSession).not.toHaveBeenCalled();
  });

  it('returns 401 without an Authorization header', async () => {
    const res = await whoami();

    expect(res.status).toBe(401);
    expect(auth.api.getSession).not.toHaveBeenCalled();
  });

  it('returns 401 for an invalid key', async () => {
    vi.mocked(authenticateKey).mockResolvedValue(err(ErrorCode.UNAUTHORIZED));

    const res = await whoami('Bearer flk_wrong');

    expect(res.status).toBe(401);
  });

  it('is documented in OpenAPI with the integration key scheme and every middleware status', () => {
    const doc = server.getOpenAPIDocument({
      openapi: '3.0.0',
      info: { title: 'test', version: '0' },
    });
    const operation = doc.paths['/integrations/v1/whoami']?.get;

    expect(operation?.security).toEqual([{ integrationKeyAuth: [] }]);
    expect(Object.keys(operation?.responses ?? {}).sort()).toEqual(['200', '401', '500']);
  });
});
