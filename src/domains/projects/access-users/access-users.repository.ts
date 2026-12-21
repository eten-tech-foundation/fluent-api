import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';

import type { User } from '@/domains/users/users.types';
import type { DbTransaction } from '@/lib/types';

import { db } from '@/db';
import { access_links, projects, roles, USER_KINDS, user_roles, users } from '@/db/schema';

import type { AccessUserRole } from './access-users.types';

import { ACCESS_USER_ROLES } from './access-users.types';

interface NewAccessLink {
  userId: number;
  tokenCiphertext: string;
  tokenLookupHash: string;
  createdBy: number;
}

interface LockedAccessUser extends User {
  role: AccessUserRole;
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

/**
 * Whether a Project-Level User of the project has this display name, ignoring case.
 * `exceptUserId` leaves that user out, so a user can take their own name in another case.
 */
export async function hasAccessUserNamed(
  projectId: number,
  displayName: string,
  tx: DbTransaction,
  exceptUserId?: number
): Promise<boolean> {
  const [match] = await tx
    .select({ id: users.id })
    .from(users)
    .innerJoin(user_roles, eq(user_roles.userId, users.id))
    .where(
      and(
        eq(user_roles.projectId, projectId),
        eq(users.kind, USER_KINDS.PROJECT_LEVEL),
        sql`lower(${users.firstName}) = lower(${displayName})`,
        exceptUserId === undefined ? undefined : ne(users.id, exceptUserId)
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

export async function insertAccessLink(input: NewAccessLink, tx: DbTransaction): Promise<number> {
  const [link] = await tx.insert(access_links).values(input).returning({ id: access_links.id });
  return link.id;
}

/**
 * The link with this lookup hash and the user it belongs to, revoked or not. The shared lock
 * waits for a change to the link that is not committed yet, so the answer includes it.
 */
export async function findAccessLinkByLookupHash(tokenLookupHash: string) {
  const [link] = await db
    .select({
      revokedAt: access_links.revokedAt,
      authUserId: users.authUserId,
      kind: users.kind,
      status: users.status,
    })
    .from(access_links)
    .innerJoin(users, eq(users.id, access_links.userId))
    .where(eq(access_links.tokenLookupHash, tokenLookupHash))
    .for('share', { of: access_links });
  return link ?? null;
}

/**
 * Locks the users row of a Project-Level User of this project and returns it with its
 * project role, so a manager's action and a concurrent one on the same user take turns.
 * Only that one users row is locked. The role is read after the lock, so it reflects the
 * latest committed grant. Returns null when the id is not a Project-Level User holding a
 * Project-Level role in this project.
 */
export async function lockAccessUser(
  projectId: number,
  userId: number,
  tx: DbTransaction
): Promise<LockedAccessUser | null> {
  const [user] = await tx
    .select()
    .from(users)
    .where(and(eq(users.id, userId), eq(users.kind, USER_KINDS.PROJECT_LEVEL)))
    .for('no key update', { of: users });
  if (!user) return null;

  const [grant] = await tx
    .select({ role: roles.name })
    .from(user_roles)
    .innerJoin(roles, eq(roles.id, user_roles.roleId))
    .where(
      and(
        eq(user_roles.userId, user.id),
        eq(user_roles.projectId, projectId),
        inArray(roles.name, ACCESS_USER_ROLES)
      )
    )
    .orderBy(user_roles.id)
    .limit(1);
  const role = ACCESS_USER_ROLES.find((name) => name === grant?.role);
  return role ? { ...user, role } : null;
}

/** The link of this user that is not revoked, with its stored ciphertext. */
export async function findActiveAccessLink(
  userId: number,
  tx: DbTransaction
): Promise<{ id: number; tokenCiphertext: string } | null> {
  const [link] = await tx
    .select({ id: access_links.id, tokenCiphertext: access_links.tokenCiphertext })
    .from(access_links)
    .where(and(eq(access_links.userId, userId), isNull(access_links.revokedAt)));
  return link ?? null;
}

/**
 * Revokes the user's active link. Returns its id, or null when there was none. Call it before
 * deleting the user's sessions: a sign-in stores its session and then checks the link again,
 * so either the delete or that check ends the session.
 */
export async function revokeActiveAccessLink(
  userId: number,
  tx: DbTransaction
): Promise<number | null> {
  const [link] = await tx
    .update(access_links)
    .set({ revokedAt: new Date() })
    .where(and(eq(access_links.userId, userId), isNull(access_links.revokedAt)))
    .returning({ id: access_links.id });
  return link?.id ?? null;
}
