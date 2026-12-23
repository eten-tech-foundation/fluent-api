import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import * as transaction from '@/db/transaction';
import {
  callRoute,
  CLIENT_HEADERS,
  makeAccessUser,
  makeStandardMember,
  REVOKE_ROUTE,
  seedAccessUsersWorld,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import { getRoleId } from '@/domains/user-roles/user-roles.service';
import { ROLES } from '@/lib/roles';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';
import '@/domains/projects/access-users/access-users.route';
import '@/domains/projects/users/project-users.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// Only the session lookup and the logger are replaced. Users, grants, projects and BetterAuth
// rows come from real queries.
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn() }, handler: vi.fn() },
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

let world: AccessUsersWorld;

describe('existing endpoints and Project-Level Users', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);
    world = await seedAccessUsersWorld(database);
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    signInAs(world.people.projectManager);
  });

  afterAll(async () => {
    await client.close();
  });

  describe('roles', () => {
    const changeProjectRole = (userId: number, roleName: string) =>
      server.request(`/projects/${world.ownProjectId}/users/${userId}`, {
        method: 'PATCH',
        headers: CLIENT_HEADERS,
        body: JSON.stringify({ roleName }),
      });

    function grantsOf(userId: number) {
      return database
        .select()
        .from(schema.user_roles)
        .where(eq(schema.user_roles.userId, userId))
        .orderBy(schema.user_roles.id);
    }

    it.each([ROLES.PROJECT_MANAGER, ROLES.PROJECT_TRANSLATOR, ROLES.PROJECT_OBSERVER])(
      'leaves a standard member who holds two in the project with only %s',
      async (roleName) => {
        const member = await makeStandardMember(database, world, `two_roles_${roleName}`);
        const [anchor, translator] = await grantsOf(member.id);
        const manager = {
          userId: member.id,
          orgId: world.orgId,
          roleId: await getRoleId(ROLES.PROJECT_MANAGER),
        };
        await database.insert(schema.user_roles).values([
          { ...manager, projectId: world.ownProjectId },
          { ...manager, projectId: world.siblingProjectId },
        ]);
        const [, , , elsewhere] = await grantsOf(member.id);

        const res = await changeProjectRole(member.id, roleName);

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          roleName,
          createdAt: translator.createdAt?.toISOString(),
        });
        expect(await grantsOf(member.id)).toEqual([
          anchor,
          { ...translator, roleId: await getRoleId(roleName), updatedAt: expect.any(Date) },
          elsewhere,
        ]);
      }
    );

    it("keeps the role that gives access when an older one is under another organization's id", async () => {
      const member = await makeStandardMember(database, world, 'two_organizations');
      const [, older] = await grantsOf(member.id);
      const [otherOrgGrant] = await grantsOf(world.people.otherOrgManager.id);
      await database
        .update(schema.user_roles)
        .set({ orgId: otherOrgGrant.orgId })
        .where(eq(schema.user_roles.id, older.id));
      await database.insert(schema.user_roles).values({
        userId: member.id,
        orgId: world.orgId,
        projectId: world.ownProjectId,
        roleId: await getRoleId(ROLES.PROJECT_OBSERVER),
      });

      const res = await changeProjectRole(member.id, ROLES.PROJECT_TRANSLATOR);
      expect(res.status).toBe(200);

      signInAs(member);
      expect((await server.request(`/projects/${world.ownProjectId}/users`)).status).toBe(200);
    });

    it('answers a change with the status the user has with the new role', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const { runInTransaction } = transaction;
      const spy = vi
        .spyOn(transaction, 'runInTransaction')
        .mockImplementationOnce(async (work, executor) => {
          await callRoute(REVOKE_ROUTE, world.ownProjectId, accessUser.id);
          return runInTransaction(work, executor);
        });

      const res = await changeProjectRole(accessUser.id, ROLES.PROJECT_OBSERVER);
      spy.mockRestore();

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        status: 'inactive',
        roleName: ROLES.PROJECT_OBSERVER,
      });
    });
  });
});
