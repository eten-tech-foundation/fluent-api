import { and, count, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AccessUserRole } from '@/domains/projects/access-users/access-users.types';

import * as schema from '@/db/schema';
import { seedRbac } from '@/db/seeds/rbac';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import {
  createAccessUser,
  regenerateAccessLink,
  restoreAccessUser,
  revokeAccessUser,
} from '@/domains/projects/access-users/access-users.service';
import { withoutTable } from '@/domains/projects/access-users/access-users.test-fixtures';
import env from '@/env';
import { auth } from '@/lib/auth';
import { ROLES } from '@/lib/roles';
import {
  generateAccessLinkToken,
  hashAccessLinkToken,
} from '@/lib/services/auth/access-link-token';
import { server } from '@/server/server';
import '@/domains/projects/projects.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// The real BetterAuth runs here, against the test database: sign-in, the session cookie,
// its rate limiter and its audit hooks are all the production code.
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

interface AccessUser {
  userId: number;
  authUserId: string;
  email: string;
  token: string;
}

const INVALID_LINK = { code: 'INVALID_ACCESS_LINK', message: 'Invalid access link' };

let ownProjectId: number;
let siblingProjectId: number;
let managerId: number;

// BetterAuth limits sign-in attempts per address, so each request gets its own unless a
// test is about that limit.
let lastAddress = 0;
function nextAddress(): string {
  lastAddress += 1;
  return `203.0.113.${lastAddress}`;
}

function signIn(token: string, address = nextAddress()) {
  return server.request('/api/auth/sign-in/access-link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': address },
    body: JSON.stringify({ token }),
  });
}

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

async function newAccessUser(displayName: string, role: AccessUserRole): Promise<AccessUser> {
  const result = await createAccessUser({
    projectId: ownProjectId,
    displayName,
    role,
    actorUserId: managerId,
    request: { ipAddress: null, userAgent: null },
  });
  if (!result.ok) throw new Error(`Could not create the Project-Level User: ${result.error.code}`);

  const [row] = await database
    .select({ authUserId: schema.users.authUserId })
    .from(schema.users)
    .where(eq(schema.users.id, result.data.user.id));
  return {
    userId: result.data.user.id,
    authUserId: row.authUserId!,
    email: result.data.user.email,
    token: result.data.accessLinkUrl.slice(result.data.accessLinkUrl.lastIndexOf('/') + 1),
  };
}

async function sessionsOf(authUserId: string) {
  return database
    .select()
    .from(schema.authSession)
    .where(eq(schema.authSession.userId, authUserId));
}

async function countSessions(): Promise<number> {
  const [row] = await database.select({ total: count() }).from(schema.authSession);
  return row.total;
}

describe('POST /api/auth/sign-in/access-link', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);

    const [org] = await database.insert(schema.organizations).values({ name: 'Org' }).returning();
    const [lang] = await database
      .insert(schema.languages)
      .values({ langName: 'English', langCodeIso6393: 'eng' })
      .returning();
    await database.insert(schema.roles).values(Object.values(ROLES).map((name) => ({ name })));
    await seedRbac();

    const [ownProject, siblingProject] = await database
      .insert(schema.projects)
      .values([
        {
          name: 'Own project',
          organization: org.id,
          sourceLanguage: lang.id,
          targetLanguage: lang.id,
        },
        {
          name: 'Sibling project',
          organization: org.id,
          sourceLanguage: lang.id,
          targetLanguage: lang.id,
        },
      ])
      .returning();
    ownProjectId = ownProject.id;
    siblingProjectId = siblingProject.id;

    const managerAuthId = randomUUID();
    await database
      .insert(schema.authUser)
      .values({ id: managerAuthId, name: 'manager', email: 'manager@example.com' });
    const [manager] = await database
      .insert(schema.users)
      .values({
        username: 'manager',
        email: 'manager@example.com',
        authUserId: managerAuthId,
        status: 'verified',
      })
      .returning();
    managerId = manager.id;
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  it('opens an ordinary web session for the Project-Level User', async () => {
    const accessUser = await newAccessUser('Yohana M', ROLES.PROJECT_TRANSLATOR);

    const res = await signIn(accessUser.token);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      redirect: false,
      token: expect.any(String),
      user: { id: accessUser.authUserId, email: accessUser.email, name: 'Yohana M' },
    });
    expect(cookiesFrom(res)).toContain('better-auth.session_token=');

    const sessions = await sessionsOf(accessUser.authUserId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].token).toBe(body.token);
    const lifetimeMs = sessions[0].expiresAt.getTime() - Date.now();
    expect(lifetimeMs).toBeGreaterThan((env.BETTER_AUTH_SESSION_EXPIRY_SECONDS - 60) * 1000);
    expect(lifetimeMs).toBeLessThanOrEqual(env.BETTER_AUTH_SESSION_EXPIRY_SECONDS * 1000);

    const events = await database
      .select()
      .from(schema.authAuditLog)
      .where(
        and(
          eq(schema.authAuditLog.event, 'session.created'),
          eq(schema.authAuditLog.userId, accessUser.authUserId)
        )
      );
    expect(events).toHaveLength(1);
  });

  it('lets the session act with its role in its own project only', async () => {
    const accessUser = await newAccessUser('Musa', ROLES.PROJECT_TRANSLATOR);
    const cookie = cookiesFrom(await signIn(accessUser.token));

    const ownProject = await server.request(`/projects/${ownProjectId}`, { headers: { cookie } });
    const siblingProject = await server.request(`/projects/${siblingProjectId}`, {
      headers: { cookie },
    });
    const rename = await server.request(`/projects/${ownProjectId}`, {
      method: 'PATCH',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed by a translator' }),
    });

    expect(ownProject.status).toBe(200);
    expect(siblingProject.status).toBe(404);
    expect(rename.status).toBe(403);
  });

  describe('a session whose rows are deleted', () => {
    it('stops the session cookie on its next request', async () => {
      const accessUser = await newAccessUser('Cookie session', ROLES.PROJECT_TRANSLATOR);
      const cookie = cookiesFrom(await signIn(accessUser.token));
      const before = await server.request(`/projects/${ownProjectId}`, { headers: { cookie } });
      expect(before.status).toBe(200);

      await database
        .delete(schema.authSession)
        .where(eq(schema.authSession.userId, accessUser.authUserId));

      const after = await server.request(`/projects/${ownProjectId}`, { headers: { cookie } });
      expect(after.status).toBe(401);
    });

    it('stops the bearer token on its next request', async () => {
      const accessUser = await newAccessUser('Bearer session', ROLES.PROJECT_TRANSLATOR);
      const body = await (await signIn(accessUser.token)).json();
      const headers = { Authorization: `Bearer ${body.token}` };
      const before = await server.request(`/projects/${ownProjectId}`, { headers });
      expect(before.status).toBe(200);

      await database
        .delete(schema.authSession)
        .where(eq(schema.authSession.userId, accessUser.authUserId));

      const after = await server.request(`/projects/${ownProjectId}`, { headers });
      expect(after.status).toBe(401);
    });
  });

  describe('a link that does not sign in', () => {
    let revoked: AccessUser;
    let deactivated: AccessUser;
    let standardUserToken: string;

    beforeAll(async () => {
      // The API never makes a link for a standard user; this one stands for a bad row.
      standardUserToken = generateAccessLinkToken();
      await database.insert(schema.access_links).values({
        userId: managerId,
        tokenCiphertext: 'not read at sign-in',
        tokenLookupHash: hashAccessLinkToken(standardUserToken, env.BETTER_AUTH_SECRET),
        createdBy: managerId,
      });

      revoked = await newAccessUser('Revoked link', ROLES.PROJECT_TRANSLATOR);
      await database
        .update(schema.access_links)
        .set({ revokedAt: new Date() })
        .where(eq(schema.access_links.userId, revoked.userId));

      deactivated = await newAccessUser('Deactivated user', ROLES.PROJECT_OBSERVER);
      await database
        .update(schema.users)
        .set({ status: 'inactive' })
        .where(eq(schema.users.id, deactivated.userId));
    });

    it.each([
      ['an unknown token', () => generateAccessLinkToken()],
      ['a malformed token', () => 'not-a-token'],
      ['an empty token', () => ''],
      ['a revoked link', () => revoked.token],
      ['the link of a deactivated user', () => deactivated.token],
      ['a link that points at a standard user', () => standardUserToken],
    ])('answers %s with the same 401 and no session', async (_label, token) => {
      const sessionsBefore = await countSessions();

      const res = await signIn(token());

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(INVALID_LINK);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await countSessions()).toBe(sessionsBefore);
    });
  });

  describe('a link that a manager changes while it is being opened', () => {
    // Runs `change` after the link was checked and before the session is stored.
    async function signInDuring(token: string, change: () => Promise<void>) {
      const { internalAdapter } = await auth.$context;
      const { createSession } = internalAdapter;
      const spy = vi
        .spyOn(internalAdapter, 'createSession')
        .mockImplementationOnce(async (...args) => {
          await change();
          return createSession(...args);
        });
      try {
        return await signIn(token);
      } finally {
        spy.mockRestore();
      }
    }

    it.each([
      ['replaces the link', [regenerateAccessLink]],
      ['revokes the user', [revokeAccessUser]],
      ['revokes and restores the user', [revokeAccessUser, restoreAccessUser]],
    ])('answers 401 and keeps no session when the manager %s', async (label, actions) => {
      const accessUser = await newAccessUser(`Manager ${label}`, ROLES.PROJECT_TRANSLATOR);

      const res = await signInDuring(accessUser.token, async () => {
        for (const action of actions) {
          const done = await action({
            projectId: ownProjectId,
            targetUserId: accessUser.userId,
            actorUserId: managerId,
            request: { ipAddress: null, userAgent: null },
          });
          expect(done.ok).toBe(true);
        }
      });

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(INVALID_LINK);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await sessionsOf(accessUser.authUserId)).toEqual([]);
    });

    it('answers 500 and keeps no session when the link cannot be checked again', async () => {
      const accessUser = await newAccessUser('Second lookup failure', ROLES.PROJECT_TRANSLATOR);

      const res = await signInDuring(accessUser.token, async () => {
        await client.exec('ALTER TABLE access_links RENAME TO access_links_hidden');
      }).finally(() => client.exec('ALTER TABLE access_links_hidden RENAME TO access_links'));

      expect(res.status).toBe(500);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await sessionsOf(accessUser.authUserId)).toEqual([]);
    });

    // PGlite has a single connection, so no test here can wait on a manager's open transaction.
    // Postgres notes a row lock in xmax, which shows that the check takes one.
    it('locks the row of the link when it checks the link', async () => {
      const accessUser = await newAccessUser('Locked link', ROLES.PROJECT_TRANSLATOR);
      const lockOnLink = async () => {
        const { rows } = await client.query<{ xmax: string }>(
          'SELECT xmax::text FROM access_links WHERE user_id = $1',
          [accessUser.userId]
        );
        return rows[0].xmax;
      };
      expect(await lockOnLink()).toBe('0');

      await signIn(accessUser.token);

      expect(await lockOnLink()).not.toBe('0');
    });
  });

  it('answers 500 and opens no session when the link cannot be looked up', async () => {
    const accessUser = await newAccessUser('Lookup failure', ROLES.PROJECT_TRANSLATOR);

    const res = await withoutTable(client, 'access_links', async () => signIn(accessUser.token));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessionsOf(accessUser.authUserId)).toEqual([]);
  });

  it('limits attempts from one address like the other sign-in routes', async () => {
    const accessUser = await newAccessUser('Rate limited', ROLES.PROJECT_TRANSLATOR);
    const address = nextAddress();

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await signIn(generateAccessLinkToken(), address)).status).toBe(401);
    }
    const blocked = await signIn(accessUser.token, address);

    expect(blocked.status).toBe(429);
    expect(await sessionsOf(accessUser.authUserId)).toEqual([]);
  });
});
