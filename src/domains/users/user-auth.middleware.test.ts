import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Grant } from '@/lib/types';
import type { AppEnv } from '@/server/context.types';

import { getProjectById } from '@/domains/projects/projects.service';
import { getOrgIdsForUser } from '@/domains/user-roles/user-roles.service';
import { PERMISSIONS } from '@/lib/permissions';
import { ROLES } from '@/lib/roles';
import { err, ErrorCode, ErrorMessages, ok } from '@/lib/types';

import type { UserAction, UserResponse } from './users.types';

import { requireUserAccess } from './user-auth.middleware';
import * as userService from './users.service';
import { USER_ACTIONS } from './users.types';

// The CREATE branch reads the JSON body, looks up a given project through the
// projects service and calls canAssignRole. Every service and repository the
// middleware calls is mocked, so no test here reaches the database.
vi.mock('@/domains/projects/projects.service', () => ({
  getProjectById: vi.fn(),
}));

vi.mock('@/domains/user-roles/user-roles.service', () => ({
  getOrgIdsForUser: vi.fn().mockResolvedValue([]),
}));

vi.mock('./users.service', () => ({
  getUserById: vi.fn(),
}));

const ORG = 1;
const OTHER_ORG = 2;
const PROJ = 10;
const TARGET_USER_ID = 50;

const grant = (orgId: number | null, projectId: number | null, perms: string[]): Grant => ({
  orgId,
  projectId,
  permissions: new Set(perms) as ReadonlySet<any>,
});

// Global grant (orgId + projectId both null) holding every SuperAdmin permission.
const SUPER_ADMIN = {
  id: 1,
  status: 'verified',
  grants: [grant(null, null, Object.values(PERMISSIONS))],
};

// A Project Manager grant pinned to a single project.
const PROJECT_PINNED_PM = {
  id: 2,
  status: 'verified',
  grants: [
    grant(ORG, PROJ, [
      PERMISSIONS.USER_CREATE,
      PERMISSIONS.USER_VIEW,
      PERMISSIONS.ROLE_ASSIGN_PROJECT,
    ]),
  ],
};

// An org-wide Org Manager grant.
const ORG_MANAGER = {
  id: 3,
  status: 'verified',
  grants: [
    grant(ORG, null, [
      PERMISSIONS.USER_CREATE,
      PERMISSIONS.USER_VIEW,
      PERMISSIONS.ROLE_ASSIGN_PROJECT,
      PERMISSIONS.ROLE_ASSIGN_ORG_MANAGER,
    ]),
  ],
};

// Org Manager of another organization: can't see users who belong only to ORG.
const OTHER_ORG_MANAGER = {
  id: 4,
  status: 'verified',
  grants: [grant(OTHER_ORG, null, [PERMISSIONS.USER_VIEW, PERMISSIONS.USER_UPDATE])],
};

function buildTargetUser(): UserResponse {
  return {
    id: TARGET_USER_ID,
    email: 'target@example.com',
    username: 'target',
    firstName: null,
    lastName: null,
    createdBy: null,
    status: 'verified',
    kind: 'standard',
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
  };
}

function requestTargetUser(user: object, action: UserAction) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('user', user as never);
    return next();
  });

  app.all('/users/:id', requireUserAccess(action), (c) =>
    c.json({ reached: true, targetUserId: c.get('targetUser')?.id ?? null })
  );

  return app.request(`/users/${TARGET_USER_ID}`);
}

function appFor(user: object) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('user', user as never);
    return next();
  });

  app.post('/users/invite', requireUserAccess(USER_ACTIONS.CREATE), (c) =>
    c.json({ reached: true })
  );

  return app;
}

function postInvite(user: object, body: object) {
  return appFor(user).request('/users/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('requireUserAccess(USER_ACTIONS.CREATE)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lets a global SuperAdmin invite an Org Manager into an org', async () => {
    const res = await postInvite(SUPER_ADMIN, {
      orgId: ORG,
      projectId: null,
      roleName: ROLES.ORG_MANAGER,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reached: true });
  });

  it('forbids a project-pinned Project Manager from inviting an Org Manager', async () => {
    const res = await postInvite(PROJECT_PINNED_PM, {
      orgId: ORG,
      projectId: null,
      roleName: ROLES.ORG_MANAGER,
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      message: 'Forbidden: Insufficient privileges to assign this role.',
    });
  });

  it('answers 400 for a projectId that is not a positive whole number', async () => {
    const res = await postInvite(ORG_MANAGER, {
      orgId: ORG,
      projectId: 1.5,
      roleName: ROLES.PROJECT_TRANSLATOR,
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: 'Invalid project ID' });
  });

  it('passes a failed project lookup through with its own status', async () => {
    vi.mocked(getProjectById).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const res = await postInvite(ORG_MANAGER, {
      orgId: ORG,
      projectId: PROJ,
      roleName: ROLES.PROJECT_TRANSLATOR,
    });

    expect(res.status).toBe(500);
  });
});

describe('requireUserAccess on an existing user', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(userService.getUserById).mockResolvedValue(ok(buildTargetUser()));
    vi.mocked(getOrgIdsForUser).mockResolvedValue([ORG]);
  });

  describe.each([USER_ACTIONS.UPDATE, USER_ACTIONS.DELETE])('action: %s', (action) => {
    it('lets a global SuperAdmin through', async () => {
      const res = await requestTargetUser(SUPER_ADMIN, action);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true, targetUserId: TARGET_USER_ID });
    });

    it('returns 404 for a missing user', async () => {
      vi.mocked(userService.getUserById).mockResolvedValue(err(ErrorCode.USER_NOT_FOUND));

      const res = await requestTargetUser(SUPER_ADMIN, action);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'User not found' });
    });

    it('returns the same 404 when the caller cannot view the user', async () => {
      const res = await requestTargetUser(OTHER_ORG_MANAGER, action);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'User not found' });
    });

    it('returns 403 when the caller can view the user but the action is denied', async () => {
      // user:view in the target's org, without user:update or user:delete.
      const res = await requestTargetUser(ORG_MANAGER, action);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Forbidden' });
    });
  });

  it('keeps 404 when viewing the user is denied', async () => {
    const res = await requestTargetUser(OTHER_ORG_MANAGER, USER_ACTIONS.VIEW);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: 'User not found' });
  });

  it('keeps the status of a user lookup that fails with a database error (500)', async () => {
    vi.mocked(userService.getUserById).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const res = await requestTargetUser(SUPER_ADMIN, USER_ACTIONS.UPDATE);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: ErrorMessages[ErrorCode.INTERNAL_ERROR] });
  });
});
