import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Permission } from '@/lib/permissions';
import type { AppEnv } from '@/server/context.types';

import { PERMISSIONS } from '@/lib/permissions';

import { requireProjectUnitAccess } from './ai-suggestions.auth.middleware';
import * as repo from './ai-suggestions.repository';

vi.mock('./ai-suggestions.repository', () => ({
  findProjectUnitAuthContext: vi.fn(),
}));

const ORG = 1;
const OTHER_ORG = 2;
const PROJECT_ID = 7;
const PROJECT_UNIT_ID = 42;

function userWith(orgId: number, projectId: number | null, permissions: Permission[]) {
  return { id: 1, grants: [{ orgId, projectId, permissions: new Set(permissions) }] };
}

function request(user: object) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('user', user as never);
    return next();
  });

  app.get(
    '/ai-suggestions',
    requireProjectUnitAccess((c) => Number(c.req.query('projectUnitId'))),
    (c) => c.json({ reached: true })
  );

  return app.request(`/ai-suggestions?projectUnitId=${PROJECT_UNIT_ID}`);
}

describe('requireProjectUnitAccess (AI suggestions)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(repo.findProjectUnitAuthContext).mockResolvedValue({
      organizationId: ORG,
      projectId: PROJECT_ID,
    });
  });

  it('lets a caller with project:view on the project through', async () => {
    const res = await request(userWith(ORG, PROJECT_ID, [PERMISSIONS.PROJECT_VIEW]));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reached: true });
    expect(repo.findProjectUnitAuthContext).toHaveBeenCalledWith(PROJECT_UNIT_ID);
  });

  it('lets a caller with content:update on the project through', async () => {
    const res = await request(userWith(ORG, PROJECT_ID, [PERMISSIONS.CONTENT_UPDATE]));

    expect(res.status).toBe(200);
  });

  it('returns 404 for a missing project unit', async () => {
    vi.mocked(repo.findProjectUnitAuthContext).mockResolvedValue(null);

    const res = await request(userWith(ORG, PROJECT_ID, [PERMISSIONS.PROJECT_VIEW]));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: 'Project unit not found' });
  });

  it('returns the same 404 when the caller cannot read the project unit', async () => {
    const res = await request(userWith(OTHER_ORG, null, [PERMISSIONS.PROJECT_VIEW]));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: 'Project unit not found' });
  });
});
