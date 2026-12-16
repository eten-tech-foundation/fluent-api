import { and, eq, sql } from 'drizzle-orm';

import type { DbTransaction } from '@/lib/types';

import { db } from '@/db';
import { access_links, authAuditLog, authUser, projects, user_roles, users } from '@/db/schema';

interface NewAuthUser {
  id: string;
  name: string;
  email: string;
}

interface NewAccessLink {
  userId: number;
  tokenCiphertext: string;
  tokenLookupHash: string;
  createdBy: number;
}

interface NewAuditEvent {
  userId: string | null;
  event: string;
  ipAddress: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown>;
}

/**
 * Locks the project row until the transaction ends, so two requests creating
 * Project-Level Users in one project take turns and the display-name check holds.
 * NO KEY UPDATE still lets other transactions insert rows that reference the project.
 * Returns null when there is no such project.
 */
export async function lockProject(projectId: number, tx: DbTransaction) {
  const [project] = await tx
    .select({ organization: projects.organization })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('no key update');
  return project ?? null;
}

/** Whether a Project-Level User of the project has this display name, ignoring case. */
export async function hasAccessUserNamed(
  projectId: number,
  displayName: string,
  tx: DbTransaction
): Promise<boolean> {
  const [match] = await tx
    .select({ id: users.id })
    .from(users)
    .innerJoin(user_roles, eq(user_roles.userId, users.id))
    .where(
      and(
        eq(user_roles.projectId, projectId),
        eq(users.kind, 'project_level'),
        sql`lower(${users.firstName}) = lower(${displayName})`
      )
    )
    .orderBy(users.id)
    .limit(1);
  return match !== undefined;
}

/** The BetterAuth id of a users row, which the audit log records. */
export async function findAuthUserId(userId: number): Promise<string | null> {
  const [row] = await db
    .select({ authUserId: users.authUserId })
    .from(users)
    .where(eq(users.id, userId));
  return row?.authUserId ?? null;
}

/** A BetterAuth user with no account row, so it has no password to sign in with. */
export async function insertAuthUser(input: NewAuthUser, tx: DbTransaction): Promise<void> {
  await tx.insert(authUser).values({ ...input, emailVerified: false });
}

export async function insertAccessLink(input: NewAccessLink, tx: DbTransaction): Promise<number> {
  const [link] = await tx.insert(access_links).values(input).returning({ id: access_links.id });
  return link.id;
}

export async function insertAuditEvent(input: NewAuditEvent, tx: DbTransaction): Promise<void> {
  await tx.insert(authAuditLog).values(input);
}

/** The link with this lookup hash and the user it belongs to, revoked or not. */
export async function findByLookupHash(tokenLookupHash: string) {
  const [link] = await db
    .select({
      revokedAt: access_links.revokedAt,
      authUserId: users.authUserId,
      kind: users.kind,
      status: users.status,
    })
    .from(access_links)
    .innerJoin(users, eq(users.id, access_links.userId))
    .where(eq(access_links.tokenLookupHash, tokenLookupHash));
  return link ?? null;
}
