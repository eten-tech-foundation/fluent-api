import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import {
  activeLinkOf,
  CLIENT_HEADERS,
  makeAccessUser,
  projectRoleOf,
  seedAccessUsersWorld,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import { ROLES } from '@/lib/roles';
import { ErrorMessages } from '@/lib/types';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';
import '@/domains/organizations/users/org-users.route';
import '@/domains/projects/access-users/access-users.route';
import '@/domains/projects/users/project-users.route';
import '@/domains/users/users.route';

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

describe('removing a Project-Level User', () => {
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

  function remove(path: string) {
    return server.request(path, { method: 'DELETE', headers: CLIENT_HEADERS });
  }

  async function orgRolesOf(userId: number) {
    const rows = await database
      .select({ role: schema.roles.name })
      .from(schema.user_roles)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.user_roles.roleId))
      .where(and(eq(schema.user_roles.userId, userId), eq(schema.user_roles.orgId, world.orgId)));
    return rows.map((row) => row.role).sort();
  }

  it('refuses to remove a Project-Level User from the project', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);

    const res = await remove(`/projects/${world.ownProjectId}/users/${accessUser.id}`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: ErrorMessages.ACCESS_USER_NOT_REMOVABLE });
    expect(await projectRoleOf(database, accessUser.id, world.ownProjectId)).toEqual([
      ROLES.PROJECT_TRANSLATOR,
    ]);
  });

  it('answers 404 for a Project-Level User of another project, as for an unknown id', async () => {
    const sibling = await makeAccessUser(world, world.siblingProjectId);

    const ofSibling = await remove(`/projects/${world.ownProjectId}/users/${sibling.id}`);
    const unknown = await remove(`/projects/${world.ownProjectId}/users/999999`);

    for (const res of [ofSibling, unknown]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'User not found in project' });
    }
    expect(await projectRoleOf(database, sibling.id, world.siblingProjectId)).toEqual([
      ROLES.PROJECT_TRANSLATOR,
    ]);
  });

  it('refuses to remove a Project-Level User from the organization', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    signInAs(world.people.orgManager);

    const res = await remove(`/organizations/${world.orgId}/users/${accessUser.id}`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: ErrorMessages.ACCESS_USER_NOT_REMOVABLE });
    expect(await orgRolesOf(accessUser.id)).toEqual(
      [ROLES.ORG_MEMBER, ROLES.PROJECT_TRANSLATOR].sort()
    );
  });

  it('refuses to delete a Project-Level User', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    signInAs(world.people.superAdmin);

    const res = await remove(`/users/${accessUser.id}`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: ErrorMessages.ACCESS_USER_NOT_REMOVABLE });
    const rows = await database
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, accessUser.id));
    expect(rows).toEqual([{ id: accessUser.id }]);
    expect(await activeLinkOf(database, accessUser.id)).toBeDefined();
  });
});
