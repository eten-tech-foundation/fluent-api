import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import {
  activeLinkOf,
  auditRows,
  authUserIdOf,
  callRoute,
  CLIENT_HEADERS,
  makeAccessUser,
  makeStandardMember,
  RESTORE_ROUTE,
  REVOKE_ROUTE,
  seedAccessUsersWorld,
  sessionsOf,
  signInAsAccessUser,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import { ErrorMessages } from '@/lib/types';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';
import '@/domains/projects/access-users/access-users.route';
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

describe('PATCH /users/{id} and Project-Level Users', () => {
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

  const LOCKED = { message: ErrorMessages.ACCESS_USER_FIELDS_LOCKED };
  const NEW_EMAIL = { email: 'new.address@example.com' };

  const update = (userId: number, body: object) =>
    server.request(`/users/${userId}`, {
      method: 'PATCH',
      headers: CLIENT_HEADERS,
      body: JSON.stringify(body),
    });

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

  it.each(['orgManager', 'superAdmin'] as const)('refuses an email change by %s', async (role) => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    signInAs(world.people[role]);

    await expectRefused(accessUser.id, NEW_EMAIL);
  });

  it('refuses an email change by the user', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    await signInAsAccessUser(database, accessUser.id);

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

  it('leaves the status to revoke and restore', async () => {
    const accessUser = await makeAccessUser(world, world.ownProjectId);
    const authUserId = await authUserIdOf(database, accessUser.id);
    const manage = (route: typeof REVOKE_ROUTE) =>
      callRoute(route, world.ownProjectId, accessUser.id);

    await signInAsAccessUser(database, accessUser.id);
    await expectRefused(accessUser.id, { status: 'inactive' });

    signInAs(world.people.orgManager);
    expect((await manage(REVOKE_ROUTE)).status).toBe(204);
    expect(await sessionsOf(database, authUserId)).toEqual([]);
    await expectRefused(accessUser.id, { status: 'verified' });
    expect(await activeLinkOf(database, accessUser.id)).toBeUndefined();

    expect((await manage(RESTORE_ROUTE)).status).toBe(200);
    const [restored] = await auditRows(database, 'access_link.restored');
    expect(restored.metadata).toMatchObject({ targetUserId: accessUser.id });
  });

  it('leaves the name to the manager, so no two of the project share one', async () => {
    await makeAccessUser(world, world.ownProjectId, { displayName: 'Shared Name' });
    const accessUser = await makeAccessUser(world, world.ownProjectId);

    await signInAsAccessUser(database, accessUser.id);
    await expectRefused(accessUser.id, { firstName: 'SHARED name' });

    signInAs(world.people.orgManager);
    await expectRefused(accessUser.id, { firstName: 'SHARED name' });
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
    await signInAsAccessUser(database, accessUser.id);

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
