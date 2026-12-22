import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import {
  assignChapterTo,
  authUserIdOf,
  callRoute,
  CLIENT_HEADERS,
  insertSession,
  makeAccessUser,
  makeStandardMember,
  orgRolesOf,
  projectRoleOf,
  REVOKE_ROUTE,
  seedAccessUsersWorld,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import { ROLES } from '@/lib/roles';
import { ErrorMessages } from '@/lib/types';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';
import '@/domains/organizations/users/org-users.route';
import '@/domains/projects/access-users/access-users.route';
import '@/domains/projects/chapter-assignments/project-chapter-assignments.route';
import '@/domains/projects/projects.route';
import '@/domains/projects/users/project-users.route';
import '@/domains/users/users.route';

const { client, database, serviceDb } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const { joinOpenTransaction } = await import('@/db/testing/pglite-open-transaction');
  const client = new PGlite();
  const database = drizzle(client);
  return { client, database, serviceDb: joinOpenTransaction(database) };
});

// Only the session lookup and the logger are replaced. Users, grants, projects and BetterAuth
// rows come from real queries. Assigning chapters reads through `db` while its transaction is
// open, hence joinOpenTransaction.
vi.mock('@/db', () => ({ db: serviceDb }));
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

  function send(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) {
    return server.request(path, {
      method,
      headers: CLIENT_HEADERS,
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  // Signs in as the Project-Level User, with the session row `authenticate` reads.
  async function signInAsAccessUser(userId: number): Promise<void> {
    const [user] = await database
      .select({ email: schema.users.email, username: schema.users.username })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    const authUserId = await authUserIdOf(database, userId);
    await insertSession(database, authUserId, `session-${user.username}`);
    signInAs(user);
  }

  describe('roles', () => {
    const NOT_ALLOWED = { message: ErrorMessages.ACCESS_USER_ROLE_NOT_ALLOWED };

    const rolesInOrg = (userId: number) => orgRolesOf(database, userId, world.orgId);
    const rolesIn = (userId: number, projectId: number) =>
      projectRoleOf(database, userId, projectId);
    const changeProjectRole = (userId: number, roleName: string) =>
      send('PATCH', `/projects/${world.ownProjectId}/users/${userId}`, { roleName });

    it('refuses an org-level role', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const before = await rolesInOrg(accessUser.id);
      signInAs(world.people.orgManager);

      const res = await send('PATCH', `/organizations/${world.orgId}/users/${accessUser.id}`, {
        roleName: ROLES.ORG_MANAGER,
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(NOT_ALLOWED);
      expect(await rolesInOrg(accessUser.id)).toEqual(before);
    });

    it('answers the manager of another org as for any outsider', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.otherOrgManager);
      const change = async (userId: number) => {
        const res = await send('PATCH', `/organizations/${world.otherOrgId}/users/${userId}`, {
          roleName: ROLES.ORG_MANAGER,
        });
        return { status: res.status, body: await res.json() };
      };

      const forAccessUser = await change(accessUser.id);
      const forStandardUser = await change(world.people.translator.id);

      expect(forAccessUser).toEqual(forStandardUser);
      expect(forAccessUser.body).toEqual({ message: ErrorMessages.USER_NOT_IN_ORGANIZATION });
      expect(await orgRolesOf(database, accessUser.id, world.otherOrgId)).toEqual([]);
    });

    it('refuses another project, and adds nobody from that request', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const { translator } = world.people;
      const before = await rolesInOrg(accessUser.id);
      signInAs(world.people.siblingProjectManager);

      const res = await send('POST', `/projects/${world.siblingProjectId}/users`, {
        userIds: [translator.id, accessUser.id],
        roleName: ROLES.PROJECT_TRANSLATOR,
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(NOT_ALLOWED);
      expect(await rolesInOrg(accessUser.id)).toEqual(before);
      expect(await rolesIn(translator.id, world.siblingProjectId)).toEqual([]);
    });

    it("answers the manager of another org's project as for any outsider", async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const [language] = await database.select({ id: schema.languages.id }).from(schema.languages);
      const [otherProject] = await database
        .insert(schema.projects)
        .values({
          name: 'Other org project',
          organization: world.otherOrgId,
          sourceLanguage: language.id,
          targetLanguage: language.id,
        })
        .returning();
      signInAs(world.people.otherOrgManager);
      const add = async (userId: number) => {
        const res = await send('POST', `/projects/${otherProject.id}/users`, {
          userIds: [userId],
          roleName: ROLES.PROJECT_TRANSLATOR,
        });
        return { status: res.status, body: await res.json() };
      };

      const forAccessUser = await add(accessUser.id);
      const forStandardUser = await add(world.people.translator.id);

      expect(forAccessUser).toEqual(forStandardUser);
      expect(forAccessUser.status).toBe(404);
      expect(await rolesIn(accessUser.id, otherProject.id)).toEqual([]);
      expect(await rolesIn(world.people.translator.id, otherProject.id)).toEqual([]);
    });

    it('moves between Translator and Observer', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);

      for (const roleName of [ROLES.PROJECT_OBSERVER, ROLES.PROJECT_TRANSLATOR]) {
        const res = await changeProjectRole(accessUser.id, roleName);

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ roleName, kind: 'project_level' });
        expect(await rolesIn(accessUser.id, world.ownProjectId)).toEqual([roleName]);
      }
    });

    it('refuses the Project Manager role', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const roleName = ROLES.PROJECT_MANAGER;

      const changed = await changeProjectRole(accessUser.id, roleName);
      const added = await send('POST', `/projects/${world.ownProjectId}/users`, {
        userIds: [accessUser.id],
        roleName,
      });

      for (const res of [changed, added]) {
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual(NOT_ALLOWED);
      }
      expect(await rolesIn(accessUser.id, world.ownProjectId)).toEqual([ROLES.PROJECT_TRANSLATOR]);
    });

    it('refuses a revoked user', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const revoked = await callRoute(REVOKE_ROUTE, world.ownProjectId, accessUser.id);
      expect(revoked.ok).toBe(true);

      const res = await changeProjectRole(accessUser.id, ROLES.PROJECT_OBSERVER);

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ message: ErrorMessages.ACCESS_USER_REVOKED });
      expect(await rolesIn(accessUser.id, world.ownProjectId)).toEqual([ROLES.PROJECT_TRANSLATOR]);
    });

    it('still changes the role of an inactive standard member', async () => {
      const member = await makeStandardMember(database, world, 'inactive_member');
      await database
        .update(schema.users)
        .set({ status: 'inactive' })
        .where(eq(schema.users.id, member.id));

      const res = await changeProjectRole(member.id, ROLES.PROJECT_OBSERVER);

      expect(res.status).toBe(200);
      expect(await rolesIn(member.id, world.ownProjectId)).toEqual([ROLES.PROJECT_OBSERVER]);
    });

    it('answers 404 for a user of another project, whatever the role', async () => {
      const accessUser = await makeAccessUser(world, world.siblingProjectId);
      const standardUser = world.people.siblingProjectManager;
      const before = [await rolesInOrg(accessUser.id), await rolesInOrg(standardUser.id)];

      for (const userId of [accessUser.id, standardUser.id]) {
        for (const roleName of [ROLES.PROJECT_OBSERVER, ROLES.PROJECT_MANAGER]) {
          const res = await changeProjectRole(userId, roleName);

          expect(res.status).toBe(404);
          expect(await res.json()).toEqual({ message: 'User not found in project' });
        }
      }
      expect([await rolesInOrg(accessUser.id), await rolesInOrg(standardUser.id)]).toEqual(before);
    });

    it('does not let one create a project', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const before = await rolesInOrg(accessUser.id);
      const create = () => send('POST', '/projects', { organization: world.orgId });

      await signInAsAccessUser(accessUser.id);
      const asAccessUser = await create();
      signInAs(world.people.translator);
      const asStandardUser = await create();

      expect(asAccessUser.status).toBe(403);
      expect(asStandardUser.status).toBe(403);
      expect(await rolesInOrg(accessUser.id)).toEqual(before);
    });

    it('still lets a standard member take each of those roles', async () => {
      const member = await makeStandardMember(database, world, 'role_change_member');

      signInAs(world.people.orgManager);
      const orgRole = await send('PATCH', `/organizations/${world.orgId}/users/${member.id}`, {
        roleName: ROLES.ORG_MANAGER,
      });
      signInAs(world.people.siblingProjectManager);
      const added = await send('POST', `/projects/${world.siblingProjectId}/users`, {
        userIds: [member.id],
        roleName: ROLES.PROJECT_TRANSLATOR,
      });
      signInAs(world.people.projectManager);
      const manager = await changeProjectRole(member.id, ROLES.PROJECT_MANAGER);

      expect([orgRole.status, added.status, manager.status]).toEqual([200, 201, 200]);
      expect(await rolesIn(member.id, world.ownProjectId)).toEqual([ROLES.PROJECT_MANAGER]);
      expect(await rolesIn(member.id, world.siblingProjectId)).toEqual([ROLES.PROJECT_TRANSLATOR]);
      expect(await rolesInOrg(member.id)).toContain(ROLES.ORG_MANAGER);
    });
  });

  describe('user lists', () => {
    async function userIdsFrom(path: string) {
      const res = await send('GET', path);
      expect(res.status).toBe(200);
      const rows = (await res.json()) as { id: number }[];
      return rows.map((row) => row.id);
    }

    it.each(['orgManager', 'superAdmin'] as const)(
      'GET /users leaves them out for %s',
      async (role) => {
        const accessUser = await makeAccessUser(world, world.ownProjectId);
        signInAs(world.people[role]);

        const ids = await userIdsFrom('/users');

        expect(ids).toContain(world.people.translator.id);
        expect(ids).not.toContain(accessUser.id);
      }
    );

    it('GET /organizations/{orgId}/users leaves them out', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.orgManager);

      const ids = await userIdsFrom(`/organizations/${world.orgId}/users`);

      expect(ids).toContain(world.people.translator.id);
      expect(ids).not.toContain(accessUser.id);
    });

    it('GET /projects/{projectId}/users keeps them, with their kind', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId, {
        displayName: 'Listed name',
      });

      const res = await send('GET', `/projects/${world.ownProjectId}/users`);

      expect(res.status).toBe(200);
      const rows = (await res.json()) as { userId: number }[];
      expect(rows.find((row) => row.userId === accessUser.id)).toMatchObject({
        displayName: 'Listed name',
        kind: 'project_level',
      });
      expect(rows.find((row) => row.userId === world.people.translator.id)).toMatchObject({
        displayName: 'translator',
        kind: 'standard',
      });
    });
  });

  describe('chapter assignments', () => {
    it('lets a manager choose them as drafter and peer checker, and shows their names', async () => {
      const drafter = await makeAccessUser(world, world.ownProjectId, { displayName: 'Yohana M' });
      const checker = await makeAccessUser(world, world.ownProjectId, { displayName: 'Musa' });
      const chapterAssignmentId = await assignChapterTo(
        database,
        world.ownProjectId,
        world.people.translator.id
      );

      const res = await send(
        'PATCH',
        `/projects/${world.ownProjectId}/chapter-assignments/assign-selected`,
        {
          assignments: [{ chapterAssignmentId, drafterId: drafter.id, peerCheckerId: checker.id }],
        }
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject([
        {
          assignmentId: chapterAssignmentId,
          assignedUser: { id: drafter.id, displayName: 'Yohana M' },
          peerChecker: { id: checker.id, displayName: 'Musa' },
        },
      ]);
    });
  });

  describe('PATCH /users/{id}', () => {
    const LOCKED = { message: ErrorMessages.ACCESS_USER_FIELDS_LOCKED };
    const NEW_EMAIL = { email: 'new.address@example.com' };

    const update = (userId: number, body: object) => send('PATCH', `/users/${userId}`, body);

    async function rowOf(userId: number) {
      const [row] = await database.select().from(schema.users).where(eq(schema.users.id, userId));
      return row;
    }

    async function expectRefused(userId: number, body: object) {
      const before = await rowOf(userId);

      const res = await update(userId, body);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(LOCKED);
      expect(await rowOf(userId)).toEqual(before);
    }

    it.each(['orgManager', 'superAdmin'] as const)(
      'refuses an email change by %s',
      async (role) => {
        const accessUser = await makeAccessUser(world, world.ownProjectId);
        signInAs(world.people[role]);

        await expectRefused(accessUser.id, NEW_EMAIL);
      }
    );

    it('refuses an email change by the user', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      await signInAsAccessUser(accessUser.id);

      await expectRefused(accessUser.id, NEW_EMAIL);
    });

    it.each([
      { username: 'other' },
      { firstName: 'Other' },
      { lastName: 'Other' },
      { status: 'inactive' },
    ])('refuses %o', async (change) => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      signInAs(world.people.superAdmin);

      await expectRefused(accessUser.id, change);
    });

    it('accepts the profile form sent back unchanged', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      const before = await rowOf(accessUser.id);
      signInAs(world.people.superAdmin);

      const res = await update(accessUser.id, {
        username: before.username,
        email: before.email.toUpperCase(),
        firstName: before.firstName,
        lastName: '',
        status: before.status,
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        id: accessUser.id,
        email: before.email,
        lastName: null,
        kind: 'project_level',
      });
      expect(await rowOf(accessUser.id)).toEqual(before);
    });

    it('still saves their last active org', async () => {
      const accessUser = await makeAccessUser(world, world.ownProjectId);
      await signInAsAccessUser(accessUser.id);

      for (const lastActiveOrgId of [world.orgId, null]) {
        const before = await rowOf(accessUser.id);

        const res = await update(accessUser.id, {
          username: before.username,
          email: before.email.toUpperCase(),
          firstName: before.firstName,
          lastName: '',
          status: before.status,
          lastActiveOrgId,
        });

        expect(res.status).toBe(200);
        const after = await rowOf(accessUser.id);
        expect(after).toEqual({ ...before, lastActiveOrgId, updatedAt: after.updatedAt });
      }
    });

    it('still lets a standard user change their own name', async () => {
      const { translator } = world.people;
      signInAs(translator);

      const res = await update(translator.id, { firstName: 'Grace H' });

      expect(res.status).toBe(200);
      expect((await rowOf(translator.id)).firstName).toBe('Grace H');
    });

    it.each(['orgManager', 'superAdmin'] as const)(
      'still lets %s change those fields of a standard member',
      async (role) => {
        const suffix = role.toLowerCase();
        const member = await makeStandardMember(database, world, `profile_change_${suffix}`);
        const changes = {
          username: `renamed_by_${suffix}`,
          email: `renamed.by.${suffix}@example.com`,
          firstName: 'Ada',
          lastName: 'Byron',
          status: 'inactive',
        };
        signInAs(world.people[role]);

        const res = await update(member.id, changes);

        expect(res.status).toBe(200);
        expect(await rowOf(member.id)).toMatchObject(changes);
      }
    );

    it('still lets a standard member change their own email', async () => {
      const member = await makeStandardMember(database, world, 'own_email_member');
      const email = 'own.new.address@example.com';
      signInAs(member);

      const res = await update(member.id, { email });

      expect(res.status).toBe(200);
      expect((await rowOf(member.id)).email).toBe(email);
    });
  });
});
