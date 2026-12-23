import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';
import type { AccessUserRole } from '@/domains/projects/access-users/access-users.types';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import * as transaction from '@/db/transaction';
import {
  assignChapterTo,
  callRoute,
  CLIENT_HEADERS,
  makeAccessUser,
  projectRoleOf,
  REVOKE_ROUTE,
  seedAccessUsersWorld,
  withoutTable,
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

describe('editing a Project-Level User', () => {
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

  function edit(userId: number, body: object, projectId = world.ownProjectId) {
    return server.request(`/projects/${projectId}/access-users/${userId}`, {
      method: 'PATCH',
      headers: CLIENT_HEADERS,
      body: JSON.stringify(body),
    });
  }

  async function nameOf(userId: number) {
    const [row] = await database
      .select({ firstName: schema.users.firstName, authName: schema.authUser.name })
      .from(schema.users)
      .innerJoin(schema.authUser, eq(schema.authUser.id, schema.users.authUserId))
      .where(eq(schema.users.id, userId));
    return row;
  }

  async function drafterOf(assignmentId: number) {
    const [row] = await database
      .select({ assignedUserId: schema.chapter_assignments.assignedUserId })
      .from(schema.chapter_assignments)
      .where(eq(schema.chapter_assignments.id, assignmentId));
    return row.assignedUserId;
  }

  function drafterHistoryOf(assignmentId: number) {
    return database
      .select()
      .from(schema.chapter_assignment_assigned_user_history)
      .where(eq(schema.chapter_assignment_assigned_user_history.chapterAssignmentId, assignmentId));
  }

  it('renames the user and the name BetterAuth shows', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);

    const res = await edit(accessUser.id, { displayName: 'Musa K' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      user: { id: accessUser.id, firstName: 'Musa K', kind: 'project_level' },
      role: 'Project Translator',
    });
    expect(await nameOf(accessUser.id)).toEqual({ firstName: 'Musa K', authName: 'Musa K' });
  });

  it('accepts the same name of the same user in another case', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId, {
      displayName: 'Lena P',
    });

    const res = await edit(accessUser.id, { displayName: 'lena p' });

    expect(res.status).toBe(200);
    expect((await nameOf(accessUser.id)).firstName).toBe('lena p');
  });

  it('trims the name and checks the trimmed one', async () => {
    const first = await makeAccessUser(world, world.ownProjectId);
    const second = await makeAccessUser(world, world.ownProjectId);

    const renamed = await edit(first.id, { displayName: '  Amina  ' });
    const clash = await edit(second.id, { displayName: '  amina  ' });

    expect(renamed.status).toBe(200);
    expect((await nameOf(first.id)).firstName).toBe('Amina');
    expect(clash.status).toBe(409);
  });

  it('answers 409 for a name another Project-Level User of the project has, in any case', async () => {
    await makeAccessUser(world, world.ownProjectId, { displayName: 'Taken Name' });
    const accessUser = await makeAccessUser(world, world.ownProjectId, {
      displayName: 'Free Name',
    });

    const res = await edit(accessUser.id, { displayName: 'TAKEN name' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: 'Display name is already taken in this project' });
    expect(await nameOf(accessUser.id)).toEqual({ firstName: 'Free Name', authName: 'Free Name' });
  });

  it('accepts a name a Project-Level User of another project has, and the name of a standard member', async () => {
    await makeAccessUser(world, world.siblingProjectId, { displayName: 'Sibling Name' });
    const accessUser = await makeAccessUser(world, world.ownProjectId);

    const sameAsOtherProject = await edit(accessUser.id, { displayName: 'Sibling Name' });
    const sameAsMember = await edit(accessUser.id, { displayName: 'Grace' });

    expect(sameAsOtherProject.status).toBe(200);
    expect(sameAsMember.status).toBe(200);
    expect((await nameOf(accessUser.id)).firstName).toBe('Grace');
  });

  it('changes the role between Translator and Observer', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId, {
      displayName: 'Role Changer',
    });

    const toObserver = await edit(accessUser.id, { role: ROLES.PROJECT_OBSERVER });

    expect(toObserver.status).toBe(200);
    expect(await toObserver.json()).toMatchObject({
      user: { firstName: 'Role Changer' },
      role: ROLES.PROJECT_OBSERVER,
    });
    expect(await projectRoleOf(database, accessUser.id, world.ownProjectId)).toEqual([
      ROLES.PROJECT_OBSERVER,
    ]);

    const toTranslator = await edit(accessUser.id, { role: ROLES.PROJECT_TRANSLATOR });

    expect(toTranslator.status).toBe(200);
    expect(await toTranslator.json()).toMatchObject({ role: ROLES.PROJECT_TRANSLATOR });
    expect(await projectRoleOf(database, accessUser.id, world.ownProjectId)).toEqual([
      ROLES.PROJECT_TRANSLATOR,
    ]);
    expect((await nameOf(accessUser.id)).firstName).toBe('Role Changer');
  });

  it('takes a new Observer off the chapters they draft, with history', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    const assignmentId = await assignChapterTo(database, world.ownProjectId, accessUser.id);

    const res = await edit(accessUser.id, { role: ROLES.PROJECT_OBSERVER });

    expect(res.status).toBe(200);
    expect(await drafterOf(assignmentId)).toBeNull();
    expect(await drafterHistoryOf(assignmentId)).toMatchObject([
      { assignedUserId: accessUser.id, role: 'drafter' },
    ]);
  });

  it('keeps the chapters of an Observer given the role they already have', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId, {
      role: ROLES.PROJECT_OBSERVER,
    });
    const assignmentId = await assignChapterTo(database, world.ownProjectId, accessUser.id);

    const res = await edit(accessUser.id, { role: ROLES.PROJECT_OBSERVER });

    expect(res.status).toBe(200);
    expect(await drafterOf(assignmentId)).toBe(accessUser.id);
    expect(await drafterHistoryOf(assignmentId)).toEqual([]);
  });

  describe('for a user with both roles in the project', () => {
    const TRANSLATOR = ROLES.PROJECT_TRANSLATOR;
    const OBSERVER = ROLES.PROJECT_OBSERVER;

    async function makeUserWithBothRoles(older: AccessUserRole) {
      const accessUser = await makeAccessUser(world, world.ownProjectId, { role: older });
      await database.insert(schema.user_roles).values({
        userId: accessUser.id,
        orgId: world.orgId,
        projectId: world.ownProjectId,
        roleId: await getRoleId(older === TRANSLATOR ? OBSERVER : TRANSLATOR),
      });
      return accessUser;
    }

    it.each([
      { older: TRANSLATOR, role: TRANSLATOR },
      { older: TRANSLATOR, role: OBSERVER },
      { older: OBSERVER, role: TRANSLATOR },
      { older: OBSERVER, role: OBSERVER },
    ])('leaves only $role when $older is the older one', async ({ older, role }) => {
      const accessUser = await makeUserWithBothRoles(older);

      const res = await edit(accessUser.id, { role });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ role });
      expect(await projectRoleOf(database, accessUser.id, world.ownProjectId)).toEqual([role]);
    });

    it('takes them off the chapters they draft when Observer is left', async () => {
      const accessUser = await makeUserWithBothRoles(OBSERVER);
      const assignmentId = await assignChapterTo(database, world.ownProjectId, accessUser.id);

      const res = await edit(accessUser.id, { role: OBSERVER });

      expect(res.status).toBe(200);
      expect(await drafterOf(assignmentId)).toBeNull();
      expect(await drafterHistoryOf(assignmentId)).toMatchObject([
        { assignedUserId: accessUser.id, role: 'drafter' },
      ]);
    });

    it('answers a rename with the role the project list shows, and changes neither', async () => {
      const accessUser = await makeUserWithBothRoles(OBSERVER);

      const res = await edit(accessUser.id, { displayName: 'Two roles' });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ role: TRANSLATOR });
      const list = await server.request(`/projects/${world.ownProjectId}/users`);
      const users = (await list.json()) as { userId: number }[];
      expect(users.find((user) => user.userId === accessUser.id)).toMatchObject({
        displayName: 'Two roles',
        roleName: TRANSLATOR,
      });
      expect((await projectRoleOf(database, accessUser.id, world.ownProjectId)).toSorted()).toEqual(
        [OBSERVER, TRANSLATOR]
      );
    });
  });

  it('changes nothing when the change fails in the middle', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId, {
      displayName: 'Before Failure',
    });
    const assignmentId = await assignChapterTo(database, world.ownProjectId, accessUser.id);

    const res = await withoutTable(client, 'chapter_assignment_assigned_user_history', async () =>
      edit(accessUser.id, { displayName: 'After Failure', role: ROLES.PROJECT_OBSERVER })
    );

    expect(res.status).toBe(500);
    expect(await nameOf(accessUser.id)).toEqual({
      firstName: 'Before Failure',
      authName: 'Before Failure',
    });
    expect(await projectRoleOf(database, accessUser.id, world.ownProjectId)).toEqual([
      ROLES.PROJECT_TRANSLATOR,
    ]);
    expect(await drafterOf(assignmentId)).toBe(accessUser.id);
  });

  it('renames and changes the role in one request', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);

    const res = await edit(accessUser.id, {
      displayName: 'Both Changed',
      role: ROLES.PROJECT_OBSERVER,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      user: { firstName: 'Both Changed' },
      role: ROLES.PROJECT_OBSERVER,
    });
    expect(await nameOf(accessUser.id)).toEqual({
      firstName: 'Both Changed',
      authName: 'Both Changed',
    });
    expect(await projectRoleOf(database, accessUser.id, world.ownProjectId)).toEqual([
      ROLES.PROJECT_OBSERVER,
    ]);
  });

  it('answers with the user as this edit left them when another edit follows at once', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    const { runInTransaction } = transaction;
    const spy = vi
      .spyOn(transaction, 'runInTransaction')
      .mockImplementationOnce(async (work, executor) => {
        const result = await runInTransaction(work, executor);
        await edit(accessUser.id, { displayName: 'Second edit', role: ROLES.PROJECT_OBSERVER });
        return result;
      });

    const res = await edit(accessUser.id, { displayName: 'First edit' });
    spy.mockRestore();

    expect(await res.json()).toMatchObject({
      user: { firstName: 'First edit' },
      role: ROLES.PROJECT_TRANSLATOR,
    });
    expect((await nameOf(accessUser.id)).firstName).toBe('Second edit');
  });

  it.each([
    {},
    { displayName: '   ' },
    { displayName: 'x'.repeat(101) },
    { role: 'Project Manager' },
    { role: 'Org Manager' },
  ])('answers 400 to %o', async (body) => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);

    const res = await edit(accessUser.id, body);

    expect(res.status).toBe(400);
  });

  it('lists a Project-Level User by name, with status', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId, {
      displayName: 'Listed name',
    });
    await callRoute(REVOKE_ROUTE, world.ownProjectId, accessUser.id);

    const res = await server.request(`/projects/${world.ownProjectId}/users`);

    expect(res.status).toBe(200);
    const users = (await res.json()) as { userId: number }[];
    expect(users.find((u) => u.userId === accessUser.id)).toMatchObject({
      userId: accessUser.id,
      displayName: 'Listed name',
      status: 'inactive',
      roleName: ROLES.PROJECT_TRANSLATOR,
    });
  });
});
