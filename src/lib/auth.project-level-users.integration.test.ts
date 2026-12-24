import { eq } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import { withoutTable } from '@/domains/projects/access-users/access-users.test-fixtures';
import env from '@/env';
import { logger } from '@/lib/logger';
import { sendEmail } from '@/lib/services/notifications/mailgun.service';
import { server } from '@/server/server';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

// The real BetterAuth runs here, on the test database. The mail service and the logger are replaced.
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/services/notifications/mailgun.service', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

interface Person {
  id: number;
  authUserId: string;
  email: string;
}

const NO_PASSWORD = 'A Project-Level User has no password';

let personSequence = 0;

async function newPerson(kind: (typeof schema.users.$inferSelect)['kind']): Promise<Person> {
  personSequence += 1;
  const username = `person_${personSequence}`;
  const email = `${username}@example.com`;
  const authUserId = randomUUID();
  await database.insert(schema.authUser).values({ id: authUserId, name: username, email });
  const [row] = await database
    .insert(schema.users)
    .values({ username, email, authUserId, kind, status: 'invited' })
    .returning();
  return { id: row.id, authUserId, email };
}

const newStandardUser = () => newPerson(schema.USER_KINDS.STANDARD);
const newProjectLevelUser = () => newPerson(schema.USER_KINDS.PROJECT_LEVEL);

async function bearerOf(person: Pick<Person, 'authUserId'>): Promise<Record<string, string>> {
  const token = randomUUID();
  await database.insert(schema.authSession).values({
    id: randomUUID(),
    token,
    userId: person.authUserId,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return { Authorization: `Bearer ${token}` };
}

// BetterAuth limits attempts per address, so each request gets its own.
let lastAddress = 0;

function requestHeaders(extra: Record<string, string>): Record<string, string> {
  lastAddress += 1;
  return { Origin: env.FRONTEND_URL, 'X-Forwarded-For': `203.0.113.${lastAddress}`, ...extra };
}

function get(path: string, headers: Record<string, string> = {}) {
  return server.request(path, { headers: requestHeaders(headers) });
}

function post(path: string, body: object, headers: Record<string, string> = {}) {
  return server.request(path, {
    method: 'POST',
    headers: requestHeaders({ 'Content-Type': 'application/json', ...headers }),
    body: JSON.stringify(body),
  });
}

const forgetPassword = (email: string) => post('/api/auth/forget-password', { email });
const sendMagicLink = (email: string) => post('/api/auth/sign-in/magic-link', { email });
const sendTwoFactorCode = async (person: Person) =>
  post('/api/auth/two-factor/send-otp', {}, await bearerOf(person));
const setPassword = async (person: Pick<Person, 'authUserId'>) =>
  post('/api/auth/password/set', { newPassword: newPassword() }, await bearerOf(person));

function newPassword(): string {
  return randomBytes(24).toString('base64url');
}

async function resetPassword(person: Person) {
  const token = randomUUID();
  await database.insert(schema.authVerification).values({
    id: randomUUID(),
    identifier: `reset-password:${token}`,
    value: person.authUserId,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return post('/api/auth/reset-password', { newPassword: newPassword(), token });
}

function accountsOf(person: Pick<Person, 'authUserId'>) {
  return database
    .select()
    .from(schema.authAccount)
    .where(eq(schema.authAccount.userId, person.authUserId));
}

async function userRowOf(person: Person) {
  const [row] = await database.select().from(schema.users).where(eq(schema.users.id, person.id));
  return row;
}

async function authUserRowOf(person: Person) {
  const [row] = await database
    .select()
    .from(schema.authUser)
    .where(eq(schema.authUser.id, person.authUserId));
  return row;
}

function expectOneEmailTo(email: string) {
  expect(sendEmail).toHaveBeenCalledTimes(1);
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
}

beforeAll(async () => {
  await createTestSchema(client, schema);
}, 60_000);

beforeEach(() => {
  vi.mocked(sendEmail).mockClear();
  vi.mocked(logger.warn).mockClear();
});

afterAll(async () => {
  await client.close();
});

describe('emails', () => {
  it('sends the reset link to a standard user', async () => {
    const person = await newStandardUser();

    const res = await forgetPassword(person.email);

    expect(res.status).toBe(200);
    expectOneEmailTo(person.email);
  });

  it('sends a Project-Level User no reset link, and answers as for an unknown address', async () => {
    const person = await newProjectLevelUser();

    const answers = [];
    for (const email of [person.email, person.email.toUpperCase(), 'nobody@example.com']) {
      const res = await forgetPassword(email);
      answers.push({ status: res.status, body: await res.json() });
    }

    const [own, uppercase, unknown] = answers;
    expect(unknown.status).toBe(200);
    expect(own).toEqual(unknown);
    expect(uppercase).toEqual(unknown);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      { userId: person.id },
      'Email not sent to a Project-Level User'
    );
  });

  it('sends the two-factor code to a standard user', async () => {
    const person = await newStandardUser();

    const res = await sendTwoFactorCode(person);

    expect(res.status).toBe(200);
    expectOneEmailTo(person.email);
  });

  it('sends a Project-Level User no two-factor code', async () => {
    const person = await newProjectLevelUser();

    const res = await sendTwoFactorCode(person);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: true });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends the magic link to a standard user and to an address nobody has yet', async () => {
    const person = await newStandardUser();

    for (const email of [person.email, 'invitee@example.com']) {
      vi.mocked(sendEmail).mockClear();

      const res = await sendMagicLink(email);

      expect(res.status).toBe(200);
      expectOneEmailTo(email);
    }
  });

  it('sends a Project-Level User no magic link', async () => {
    const person = await newProjectLevelUser();

    for (const email of [person.email, person.email.toUpperCase()]) {
      const res = await sendMagicLink(email);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: true });
    }
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends nothing when the user cannot be looked up', async () => {
    const person = await newStandardUser();

    const responses = await withoutTable(client, 'users', async () => [
      await forgetPassword(person.email),
      await sendTwoFactorCode(person),
      await sendMagicLink(person.email),
    ]);

    expect(responses.map((res) => res.status)).toEqual([200, 200, 200]);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('passwords', () => {
  it('lets a standard user set and reset one', async () => {
    const setter = await newStandardUser();
    const resetter = await newStandardUser();

    const set = await setPassword(setter);
    const reset = await resetPassword(resetter);

    expect(set.status).toBe(200);
    expect(reset.status).toBe(200);
    expect(await accountsOf(setter)).toHaveLength(1);
    expect(await accountsOf(resetter)).toHaveLength(1);
  });

  it('lets an account with no row in users set one', async () => {
    const account = { authUserId: randomUUID() };
    await database
      .insert(schema.authUser)
      .values({ id: account.authUserId, name: 'no_row', email: 'no_row@example.com' });

    const res = await setPassword(account);

    expect(res.status).toBe(200);
    expect(await accountsOf(account)).toHaveLength(1);
  });

  it('refuses to set one for a Project-Level User', async () => {
    const person = await newProjectLevelUser();
    const before = await userRowOf(person);

    const res = await setPassword(person);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: NO_PASSWORD });
    expect(await accountsOf(person)).toEqual([]);
    expect(await userRowOf(person)).toEqual(before);
  });

  it('refuses to reset one for a Project-Level User', async () => {
    const person = await newProjectLevelUser();
    const before = await userRowOf(person);

    const res = await resetPassword(person);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: 'ACCESS_USER_HAS_NO_PASSWORD',
      message: NO_PASSWORD,
    });
    expect(await accountsOf(person)).toEqual([]);
    expect(await userRowOf(person)).toEqual(before);
  });

  it('answers 500 and stores none when the user cannot be looked up', async () => {
    const person = await newStandardUser();

    const res = await withoutTable(client, 'users', async () => resetPassword(person));

    expect(res.status).toBe(500);
    expect(await accountsOf(person)).toEqual([]);
  });
});

it('refuses to change the email of a Project-Level User', async () => {
  const projectLevelUser = await newProjectLevelUser();
  const standardUser = await newStandardUser();

  for (const person of [projectLevelUser, standardUser]) {
    const headers = await bearerOf(person);
    const email = `changed_${person.email}`;

    const changeEmail = await post('/api/auth/change-email', { newEmail: email }, headers);
    const updateUser = await post('/api/auth/update-user', { email }, headers);

    expect(changeEmail.status).toBe(400);
    expect(updateUser.status).toBe(404);
    expect((await authUserRowOf(person)).email).toBe(person.email);
    expect((await userRowOf(person)).email).toBe(person.email);
  }
});

it('serves neither the session list nor the profile update of BetterAuth', async () => {
  const projectLevelUser = await newProjectLevelUser();
  const standardUser = await newStandardUser();

  for (const person of [projectLevelUser, standardUser]) {
    const headers = await bearerOf(person);
    const { name } = await authUserRowOf(person);

    const listSessions = await get('/api/auth/list-sessions', headers);
    const updateUser = await post('/api/auth/update-user', { name: 'Another Name' }, headers);

    expect(listSessions.status).toBe(404);
    expect(updateUser.status).toBe(404);
    expect((await authUserRowOf(person)).name).toBe(name);
  }
});
