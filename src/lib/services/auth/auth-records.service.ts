import type { RequestOrigin } from '@/lib/request-origin';
import type { DbTransaction } from '@/lib/types';

import { db } from '@/db';
import { authAuditLog, authUser } from '@/db/schema';

// Our own inserts into BetterAuth's tables. auth.service.ts cannot hold them: it imports the
// BetterAuth instance, whose Access Link plugin imports access-users.service.ts, and that
// service calls these functions.

interface NewAuthUser {
  id: string;
  name: string;
  email: string;
}

interface NewAuthEvent extends Partial<RequestOrigin> {
  event: string;
  /** The BetterAuth user the event is about, when there is one. */
  userId?: string | null;
  metadata: Record<string, unknown>;
}

/** A BetterAuth user with no account row, so it has no password to sign in with. */
export async function insertAuthUser(input: NewAuthUser, tx?: DbTransaction): Promise<void> {
  await (tx ?? db).insert(authUser).values({ ...input, emailVerified: false });
}

/** Adds a row to the audit log. With `tx`, the row and the change it records go together. */
export async function recordAuthEvent(input: NewAuthEvent, tx?: DbTransaction): Promise<void> {
  await (tx ?? db).insert(authAuditLog).values(input);
}
