import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AccessUsersWorld } from '@/domains/projects/access-users/access-users.test-fixtures';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import {
  regenerateAccessLink,
  revokeAccessUser,
} from '@/domains/projects/access-users/access-users.service';
import {
  authUserIdOf,
  makeAccessUser,
  nextAddress,
  seedAccessUsersWorld,
  sessionsOf,
  tokenOf,
} from '@/domains/projects/access-users/access-users.test-fixtures';
import env from '@/env';
import { auth } from '@/lib/auth';
import { server } from '@/server/server';
import '@/domains/projects/projects.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// The real BetterAuth runs here, against the test database: the hook that lengthens a mobile
// session and the bearer tokens are the production code.
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

// What fluent-mobile sends with a sign-in.
const MOBILE_HEADERS = { 'x-client-type': 'mobile', 'User-Agent': 'fluent-mobile' };
const MOBILE_SESSION_SECONDS = 60 * 24 * 60 * 60;
const PASSWORD = 'a password for the test';

let world: AccessUsersWorld;

function signIn(
  path: 'access-link' | 'email',
  body: Record<string, string>,
  clientHeaders: Record<string, string> = MOBILE_HEADERS
) {
  return server.request(`/api/auth/sign-in/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': nextAddress(),
      ...clientHeaders,
    },
    body: JSON.stringify(body),
  });
}

/** The session token comes twice, in a header and in the body, and a client may use either. */
async function tokensFrom(res: Response): Promise<string[]> {
  const body = (await res.json()) as { token: string };
  return [decodeURIComponent(res.headers.get('set-auth-token') ?? ''), body.token];
}

function openProject(token: string) {
  return server.request(`/projects/${world.ownProjectId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function newAccessUser() {
  const { id, accessLinkUrl } = await makeAccessUser(world, world.ownProjectId);
  return {
    linkToken: tokenOf(accessLinkUrl),
    authUserId: await authUserIdOf(database, id),
    asManager: {
      projectId: world.ownProjectId,
      targetUserId: id,
      actorUserId: world.people.projectManager.id,
      request: { ipAddress: null, userAgent: null },
    },
  };
}

function expectLifetime(expiresAt: Date, seconds: number) {
  const secondsLeft = (expiresAt.getTime() - Date.now()) / 1000;
  expect(secondsLeft).toBeGreaterThan(seconds - 60);
  expect(secondsLeft).toBeLessThanOrEqual(seconds);
}

describe('signing in from the mobile app', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);
    world = await seedAccessUsersWorld(database);
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  async function withAccessLink() {
    const { linkToken, authUserId } = await newAccessUser();
    return { authUserId, res: await signIn('access-link', { token: linkToken }) };
  }

  async function withPassword() {
    const { email, authUserId } = world.people.translator;
    const { password } = await auth.$context;
    await database.insert(schema.authAccount).values({
      id: randomUUID(),
      accountId: authUserId,
      providerId: 'credential',
      userId: authUserId,
      password: await password.hash(PASSWORD),
    });
    return { authUserId, res: await signIn('email', { email, password: PASSWORD }) };
  }

  it.each([
    ['an Access Link', withAccessLink],
    ['an email and password', withPassword],
  ])('gives a bearer token and a 60-day mobile session for %s', async (_label, signInFromApp) => {
    const { authUserId, res } = await signInFromApp();

    expect(res.status).toBe(200);
    for (const token of await tokensFrom(res)) {
      expect((await openProject(token)).status).toBe(200);
    }
    const sessions = await sessionsOf(database, authUserId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].isMobile).toBe(true);
    expectLifetime(sessions[0].expiresAt, MOBILE_SESSION_SECONDS);
  });

  it.each([
    ['neither mobile header', {}],
    ['only x-client-type', { 'x-client-type': 'mobile' }],
    ['only the user agent', { 'User-Agent': 'fluent-mobile' }],
  ])('keeps the web session for an Access Link request with %s', async (_label, clientHeaders) => {
    const { linkToken, authUserId } = await newAccessUser();

    const res = await signIn('access-link', { token: linkToken }, clientHeaders);

    expect(res.status).toBe(200);
    const sessions = await sessionsOf(database, authUserId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].isMobile).toBe(false);
    expectLifetime(sessions[0].expiresAt, env.BETTER_AUTH_SESSION_EXPIRY_SECONDS);
  });

  it.each([
    ['regenerates the link', regenerateAccessLink],
    ['revokes the user', revokeAccessUser],
  ])('ends the mobile session when a manager %s', async (_label, change) => {
    const { linkToken, authUserId, asManager } = await newAccessUser();
    const tokens = await tokensFrom(await signIn('access-link', { token: linkToken }));
    expect(await sessionsOf(database, authUserId)).toMatchObject([{ isMobile: true }]);
    for (const token of tokens) {
      expect((await openProject(token)).status).toBe(200);
    }

    expect((await change(asManager)).ok).toBe(true);

    for (const token of tokens) {
      const res = await openProject(token);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ message: 'Invalid or revoked session token' });
    }
    expect(await sessionsOf(database, authUserId)).toEqual([]);
  });
});
