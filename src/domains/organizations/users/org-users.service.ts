import type { UserResponse } from '@/domains/users/users.types';
import type { Result } from '@/lib/types';

import { USER_KINDS } from '@/db/schema';
import { getUserIdsInOrg } from '@/domains/user-roles/user-roles.service';
import * as usersService from '@/domains/users/users.service';
import { err, ErrorCode } from '@/lib/types';

import * as repo from './org-users.repository';

/**
 * Changes a member's org-level role.
 *
 * Callers must pass the authorization checks before reaching this service
 * (org-scoped user:update middleware + canAssignRole in the route). This layer
 * enforces the remaining invariants:
 *
 * - A user may not change their own org-level role (D2). An Org Manager can
 *   only be demoted by a *different* Org Manager, which guarantees the org
 *   always retains at least one.
 * - The target must already belong to the org (any grant row counts as
 *   membership, matching addProjectUsers' check).
 * - A Project-Level User cannot be given an org-level role.
 */
export async function updateOrgUserRole(
  callerId: number,
  orgId: number,
  userId: number,
  roleId: number
): Promise<Result<UserResponse>> {
  if (callerId === userId) {
    return err(ErrorCode.FORBIDDEN);
  }

  const [memberIds, userResult] = await Promise.all([
    getUserIdsInOrg(orgId, [userId]),
    usersService.getUsersByIds([userId]),
  ]);
  if (!memberIds.has(userId)) {
    return err(ErrorCode.USER_NOT_IN_ORGANIZATION);
  }
  if (!userResult.ok) return userResult;
  if (userResult.data[0]?.kind === USER_KINDS.PROJECT_LEVEL) {
    return err(ErrorCode.ACCESS_USER_ROLE_NOT_ALLOWED);
  }

  const result = await repo.updateOrgUserRole(orgId, userId, roleId, callerId);
  if (!result.ok) return result;

  return usersService.getUserById(userId);
}

/**
 * Removes a user from the org. A Project-Level User of this org is refused: revoking is how
 * they lose access. Anyone else, a Project-Level User of another org included, is left to the
 * repository.
 */
export async function removeOrgUser(orgId: number, userId: number): Promise<Result<void>> {
  const userResult = await usersService.getUsersByIds([userId]);
  if (!userResult.ok) return userResult;

  const user = userResult.data[0];
  if (
    user?.kind === USER_KINDS.PROJECT_LEVEL &&
    user.orgGrants?.some((grant) => grant.orgId === orgId)
  ) {
    return err(ErrorCode.ACCESS_USER_NOT_REMOVABLE);
  }

  return repo.removeOrgUser(orgId, userId);
}
