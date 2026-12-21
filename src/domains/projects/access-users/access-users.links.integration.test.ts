import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AccessUsersWorld,
  ManageRoute,
  SeededAccessUser,
} from '@/domains/projects/access-users/access-users.test-fixtures';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import * as accessUsersService from '@/domains/projects/access-users/access-users.service';
import {
  activeLinkOf,
  auditRows,
  authUserIdOf,
  callRoute,
  CLIENT_AGENT,
  CLIENT_IP,
  insertSession,
  makeAccessUser,
  PATCH_ROUTE,
  REGENERATE_ROUTE,
  RESTORE_ROUTE,
  REVEAL_ROUTE,
  REVOKE_ROUTE,
  seedAccessUsersWorld,
  sessionsOf,
  tokenOf,
  withoutTable,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import env from '@/env';
import { auth } from '@/lib/auth';
import { logger } from '@/lib/logger';
import {
  encryptAccessLinkToken,
  generateAccessLinkToken,
} from '@/lib/services/auth/access-link-token';
import { signInAs } from '@/test/utils/session';
import '@/domains/projects/access-users/access-users.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// Only the session lookup and the logger are replaced. Users, grants, projects, links and
// audit rows come from real queries.
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn() }, handler: vi.fn() },
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const MANAGE_ROUTES: ManageRoute[] = [
  REVEAL_ROUTE,
  REGENERATE_ROUTE,
  REVOKE_ROUTE,
  RESTORE_ROUTE,
  PATCH_ROUTE,
];

// A revoked user is what restore is for, so only the other routes answer 409 to one.
const REJECTS_REVOKED_ROUTES = MANAGE_ROUTES.filter((route) => route !== RESTORE_ROUTE);

let world: AccessUsersWorld;

describe('managing the Access Link of a Project-Level User', () => {
  let target: SeededAccessUser;

  beforeAll(async () => {
    await createTestSchema(client, schema);
    world = await seedAccessUsersWorld(database);
    target = await makeAccessUser(world, world.ownProjectId);
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await client.close();
  });

  describe.each(MANAGE_ROUTES)('$name', (route) => {
    it.each([
      ['a project translator', () => world.people.translator],
      ['a project observer', () => world.people.observer],
    ])('answers 403 to %s', async (_label, caller) => {
      signInAs(caller());

      const res = await callRoute(route, world.ownProjectId, target.id);

      expect(res.status).toBe(403);
    });

    it.each([
      ['a manager of a sibling project', () => world.people.siblingProjectManager],
      ['an Org Manager of another org', () => world.people.otherOrgManager],
    ])('answers 404 to %s', async (_label, caller) => {
      signInAs(caller());

      const res = await callRoute(route, world.ownProjectId, target.id);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'Project not found' });
    });

    it('answers 401 with no session', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(null);

      const res = await callRoute(route, world.ownProjectId, target.id);

      expect(res.status).toBe(401);
    });

    it('answers 400 to an invalid user id', async () => {
      signInAs(world.people.projectManager);

      const res = await callRoute(route, world.ownProjectId, 0);

      expect(res.status).toBe(400);
    });

    it('answers 404 for a standard member of the project', async () => {
      signInAs(world.people.projectManager);

      const res = await callRoute(route, world.ownProjectId, world.people.translator.id);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'Project-Level User not found in this project' });
    });
  });

  it.each(REJECTS_REVOKED_ROUTES)('answers 409 to $name for a revoked user', async (route) => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    signInAs(world.people.projectManager);
    const revoked = await callRoute(REVOKE_ROUTE, world.ownProjectId, accessUser.id);
    expect(revoked.status).toBe(204);

    const res = await callRoute(route, world.ownProjectId, accessUser.id);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      message: 'This Project-Level User is revoked. Restore them first',
    });
  });

  describe('GET /projects/{projectId}/access-users/{userId}/link', () => {
    it.each([
      ['the Project Manager', () => world.people.projectManager],
      ['an Org Manager', () => world.people.orgManager],
      ['a SuperAdmin', () => world.people.superAdmin],
    ])('shows the link the create returned, with no-store, to %s', async (_label, caller) => {
      signInAs(caller());

      const res = await callRoute(REVEAL_ROUTE, world.ownProjectId, target.id);

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ accessLinkUrl: target.accessLinkUrl });
    });

    it('records access_link.viewed with the actor', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const { projectManager } = world.people;
      signInAs(projectManager);

      await callRoute(REVEAL_ROUTE, world.ownProjectId, accessUser.id);

      const [event] = await auditRows(database, 'access_link.viewed');
      expect(event).toMatchObject({
        userId: projectManager.authUserId,
        ipAddress: CLIENT_IP,
        userAgent: CLIENT_AGENT,
      });
      expect(event.metadata).toEqual({
        actorUserId: projectManager.id,
        targetUserId: accessUser.id,
        projectId: world.ownProjectId,
        accessLinkId: (await activeLinkOf(database, accessUser.id)).id,
      });
    });

    it('answers 404 for a Project-Level User of the sibling project and for an unknown id', async () => {
      const siblingUser = await makeAccessUser(world, world.siblingProjectId);
      signInAs(world.people.projectManager);

      for (const userId of [siblingUser.id, 999_999]) {
        const res = await callRoute(REVEAL_ROUTE, world.ownProjectId, userId);

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({
          message: 'Project-Level User not found in this project',
        });
      }
    });

    it('answers 503 and records nothing without ACCESS_LINK_ENCRYPTION_KEY', async () => {
      const viewedBefore = (await auditRows(database, 'access_link.viewed')).length;
      const configuredKey = env.ACCESS_LINK_ENCRYPTION_KEY;
      env.ACCESS_LINK_ENCRYPTION_KEY = undefined;
      try {
        signInAs(world.people.projectManager);

        const res = await callRoute(REVEAL_ROUTE, world.ownProjectId, target.id);

        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ message: 'Access links are not configured' });
        expect(await auditRows(database, 'access_link.viewed')).toHaveLength(viewedBefore);
        expect(logger.warn).toHaveBeenCalledWith(
          'ACCESS_LINK_ENCRYPTION_KEY is missing or is not base64 of 32 bytes'
        );
      } finally {
        env.ACCESS_LINK_ENCRYPTION_KEY = configuredKey;
      }
    });

    it('answers 500 and records nothing when the stored link cannot be read', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const unreadable = encryptAccessLinkToken(generateAccessLinkToken(), randomBytes(32));
      await database
        .update(schema.access_links)
        .set({ tokenCiphertext: unreadable })
        .where(eq(schema.access_links.userId, accessUser.id));
      const viewedBefore = (await auditRows(database, 'access_link.viewed')).length;
      signInAs(world.people.projectManager);

      const res = await callRoute(REVEAL_ROUTE, world.ownProjectId, accessUser.id);

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ message: 'An unexpected error occurred' });
      expect(await auditRows(database, 'access_link.viewed')).toHaveLength(viewedBefore);
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to show an Access Link',
        expect.objectContaining({ projectId: world.ownProjectId, targetUserId: accessUser.id })
      );
      expect(inspect(vi.mocked(logger.error).mock.calls, { depth: null })).not.toContain(
        unreadable
      );
    });

    it('answers 500 when an active user has no active link', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      await database
        .update(schema.access_links)
        .set({ revokedAt: new Date() })
        .where(eq(schema.access_links.userId, accessUser.id));
      signInAs(world.people.projectManager);

      const res = await callRoute(REVEAL_ROUTE, world.ownProjectId, accessUser.id);

      expect(res.status).toBe(500);
      expect(logger.error).toHaveBeenCalledWith(
        'Active Project-Level User has no active Access Link',
        {
          projectId: world.ownProjectId,
          targetUserId: accessUser.id,
        }
      );
    });
  });

  describe('POST /projects/{projectId}/access-users/{userId}/link/regenerate', () => {
    function regenerate(userId: number) {
      return callRoute(REGENERATE_ROUTE, world.ownProjectId, userId);
    }

    it('replaces the link: the old token stops signing in and the new one works', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.projectManager);

      const res = await regenerate(accessUser.id);

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const { accessLinkUrl } = (await res.json()) as { accessLinkUrl: string };
      expect(accessLinkUrl).not.toBe(accessUser.accessLinkUrl);
      expect(
        await accessUsersService.resolveAccessLinkSignIn(tokenOf(accessUser.accessLinkUrl))
      ).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ACCESS_LINK' },
      });
      expect(
        await accessUsersService.resolveAccessLinkSignIn(tokenOf(accessLinkUrl))
      ).toMatchObject({
        ok: true,
        data: { authUserId: await authUserIdOf(database, accessUser.id) },
      });
      const links = await database
        .select()
        .from(schema.access_links)
        .where(eq(schema.access_links.userId, accessUser.id));
      expect(links).toHaveLength(2);
      expect(links.filter((link) => link.revokedAt === null)).toHaveLength(1);
    });

    it('ends every session of the user and no one else', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const authUserId = await authUserIdOf(database, accessUser.id);
      const { projectManager } = world.people;
      await insertSession(database, authUserId);
      await insertSession(database, authUserId);
      await insertSession(database, projectManager.authUserId);
      const managerSessionsBefore = (await sessionsOf(database, projectManager.authUserId)).length;
      signInAs(projectManager);

      const res = await regenerate(accessUser.id);

      expect(res.status).toBe(200);
      expect(await sessionsOf(database, authUserId)).toHaveLength(0);
      expect(await sessionsOf(database, projectManager.authUserId)).toHaveLength(
        managerSessionsBefore
      );
      expect(managerSessionsBefore).toBeGreaterThanOrEqual(1);
    });

    it('records access_link.regenerated with the new link', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const { projectManager } = world.people;
      signInAs(projectManager);

      await regenerate(accessUser.id);

      const [event] = await auditRows(database, 'access_link.regenerated');
      expect(event).toMatchObject({
        userId: projectManager.authUserId,
        ipAddress: CLIENT_IP,
        userAgent: CLIENT_AGENT,
      });
      expect(event.metadata).toEqual({
        actorUserId: projectManager.id,
        targetUserId: accessUser.id,
        projectId: world.ownProjectId,
        accessLinkId: (await activeLinkOf(database, accessUser.id)).id,
      });
    });

    it('gives an active user with no active link a new one', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      await database
        .update(schema.access_links)
        .set({ revokedAt: new Date() })
        .where(eq(schema.access_links.userId, accessUser.id));
      signInAs(world.people.projectManager);

      const res = await regenerate(accessUser.id);

      expect(res.status).toBe(200);
      const revealed = await callRoute(REVEAL_ROUTE, world.ownProjectId, accessUser.id);
      expect(revealed.status).toBe(200);
      expect(await revealed.json()).toEqual(await res.json());
    });

    it('rolls everything back when the audit row cannot be written', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const authUserId = await authUserIdOf(database, accessUser.id);
      await insertSession(database, authUserId);
      await insertSession(database, authUserId);
      const activeBefore = await activeLinkOf(database, accessUser.id);
      const sessionsBefore = await sessionsOf(database, authUserId);
      signInAs(world.people.projectManager);

      const res = await withoutTable(client, 'auth_audit_log', async () =>
        regenerate(accessUser.id)
      );

      expect(res.status).toBe(500);
      expect(await activeLinkOf(database, accessUser.id)).toEqual(activeBefore);
      expect(activeBefore.revokedAt).toBeNull();
      const links = await database
        .select()
        .from(schema.access_links)
        .where(eq(schema.access_links.userId, accessUser.id));
      expect(links.map((link) => link.id)).toEqual([activeBefore.id]);
      expect(await sessionsOf(database, authUserId)).toHaveLength(sessionsBefore.length);
      const regenerated = (await auditRows(database, 'access_link.regenerated')).filter(
        (row) => (row.metadata as { targetUserId?: number }).targetUserId === accessUser.id
      );
      expect(regenerated).toHaveLength(0);
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to regenerate an Access Link',
        expect.objectContaining({ projectId: world.ownProjectId, targetUserId: accessUser.id })
      );
    });

    it('answers 503 without ACCESS_LINK_ENCRYPTION_KEY', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const regeneratedBefore = (await auditRows(database, 'access_link.regenerated')).length;
      const configuredKey = env.ACCESS_LINK_ENCRYPTION_KEY;
      env.ACCESS_LINK_ENCRYPTION_KEY = undefined;
      try {
        signInAs(world.people.projectManager);

        const res = await regenerate(accessUser.id);

        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ message: 'Access links are not configured' });
        expect(await auditRows(database, 'access_link.regenerated')).toHaveLength(
          regeneratedBefore
        );
      } finally {
        env.ACCESS_LINK_ENCRYPTION_KEY = configuredKey;
      }
    });
  });
});
