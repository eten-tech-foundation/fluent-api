import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import { logger } from '@/lib/logger';

import { auth } from './auth';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const timestamps = { createdAt: new Date(), updatedAt: new Date() };
const user = {
  id: 'auth-user',
  name: 'Musa',
  email: 'musa@example.com',
  emailVerified: false,
  ...timestamps,
};
const session = {
  id: 'session',
  userId: user.id,
  token: 'session-token',
  expiresAt: new Date(),
  ipAddress: '198.51.100.7',
  userAgent: 'vitest',
  ...timestamps,
};
const verification = {
  id: 'verification',
  identifier: user.email,
  value: 'the-secret-value',
  expiresAt: new Date(),
  ...timestamps,
};

/** Runs every audit hook once, the way BetterAuth does after its own writes. */
async function runAuditHooks() {
  const hooks = auth.options.databaseHooks;
  await hooks.user.create.after(user);
  await hooks.session.create.after(session);
  await hooks.session.delete.after(session);
  await hooks.verification.create.after(verification);
}

function auditRows() {
  return database
    .select({
      event: schema.authAuditLog.event,
      userId: schema.authAuditLog.userId,
      ipAddress: schema.authAuditLog.ipAddress,
      userAgent: schema.authAuditLog.userAgent,
      metadata: schema.authAuditLog.metadata,
    })
    .from(schema.authAuditLog)
    .orderBy(schema.authAuditLog.id);
}

describe('auth audit log', () => {
  beforeAll(async () => {
    await createTestSchema(client, schema);
    await database.insert(schema.authUser).values(user);
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    await database.delete(schema.authAuditLog);
  });

  afterAll(async () => {
    await client.close();
  });

  it('records new users, sessions and verifications, and the end of a session', async () => {
    await runAuditHooks();

    const origin = { ipAddress: '198.51.100.7', userAgent: 'vitest' };
    const noOrigin = { ipAddress: null, userAgent: null };
    expect(await auditRows()).toEqual([
      {
        event: 'user.created',
        userId: user.id,
        ...noOrigin,
        metadata: { email: user.email },
      },
      {
        event: 'session.created',
        userId: user.id,
        ...origin,
        metadata: { sessionId: session.id },
      },
      {
        event: 'session.deleted',
        userId: user.id,
        ...origin,
        metadata: { sessionId: session.id },
      },
      {
        event: 'verification.created',
        userId: null,
        ...noOrigin,
        metadata: { identifier: user.email, value: '***' },
      },
    ]);
  });

  it('logs a row it cannot write and lets the request go on', async () => {
    await client.exec('ALTER TABLE auth_audit_log RENAME TO auth_audit_log_away');
    try {
      await runAuditHooks();
    } finally {
      await client.exec('ALTER TABLE auth_audit_log_away RENAME TO auth_audit_log');
    }

    expect(vi.mocked(logger.error).mock.calls.map(([message]) => message)).toEqual([
      'Failed to log audit event: user.created',
      'Failed to log audit event: session.created',
      'Failed to log audit event: session.deleted',
      'Failed to log audit event: verification.created',
    ]);
  });
});
