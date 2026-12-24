import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CreateUserInput } from '@/domains/users/users.types';

import * as schema from '@/db/schema';
import { seedRbac } from '@/db/seeds/rbac';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import { auth } from '@/lib/auth';
import { ROLES } from '@/lib/roles';
import { err, ErrorCode, ErrorMessages } from '@/lib/types';
import { server } from '@/server/server';
import { signInAs } from '@/test/utils/session';
import '@/domains/users/users.route';

import { CURRENT_TERMS_VERSION } from './terms-acceptance.constants';
import { acceptTerms } from './terms-acceptance.service';
import './terms-acceptance.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// Only the session lookup and the logger are replaced. Users and grants come from real queries.
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn() }, handler: vi.fn() },
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const FIRST_DATE = new Date('2026-02-03T04:05:06.789Z');
const OLDER = {
  termsVersion: '2025-06-01',
  termsAcceptedAt: new Date('2025-06-02T08:00:00.000Z'),
};

/** A person with the session that `signInAs` signs them in with. */
async function insertPerson(username: string, values: Partial<CreateUserInput> = {}) {
  const authUserId = `auth-${username}`;
  const email = `${username}@example.com`;
  await database.insert(schema.authUser).values({ id: authUserId, name: username, email });
  await database.insert(schema.authSession).values({
    id: `session-${username}`,
    token: `token-${username}`,
    userId: authUserId,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  const [person] = await database
    .insert(schema.users)
    .values({ username, email, authUserId, status: 'verified', ...values })
    .returning();
  return person;
}

async function rowOf(userId: number) {
  const [row] = await database.select().from(schema.users).where(eq(schema.users.id, userId));
  return row;
}

function accept(body?: unknown) {
  return server.request('/users/me/terms-acceptance', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
}

beforeAll(async () => {
  await createTestSchema(client, schema);
  await database.insert(schema.roles).values(Object.values(ROLES).map((name) => ({ name })));
  await seedRbac();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await database.delete(schema.users);
  await database.delete(schema.authUser);
});

afterAll(async () => {
  await client.close();
});

describe('POST /users/me/terms-acceptance', () => {
  it.each(['standard', 'project_level'] as const)(
    'records the acceptance of a %s user',
    async (kind) => {
      const ana = await insertPerson('ana', { kind });
      const ben = await insertPerson('ben');
      signInAs(ana);
      const before = Date.now();

      const res = await accept({ termsVersion: CURRENT_TERMS_VERSION });

      expect(res.status).toBe(200);
      const { termsAcceptedAt, termsVersion } = await rowOf(ana.id);
      expect(termsVersion).toBe(CURRENT_TERMS_VERSION);
      expect(termsAcceptedAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(await res.json()).toEqual({
        termsAcceptedAt: termsAcceptedAt!.toISOString(),
        termsVersion: CURRENT_TERMS_VERSION,
      });
      expect(await rowOf(ben.id)).toEqual(ben);
    }
  );

  it('keeps the first date when the version is already stored', async () => {
    const ana = await insertPerson('ana', {
      termsVersion: CURRENT_TERMS_VERSION,
      termsAcceptedAt: FIRST_DATE,
    });
    signInAs(ana);

    const res = await accept({ termsVersion: CURRENT_TERMS_VERSION });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      termsAcceptedAt: FIRST_DATE.toISOString(),
      termsVersion: CURRENT_TERMS_VERSION,
    });
    expect(await rowOf(ana.id)).toEqual(ana);
  });

  it('writes once for two requests sent together, and both get its date', async () => {
    const ana = await insertPerson('ana');
    signInAs(ana);
    // Two writes in the same millisecond would have the same date, so the writes are counted.
    await client.exec(`
      CREATE TABLE user_writes (user_id integer NOT NULL);
      CREATE FUNCTION log_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO user_writes VALUES (NEW.id);
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER log_write AFTER UPDATE ON users
        FOR EACH ROW EXECUTE FUNCTION log_write();
    `);

    try {
      const responses = await Promise.all([
        accept({ termsVersion: CURRENT_TERMS_VERSION }),
        accept({ termsVersion: CURRENT_TERMS_VERSION }),
      ]);

      expect(responses.map((res) => res.status)).toEqual([200, 200]);
      const { rows } = await client.query('SELECT user_id FROM user_writes');
      expect(rows).toEqual([{ user_id: ana.id }]);
      const [first, second] = await Promise.all(responses.map((res) => res.json()));
      const { termsAcceptedAt } = await rowOf(ana.id);
      expect(first.termsAcceptedAt).toBe(termsAcceptedAt!.toISOString());
      expect(second).toEqual(first);
    } finally {
      await client.exec('DROP FUNCTION log_write CASCADE; DROP TABLE user_writes');
    }
  });

  it('replaces the acceptance of an older version', async () => {
    const ana = await insertPerson('ana', OLDER);
    signInAs(ana);

    const res = await accept({ termsVersion: CURRENT_TERMS_VERSION });

    expect(res.status).toBe(200);
    const { termsAcceptedAt, termsVersion } = await rowOf(ana.id);
    expect(termsVersion).toBe(CURRENT_TERMS_VERSION);
    expect(termsAcceptedAt!.getTime()).toBeGreaterThan(OLDER.termsAcceptedAt.getTime());
  });

  it.each([
    ['an older version, even the one that is stored', OLDER.termsVersion],
    ['an unknown version', 'not-a-version'],
  ])('refuses %s', async (_case, termsVersion) => {
    const ana = await insertPerson('ana', OLDER);
    signInAs(ana);

    const res = await accept({ termsVersion });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: ErrorMessages.TERMS_VERSION_NOT_CURRENT });
    expect(await rowOf(ana.id)).toEqual(ana);
  });

  it.each([
    ['no body', undefined],
    ['no version', {}],
    ['an empty version', { termsVersion: '' }],
    ['a version that is not text', { termsVersion: 1 }],
  ])('answers 400 to %s', async (_case, body) => {
    const ana = await insertPerson('ana');
    signInAs(ana);

    const res = await accept(body);

    expect(res.status).toBe(400);
    expect(await rowOf(ana.id)).toEqual(ana);
  });

  it('answers 401 without a session', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(null);

    const res = await accept({ termsVersion: CURRENT_TERMS_VERSION });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ message: 'User not authenticated' });
  });

  it('answers 403 to an inactive user', async () => {
    const ana = await insertPerson('ana', { status: 'inactive' });
    signInAs(ana);

    const res = await accept({ termsVersion: CURRENT_TERMS_VERSION });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'User account is inactive' });
    expect(await rowOf(ana.id)).toEqual(ana);
  });

  it('answers 500 when the write fails', async () => {
    const ana = await insertPerson('ana');
    signInAs(ana);
    await client.exec(`
      CREATE FUNCTION fail_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'simulated write failure';
      END;
      $$;
      CREATE TRIGGER fail_write BEFORE UPDATE ON users
        FOR EACH ROW EXECUTE FUNCTION fail_write();
    `);

    try {
      const res = await accept({ termsVersion: CURRENT_TERMS_VERSION });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ message: ErrorMessages.INTERNAL_ERROR });
      expect(await rowOf(ana.id)).toEqual(ana);
    } finally {
      await client.exec('DROP FUNCTION fail_write CASCADE');
    }
  });

  it('PATCH /users/{id} does not record it', async () => {
    const ana = await insertPerson('ana');
    signInAs(ana);

    const res = await server.request(`/users/${ana.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Ana',
        termsVersion: CURRENT_TERMS_VERSION,
        termsAcceptedAt: FIRST_DATE,
      }),
    });

    expect(res.status).toBe(200);
    expect(await rowOf(ana.id)).toMatchObject({
      firstName: 'Ana',
      termsVersion: null,
      termsAcceptedAt: null,
    });
  });
});

describe('GET /users/email/{email}', () => {
  let orgId: number;

  beforeAll(async () => {
    const [org] = await database.insert(schema.organizations).values({ name: 'Org' }).returning();
    orgId = org.id;
  });

  async function grant(userId: number, roleName: string) {
    const [role] = await database
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, roleName));
    await database.insert(schema.user_roles).values({ userId, orgId, roleId: role.id });
  }

  function getProfile(email: string) {
    return server.request(`/users/email/${encodeURIComponent(email)}`);
  }

  it('tells someone who never accepted which version is current', async () => {
    const ana = await insertPerson('ana');
    signInAs(ana);

    const res = await getProfile(ana.email);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      termsAcceptedAt: null,
      termsVersion: null,
      currentTermsVersion: CURRENT_TERMS_VERSION,
    });
  });

  it('shows the acceptance that was just recorded', async () => {
    const ana = await insertPerson('ana');
    signInAs(ana);
    const accepted = await (await accept({ termsVersion: CURRENT_TERMS_VERSION })).json();

    const res = await getProfile(ana.email.toUpperCase());

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ...accepted,
      currentTermsVersion: CURRENT_TERMS_VERSION,
    });
  });

  it('shows an older acceptance next to the current version', async () => {
    const ana = await insertPerson('ana', OLDER);
    signInAs(ana);

    const res = await getProfile(ana.email);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      termsAcceptedAt: OLDER.termsAcceptedAt.toISOString(),
      termsVersion: OLDER.termsVersion,
      currentTermsVersion: CURRENT_TERMS_VERSION,
    });
  });

  it("leaves the terms out of someone else's profile and out of the user list", async () => {
    const manager = await insertPerson('manager');
    const ana = await insertPerson('ana', {
      termsVersion: CURRENT_TERMS_VERSION,
      termsAcceptedAt: FIRST_DATE,
    });
    await grant(manager.id, ROLES.ORG_MANAGER);
    await grant(ana.id, ROLES.ORG_MEMBER);
    signInAs(manager);

    const profile = await getProfile(ana.email);
    const list = await server.request('/users');

    expect([profile.status, list.status]).toEqual([200, 200]);
    const users = [await profile.json(), ...(await list.json())];
    expect(users.map((user) => user.id).sort()).toEqual([manager.id, ana.id, ana.id].sort());
    for (const user of users) {
      expect(user).not.toHaveProperty('termsAcceptedAt');
      expect(user).not.toHaveProperty('termsVersion');
      expect(user).not.toHaveProperty('currentTermsVersion');
    }
  });

  it.each([
    ['someone the caller cannot see', 'outsider@example.com'],
    ['an unknown email', 'nobody@example.com'],
  ])('still answers 404 for %s', async (_case, email) => {
    const manager = await insertPerson('manager');
    await insertPerson('outsider');
    await grant(manager.id, ROLES.ORG_MANAGER);
    signInAs(manager);

    const res = await getProfile(email);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: 'User not found' });
  });
});

describe('acceptTerms', () => {
  it('reports a user that is gone', async () => {
    expect(await acceptTerms(999_999, CURRENT_TERMS_VERSION)).toEqual(
      err(ErrorCode.USER_NOT_FOUND)
    );
  });
});
