import { and, eq, isNull } from 'drizzle-orm';

import type { DbTransaction, Result } from '@/lib/types';

import { db } from '@/db';
import { roles, user_roles } from '@/db/schema';
import { handleConstraintError } from '@/lib/db-errors';
import { logger } from '@/lib/logger';
import { ROLES } from '@/lib/roles';
import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './user-roles.repository';

export interface GrantInput {
  userId: number;
  orgId: number | null;
  projectId: number | null;
  roleId: number;
  createdBy?: number | null;
}

/** Pass `tx` to write the grant inside the caller's transaction. */
export async function grantRole(input: GrantInput, tx?: DbTransaction): Promise<Result<void>> {
  try {
    // Pre-check existence to avoid bumping the ID sequence unnecessarily on duplicates.
    await (tx ?? db)
      .insert(user_roles)
      .values({
        userId: input.userId,
        orgId: input.orgId,
        projectId: input.projectId,
        roleId: input.roleId,
        createdBy: input.createdBy,
      })
      .onConflictDoNothing();
    return ok(undefined);
  } catch (error) {
    return handleConstraintError(error, ErrorCode.CONFLICT);
  }
}

export async function revokeRole(
  userId: number,
  roleId: number,
  orgId?: number | null,
  projectId?: number | null
): Promise<Result<void>> {
  try {
    const conditions = [eq(user_roles.userId, userId), eq(user_roles.roleId, roleId)];
    if (orgId !== undefined) {
      conditions.push(orgId === null ? isNull(user_roles.orgId) : eq(user_roles.orgId, orgId));
    }
    if (projectId !== undefined) {
      conditions.push(
        projectId === null ? isNull(user_roles.projectId) : eq(user_roles.projectId, projectId)
      );
    }

    await db.delete(user_roles).where(and(...conditions));
    return ok(undefined);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to revoke role',
      context: { userId, roleId, orgId, projectId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

const roleIdCache = new Map<string, number>();
export async function getRoleId(name: string): Promise<number> {
  const cached = roleIdCache.get(name);
  if (cached) return cached;
  const [row] = await db.select({ id: roles.id }).from(roles).where(eq(roles.name, name)).limit(1);
  // eslint-disable-next-line no-restricted-syntax -- missing seed data is a deploy error
  if (!row) throw new Error(`Role not found: ${name}`);
  roleIdCache.set(name, row.id);
  return row.id;
}

export async function inviteUserToOrg(
  userId: number,
  orgId: number,
  createdBy: number | null
): Promise<Result<void>> {
  try {
    const roleId = await getRoleId(ROLES.ORG_MEMBER);
    return grantRole({ userId, orgId, projectId: null, roleId, createdBy });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to create org member anchor row',
      context: { userId, orgId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

// ─── Reads for other domains ─────────────────────────────────────────────────
// Grants and org membership. Each is one query; authenticate runs getGrantsByUserId on
// every request.

/** The user's grants, one per (org, project) scope. */
export function getGrantsByUserId(userId: number) {
  return repo.findGrantsByUserId(userId);
}

/** The organizations the user holds any role in. */
export function getOrgIdsForUser(userId: number) {
  return repo.findOrgIdsForUser(userId);
}

/** The subset of `userIds` that hold any role in the organization. */
export function getUserIdsInOrg(orgId: number, userIds: number[]) {
  return repo.findUserIdsInOrg(orgId, userIds);
}

/** Each user's role grants, limited to `filterOrgIds` unless it is 'ALL'. */
export function getRoleGrantsByUserIds(userIds: number[], filterOrgIds: number[] | 'ALL') {
  return repo.findRoleGrantsByUserIds(userIds, filterOrgIds);
}
