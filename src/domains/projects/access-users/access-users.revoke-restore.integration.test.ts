import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';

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
  RESTORE_ROUTE,
  REVOKE_ROUTE,
  seedAccessUsersWorld,
  sessionsOf,
  tokenOf,
  withoutTable,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import env from '@/env';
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

let world: AccessUsersWorld;

describe('revoking and restoring a Project-Level User', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);
    world = await seedAccessUsersWorld(database);
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await client.close();
  });

  function revoke(userId: number) {
    return callRoute(REVOKE_ROUTE, world.ownProjectId, userId);
  }

  function restore(userId: number) {
    return callRoute(RESTORE_ROUTE, world.ownProjectId, userId);
  }

  async function statusOf(userId: number) {
    const [row] = await database
      .select({ status: schema.users.status })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return row.status;
  }

  describe('revoking', () => {
    it('deactivates the user, ends every session and invalidates the link', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const authUserId = await authUserIdOf(database, accessUser.id);
      await insertSession(database, authUserId);
      await insertSession(database, authUserId);
      const { projectManager } = world.people;
      await insertSession(database, projectManager.authUserId);
      const managerSessionsBefore = (await sessionsOf(database, projectManager.authUserId)).length;
      signInAs(projectManager);

      const res = await revoke(accessUser.id);

      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');
      expect(await sessionsOf(database, projectManager.authUserId)).toHaveLength(
        managerSessionsBefore
      );
      expect(managerSessionsBefore).toBeGreaterThanOrEqual(1);
      const [row] = await database
        .select({ status: schema.users.status })
        .from(schema.users)
        .where(eq(schema.users.id, accessUser.id));
      expect(row.status).toBe('inactive');
      const links = await database
        .select()
        .from(schema.access_links)
        .where(eq(schema.access_links.userId, accessUser.id));
      expect(links).toHaveLength(1);
      expect(links[0].revokedAt).not.toBeNull();
      expect(await sessionsOf(database, authUserId)).toHaveLength(0);
      expect(
        await accessUsersService.resolveAccessLinkSignIn(tokenOf(accessUser.accessLinkUrl))
      ).toMatchObject({ ok: false, error: { code: 'INVALID_ACCESS_LINK' } });
      const grants = await database
        .select()
        .from(schema.user_roles)
        .where(
          and(
            eq(schema.user_roles.userId, accessUser.id),
            eq(schema.user_roles.projectId, world.ownProjectId)
          )
        );
      expect(grants).toHaveLength(1);
    });

    it('records access_link.revoked with the revoked link', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const revokedLinkId = (await activeLinkOf(database, accessUser.id)).id;
      const { projectManager } = world.people;
      signInAs(projectManager);

      await revoke(accessUser.id);

      const [event] = await auditRows(database, 'access_link.revoked');
      expect(event).toMatchObject({
        userId: projectManager.authUserId,
        ipAddress: CLIENT_IP,
        userAgent: CLIENT_AGENT,
      });
      expect(event.metadata).toEqual({
        actorUserId: projectManager.id,
        targetUserId: accessUser.id,
        projectId: world.ownProjectId,
        accessLinkId: revokedLinkId,
      });
    });

    it('rolls everything back when the audit row cannot be written', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const authUserId = await authUserIdOf(database, accessUser.id);
      await insertSession(database, authUserId);
      await insertSession(database, authUserId);
      const activeBefore = await activeLinkOf(database, accessUser.id);
      const sessionsBefore = await sessionsOf(database, authUserId);
      signInAs(world.people.projectManager);

      const res = await withoutTable(client, 'auth_audit_log', async () => revoke(accessUser.id));

      expect(res.status).toBe(500);
      const [row] = await database
        .select({ status: schema.users.status })
        .from(schema.users)
        .where(eq(schema.users.id, accessUser.id));
      expect(row.status).toBe('verified');
      expect(await activeLinkOf(database, accessUser.id)).toEqual(activeBefore);
      expect(activeBefore.revokedAt).toBeNull();
      expect(await sessionsOf(database, authUserId)).toHaveLength(sessionsBefore.length);
      expect(sessionsBefore.length).toBeGreaterThanOrEqual(1);
      const revoked = (await auditRows(database, 'access_link.revoked')).filter(
        (event) => (event.metadata as { targetUserId?: number }).targetUserId === accessUser.id
      );
      expect(revoked).toHaveLength(0);
    });

    it('works without ACCESS_LINK_ENCRYPTION_KEY', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const configuredKey = env.ACCESS_LINK_ENCRYPTION_KEY;
      env.ACCESS_LINK_ENCRYPTION_KEY = undefined;
      try {
        signInAs(world.people.projectManager);

        const res = await revoke(accessUser.id);

        expect(res.status).toBe(204);
      } finally {
        env.ACCESS_LINK_ENCRYPTION_KEY = configuredKey;
      }
    });
  });

  describe('restoring', () => {
    it('reactivates a revoked user with a new link while the old one keeps failing', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.projectManager);
      expect((await revoke(accessUser.id)).status).toBe(204);

      const res = await restore(accessUser.id);

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const { accessLinkUrl } = (await res.json()) as { accessLinkUrl: string };
      expect(accessLinkUrl).not.toBe(accessUser.accessLinkUrl);
      expect(await statusOf(accessUser.id)).toBe('verified');
      expect(
        await accessUsersService.resolveAccessLinkSignIn(tokenOf(accessUser.accessLinkUrl))
      ).toMatchObject({ ok: false, error: { code: 'INVALID_ACCESS_LINK' } });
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

    it('restores a user made inactive elsewhere, whose link was never revoked', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const authUserId = await authUserIdOf(database, accessUser.id);
      await insertSession(database, authUserId);
      await database
        .update(schema.users)
        .set({ status: 'inactive' })
        .where(eq(schema.users.id, accessUser.id));
      expect((await sessionsOf(database, authUserId)).length).toBeGreaterThanOrEqual(1);
      signInAs(world.people.projectManager);

      const res = await restore(accessUser.id);

      expect(res.status).toBe(200);
      expect(await statusOf(accessUser.id)).toBe('verified');
      expect(
        await accessUsersService.resolveAccessLinkSignIn(tokenOf(accessUser.accessLinkUrl))
      ).toMatchObject({ ok: false, error: { code: 'INVALID_ACCESS_LINK' } });
      const { accessLinkUrl } = (await res.json()) as { accessLinkUrl: string };
      expect(
        await accessUsersService.resolveAccessLinkSignIn(tokenOf(accessLinkUrl))
      ).toMatchObject({
        ok: true,
      });
      expect(await sessionsOf(database, authUserId)).toHaveLength(0);
    });

    it('records access_link.restored with the new link', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const { projectManager } = world.people;
      signInAs(projectManager);
      await revoke(accessUser.id);

      await restore(accessUser.id);

      const [event] = await auditRows(database, 'access_link.restored');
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

    it('answers 409 for an active user', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.projectManager);

      const res = await restore(accessUser.id);

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ message: 'This Project-Level User is not revoked' });
      expect(await statusOf(accessUser.id)).toBe('verified');
    });

    it('answers 503 without ACCESS_LINK_ENCRYPTION_KEY', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.projectManager);
      await revoke(accessUser.id);
      const configuredKey = env.ACCESS_LINK_ENCRYPTION_KEY;
      env.ACCESS_LINK_ENCRYPTION_KEY = undefined;
      try {
        const res = await restore(accessUser.id);

        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ message: 'Access links are not configured' });
        expect(await statusOf(accessUser.id)).toBe('inactive');
      } finally {
        env.ACCESS_LINK_ENCRYPTION_KEY = configuredKey;
      }
    });

    it('rolls everything back when the audit row cannot be written', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.projectManager);
      await revoke(accessUser.id);

      const res = await withoutTable(client, 'auth_audit_log', async () => restore(accessUser.id));

      expect(res.status).toBe(500);
      expect(await statusOf(accessUser.id)).toBe('inactive');
      expect(await activeLinkOf(database, accessUser.id)).toBeUndefined();
      const restored = (await auditRows(database, 'access_link.restored')).filter(
        (event) => (event.metadata as { targetUserId?: number }).targetUserId === accessUser.id
      );
      expect(restored).toHaveLength(0);
    });
  });
});
