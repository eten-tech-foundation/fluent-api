import type { ChapterAssignmentStatus } from '@/domains/chapter-assignments/chapter-assignments.types';
import type { ProjectRole } from '@/lib/roles';
import type { DbTransaction, Result } from '@/lib/types';

import { runInTransaction } from '@/db/transaction';
import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import { CHAPTER_ASSIGNMENT_STATUS } from '@/domains/chapter-assignments/chapter-assignments.types';
import { getRoleId, getUserIdsInOrg } from '@/domains/user-roles/user-roles.service';
import * as usersService from '@/domains/users/users.service';
import { handleConstraintError } from '@/lib/db-errors';
import { logger } from '@/lib/logger';
import { isProjectRole, ROLES } from '@/lib/roles';
import { err, ErrorCode, ok } from '@/lib/types';

import type { ProjectUserRecord } from './project-users.types';

import * as repo from './project-users.repository';

const PROJECT_ROLE_PRIORITY: Record<ProjectRole, number> = {
  [ROLES.PROJECT_MANAGER]: 3,
  [ROLES.PROJECT_TRANSLATOR]: 2,
  [ROLES.PROJECT_OBSERVER]: 1,
};

const priority = (roleName: string) =>
  isProjectRole(roleName) ? PROJECT_ROLE_PRIORITY[roleName] : 0;

// A user may hold several project-level grants in one project (the unique index
// allows one row per role); the effective grant is the one with the
// highest-priority project role.
function resolveEffectiveProjectGrant(
  rows: repo.ProjectUserGrantRow[]
): repo.ProjectUserGrantRow[] {
  const byUser = new Map<number, repo.ProjectUserGrantRow>();
  for (const row of rows) {
    const existing = byUser.get(row.userId);
    if (!existing || priority(row.roleName) > priority(existing.roleName)) {
      byUser.set(row.userId, row);
    }
  }
  return [...byUser.values()];
}

export async function getProjectUsers(projectId: number): Promise<Result<ProjectUserRecord[]>> {
  const result = await repo.getProjectUsers(projectId);
  if (!result.ok) return result;

  return ok(
    resolveEffectiveProjectGrant(result.data).map((r) => ({
      projectId,
      userId: r.userId,
      displayName: r.username,
      roleID: r.roleId,
      roleName: r.roleName,
      createdAt: r.createdAt,
    }))
  );
}

// Grants the role after checking the project, the users' org membership and the role, in
// that order. Any thrown error becomes a Result here.
async function grantProjectRole(
  createdBy: number,
  projectId: number,
  userIds: number[],
  roleId: number,
  roleName: string
): Promise<
  Result<
    {
      projectId: number;
      userId: number;
      roleId: number;
      roleName: string;
      createdAt: Date | null;
    }[]
  >
> {
  if (userIds.length === 0) return ok([]);
  try {
    const orgId = await repo.findProjectOrganization(projectId);
    if (orgId === null) return err(ErrorCode.PROJECT_NOT_FOUND);

    // Verify all userIds belong to the project's organization to prevent cross-tenant membership leaks
    const memberIds = await getUserIdsInOrg(orgId, userIds);
    const nonMember = userIds.find((id) => !memberIds.has(id));
    if (nonMember) {
      return err(ErrorCode.USER_NOT_FOUND);
    }

    // Defense-in-depth: routes normalize non-project roles to 400, but keep this guard for direct service callers.
    if (!isProjectRole(roleName)) {
      return err(ErrorCode.NOT_FOUND);
    }
    const [pmId, ptId, poId] = await Promise.all([
      getRoleId(ROLES.PROJECT_MANAGER),
      getRoleId(ROLES.PROJECT_TRANSLATOR),
      getRoleId(ROLES.PROJECT_OBSERVER),
    ]);
    const validProjectRoleIds = new Set([pmId, ptId, poId]);
    if (!validProjectRoleIds.has(roleId)) {
      return err(ErrorCode.NOT_FOUND);
    }

    const inserted = await repo.insertProjectUsers(createdBy, projectId, orgId, userIds, roleId);
    return ok(inserted.map((r) => ({ ...r, projectId: r.projectId ?? projectId, roleName })));
  } catch (error) {
    const constraintResult = handleConstraintError(error);
    if (!constraintResult.ok && constraintResult.error.code === ErrorCode.DUPLICATE) {
      return err(ErrorCode.USER_ALREADY_IN_PROJECT);
    }
    logger.error({
      cause: error,
      message: 'Failed to bulk add users to project',
      context: { projectId, userIds },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function addProjectUsers(
  createdBy: number,
  projectId: number,
  userIds: number[],
  roleId: number,
  roleName: string
) {
  const usersResult = await usersService.getUsersByIds(userIds);
  if (!usersResult.ok) return err(ErrorCode.INTERNAL_ERROR);

  const foundIds = new Set(usersResult.data.map((u) => u.id));
  const missingId = userIds.find((id) => !foundIds.has(id));
  if (missingId) return err(ErrorCode.USER_NOT_FOUND);

  const insertResult = await grantProjectRole(createdBy, projectId, userIds, roleId, roleName);
  if (!insertResult.ok) return insertResult;

  const userMap = new Map(usersResult.data.map((u) => [u.id, u]));

  return ok(
    insertResult.data.map((row) => ({
      ...row,
      displayName: userMap.get(row.userId)!.username,
      roleID: row.roleId,
      roleName: row.roleName,
    }))
  );
}

// Takes the user off the project's chapters and records each change in the chapter-assignment
// history (FA-R6), in the caller's transaction.
async function clearUserAssignmentsAndRecordHistory(
  projectId: number,
  userId: number,
  tx: DbTransaction
): Promise<void> {
  const affectedAssignments = await repo.clearUserAssignments(projectId, userId, tx);

  // One at a time: every query shares the caller's transaction.
  for (const ca of affectedAssignments) {
    const isDrafterRemovable =
      ca.assignedUserId === userId &&
      (ca.status === CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED ||
        ca.status === CHAPTER_ASSIGNMENT_STATUS.DRAFT);

    const isCheckerRemovable =
      ca.peerCheckerId === userId &&
      (ca.status === CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED ||
        ca.status === CHAPTER_ASSIGNMENT_STATUS.DRAFT ||
        ca.status === CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK);

    if (isDrafterRemovable) {
      const hasContent = await repo.chapterHasContent(ca, tx);
      const resultingStatus = hasContent
        ? (ca.status as ChapterAssignmentStatus)
        : (CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED as ChapterAssignmentStatus);

      await chapterAssignmentService.recordUserAssignmentHistory(
        tx,
        ca.id,
        userId,
        'drafter',
        resultingStatus
      );

      if (resultingStatus !== ca.status) {
        await chapterAssignmentService.recordStatusHistory(tx, ca.id, resultingStatus);
      }
    }

    if (isCheckerRemovable) {
      await chapterAssignmentService.recordUserAssignmentHistory(
        tx,
        ca.id,
        userId,
        'peer_checker',
        ca.status as ChapterAssignmentStatus
      );
    }
  }
}

export async function removeProjectUser(projectId: number, userId: number): Promise<Result<void>> {
  try {
    return await runInTransaction(async (tx) => {
      const removed = await repo.removeProjectUser(projectId, userId, tx);
      if (!removed.ok) return removed;

      await clearUserAssignmentsAndRecordHistory(projectId, userId, tx);
      return ok(undefined);
    });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to remove user from project',
      context: { projectId, userId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export function resolveIsProjectMember(projectId: number, userId: number, tx?: DbTransaction) {
  return repo.resolveIsProjectMember(projectId, userId, tx);
}

// Checks the role, then changes it; a Project Observer also comes off the project's chapters,
// in the same transaction.
async function changeProjectUserRole(
  projectId: number,
  userId: number,
  roleId: number,
  roleName: string
) {
  try {
    // Defense-in-depth: routes normalize non-project roles to 400, but keep this guard for direct service callers.
    if (!isProjectRole(roleName)) {
      return err(ErrorCode.NOT_FOUND);
    }
    const [pmId, ptId, poId] = await Promise.all([
      getRoleId(ROLES.PROJECT_MANAGER),
      getRoleId(ROLES.PROJECT_TRANSLATOR),
      getRoleId(ROLES.PROJECT_OBSERVER),
    ]);
    const validProjectRoleIds = new Set([pmId, ptId, poId]);
    if (!validProjectRoleIds.has(roleId)) {
      return err(ErrorCode.NOT_FOUND);
    }

    return await runInTransaction(async (tx) => {
      const updated = await repo.updateProjectUserRole(projectId, userId, roleId, roleName, tx);
      if (!updated.ok) return updated;

      if (roleId === poId) {
        await clearUserAssignmentsAndRecordHistory(projectId, userId, tx);
      }
      return updated;
    });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to update project user role',
      context: { projectId, userId, roleId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function updateProjectUserRole(
  createdBy: number,
  projectId: number,
  userId: number,
  roleId: number,
  roleName: string
) {
  if (createdBy === userId) {
    return err(ErrorCode.FORBIDDEN);
  }

  const userResult = await usersService.getUsersByIds([userId]);
  if (!userResult.ok) return err(ErrorCode.INTERNAL_ERROR);
  if (userResult.data.length === 0) return err(ErrorCode.USER_NOT_FOUND);

  const result = await changeProjectUserRole(projectId, userId, roleId, roleName);
  if (!result.ok) return result;

  const targetUser = userResult.data[0];

  return ok({
    ...result.data,
    displayName: targetUser.username,
    roleID: result.data.roleId,
    roleName: result.data.roleName,
  });
}
