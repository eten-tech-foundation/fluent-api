import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import {
  authUserIdOf,
  cookiesFrom,
  makeAccessUser,
  nextAddress,
  seedAccessUsersWorld,
  sessionsOf,
  tokenOf,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import { findByEmail } from '@/domains/users/users.repository';
import { auth } from '@/lib/auth';
import { generateAccessLinkToken } from '@/lib/services/auth/access-link-token';
import { err, ErrorCode } from '@/lib/types';
import { server } from '@/server/server';
import '@/domains/projects/projects.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// The real BetterAuth runs here, against the test database: the cookies a browser sends
// and the sessions behind them are the production code.
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
// The real query, which one test makes fail once.
vi.mock('@/domains/users/users.repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/domains/users/users.repository')>();
  return { ...actual, findByEmail: vi.fn(actual.findByEmail) };
});

const PASSWORD = 'a password for the test';

interface EmailUser {
  email: string;
  authUserId: string;
}

/** The headers that carry a session: the cookies of a browser, or a bearer token. */
type SessionHeaders = Record<string, string>;

let world: AccessUsersWorld;
let link: { token: string; authUserId: string };

function signIn(path: 'access-link' | 'email', body: object, session: SessionHeaders = {}) {
  return server.request(`/api/auth/sign-in/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextAddress(), ...session },
    body: JSON.stringify(body),
  });
}

/** Opens the link of Yohana M where this session is signed in. */
function openLink(session: SessionHeaders, body: { replaceSession?: boolean } = {}) {
  return signIn('access-link', { token: link.token, ...body }, session);
}

function openProject(session: SessionHeaders) {
  return server.request(`/projects/${world.ownProjectId}`, { headers: session });
}

async function newAccessUser(displayName: string) {
  const { id, accessLinkUrl } = await makeAccessUser(world, world.ownProjectId, { displayName });
  return { token: tokenOf(accessLinkUrl), authUserId: await authUserIdOf(database, id) };
}

async function givePassword({ authUserId }: EmailUser) {
  const { password } = await auth.$context;
  await database.insert(schema.authAccount).values({
    id: randomUUID(),
    accountId: authUserId,
    providerId: 'credential',
    userId: authUserId,
    password: await password.hash(PASSWORD),
  });
}

async function signInByEmail({ email }: EmailUser): Promise<Response> {
  const res = await signIn('email', { email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res;
}

describe('opening an Access Link while someone is signed in', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);
    world = await seedAccessUsersWorld(database);

    // Someone who accepts an invitation gets no name in BetterAuth.
    await database
      .update(schema.authUser)
      .set({ name: '' })
      .where(eq(schema.authUser.id, world.people.projectManager.authUserId));
    await givePassword(world.people.projectManager);

    link = await newAccessUser('Yohana M');
  }, 60_000);

  // Every test starts with nobody signed in.
  beforeEach(async () => {
    await database.delete(schema.authSession);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await client.close();
  });

  async function managerInBrowser(): Promise<SessionHeaders> {
    return { cookie: cookiesFrom(await signInByEmail(world.people.projectManager)) };
  }

  async function managerInApp(): Promise<SessionHeaders> {
    const token = (await signInByEmail(world.people.projectManager)).headers.get('set-auth-token');
    return { Authorization: `Bearer ${decodeURIComponent(token ?? '')}` };
  }

  async function accessUserInBrowser(): Promise<SessionHeaders> {
    const { token } = await newAccessUser('Shared tablet');
    return { cookie: cookiesFrom(await signIn('access-link', { token })) };
  }

  it.each([
    ['a manager who came by invitation', 'project_manager', managerInBrowser],
    ['a manager who sends a bearer token', 'project_manager', managerInApp],
    ['another Project-Level User', 'Shared tablet', accessUserInBrowser],
  ])('asks before it replaces the session of %s', async (_label, name, signInFirst) => {
    const session = await signInFirst();

    const res = await openLink(session);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: 'OTHER_USER_SIGNED_IN',
      message: 'Another user is signed in',
      currentUser: { name },
      linkUser: { name: 'Yohana M' },
    });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessionsOf(database, link.authUserId)).toEqual([]);
    expect((await openProject(session)).status).toBe(200);
  });

  it('replaces the session once the person confirms', async () => {
    const res = await openLink(await managerInBrowser(), { replaceSession: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: { id: link.authUserId, name: 'Yohana M' } });
    const [session] = await sessionsOf(database, link.authUserId);
    const cookie = cookiesFrom(res);
    expect(cookie).toContain(`better-auth.session_token=${session.token}`);
    expect((await openProject({ cookie })).status).toBe(200);
  });

  it('signs the same user in again without asking', async () => {
    const cookie = cookiesFrom(await openLink({}));

    const res = await openLink({ cookie });

    expect(res.status).toBe(200);
    expect(await sessionsOf(database, link.authUserId)).toHaveLength(2);
  });

  it.each([
    [
      'has expired',
      () => database.update(schema.authSession).set({ expiresAt: new Date(Date.now() - 1000) }),
    ],
    ['was deleted', () => database.delete(schema.authSession)],
  ])('signs in without asking when the current session %s', async (_label, endSessions) => {
    const session = await managerInBrowser();
    await endSessions();

    const res = await openLink(session);

    expect(res.status).toBe(200);
    expect(await sessionsOf(database, link.authUserId)).toHaveLength(1);
  });

  it('signs in without asking when the session belongs to nobody in Fluent', async () => {
    const stranger = { email: 'stranger@example.com', authUserId: randomUUID() };
    await database
      .insert(schema.authUser)
      .values({ id: stranger.authUserId, name: 'Stranger', email: stranger.email });
    await givePassword(stranger);

    const res = await openLink({ cookie: cookiesFrom(await signInByEmail(stranger)) });

    expect(res.status).toBe(200);
    expect(await sessionsOf(database, link.authUserId)).toHaveLength(1);
  });

  it('refuses an invalid link and keeps the current session', async () => {
    const session = await managerInBrowser();

    const res = await signIn('access-link', { token: generateAccessLinkToken() }, session);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      code: 'INVALID_ACCESS_LINK',
      message: 'Invalid access link',
    });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect((await openProject(session)).status).toBe(200);
  });

  it.each([
    [
      'the current session',
      async () => {
        const { internalAdapter } = await auth.$context;
        vi.spyOn(internalAdapter, 'findSession').mockRejectedValueOnce(new Error('no connection'));
      },
    ],
    [
      'the name of the current user',
      async () => {
        vi.mocked(findByEmail).mockResolvedValueOnce(err(ErrorCode.INTERNAL_ERROR));
      },
    ],
  ])('changes nothing when %s cannot be read', async (_label, breakNextRead) => {
    const session = await managerInBrowser();
    await breakNextRead();

    const res = await openLink(session);

    expect(res.status).toBe(500);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessionsOf(database, link.authUserId)).toEqual([]);
  });
});
