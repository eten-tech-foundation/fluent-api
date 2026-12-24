import { and, eq, inArray, isNull, min, ne, notInArray, or, sql } from 'drizzle-orm';

import type { UserResponse } from '@/domains/users/users.types';
import type { DbTransaction, Result } from '@/lib/types';

import { db } from '@/db';
import {
  bible_texts,
  chapter_assignments,
  project_units,
  projects,
  roles,
  translated_verses,
  user_roles,
  users,
} from '@/db/schema';
import { CHAPTER_ASSIGNMENT_STATUS } from '@/domains/chapter-assignments/chapter-assignments.types';
import { logger } from '@/lib/logger';
import { PROJECT_ROLES, ROLES } from '@/lib/roles';
import { err, ErrorCode, ok } from '@/lib/types';

// Repository functions

export interface ProjectUserGrantRow {
  userId: number;
  username: string;
  firstName: string | null;
  kind: UserResponse['kind'];
  status: UserResponse['status'];
  roleId: number;
  roleName: string;
  createdAt: Date | null;
}

export async function findProjectOrganization(projectId: number): Promise<number | null> {
  const [project] = await db
    .select({ organization: projects.organization })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return project?.organization ?? null;
}

export async function getProjectUsers(projectId: number): Promise<Result<ProjectUserGrantRow[]>> {
  try {
    if ((await findProjectOrganization(projectId)) === null) {
      return err(ErrorCode.PROJECT_NOT_FOUND);
    }

    const rows = await db
      .select({
        userId: user_roles.userId,
        username: users.username,
        firstName: users.firstName,
        kind: users.kind,
        status: users.status,
        roleId: user_roles.roleId,
        roleName: roles.name,
        createdAt: user_roles.createdAt,
      })
      .from(user_roles)
      .innerJoin(users, eq(user_roles.userId, users.id))
      .innerJoin(roles, eq(roles.id, user_roles.roleId))
      .where(and(eq(user_roles.projectId, projectId), inArray(roles.name, PROJECT_ROLES)))
      .orderBy(users.username);

    return ok(rows);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to get project users',
      context: { projectId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Inserts project grants for users the service has already checked (project, org
 * membership, role). Throws on a constraint violation; the service maps it.
 */
export async function insertProjectUsers(
  createdBy: number | null,
  projectId: number,
  orgId: number,
  userIds: number[],
  roleId: number
) {
  return db
    .insert(user_roles)
    .values(
      userIds.map((userId) => ({
        projectId,
        userId,
        orgId,
        roleId,
        createdBy,
      }))
    )
    .returning({
      projectId: user_roles.projectId,
      userId: user_roles.userId,
      roleId: user_roles.roleId,
      createdAt: user_roles.createdAt,
    });
}

/**
 * Takes the user off the project's chapters: as drafter while not started or in draft,
 * as peer checker up to peer check. Returns every chapter the user held before the update,
 * in any status, for the service's history rows. Runs in the caller's transaction.
 */
export async function clearUserAssignments(projectId: number, userId: number, tx: DbTransaction) {
  const unitRows = await tx
    .select({ id: project_units.id })
    .from(project_units)
    .where(eq(project_units.projectId, projectId));

  const unitIds = unitRows.map((u) => u.id);
  if (unitIds.length === 0) return [];

  const affectedAssignments = await tx
    .select({
      id: chapter_assignments.id,
      bibleId: chapter_assignments.bibleId,
      bookId: chapter_assignments.bookId,
      chapterNumber: chapter_assignments.chapterNumber,
      projectUnitId: chapter_assignments.projectUnitId,
      status: chapter_assignments.status,
      assignedUserId: chapter_assignments.assignedUserId,
      peerCheckerId: chapter_assignments.peerCheckerId,
    })
    .from(chapter_assignments)
    .where(
      and(
        inArray(chapter_assignments.projectUnitId, unitIds),
        or(
          eq(chapter_assignments.assignedUserId, userId),
          eq(chapter_assignments.peerCheckerId, userId)
        )
      )
    );

  if (affectedAssignments.length === 0) return [];

  await tx
    .update(chapter_assignments)
    .set({
      assignedUserId: null,
      status: sql`CASE 
        WHEN EXISTS (
          SELECT 1 FROM ${translated_verses} tv 
          JOIN ${bible_texts} bt ON tv.bible_text_id = bt.id 
          WHERE bt.bible_id = ${chapter_assignments.bibleId} 
            AND bt.book_id = ${chapter_assignments.bookId} 
            AND bt.chapter_number = ${chapter_assignments.chapterNumber} 
            AND tv.project_unit_id = ${chapter_assignments.projectUnitId} 
            AND tv.content != ''
        ) THEN ${chapter_assignments.status}
        ELSE ${CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED}
      END`,
    })
    .where(
      and(
        inArray(chapter_assignments.projectUnitId, unitIds),
        eq(chapter_assignments.assignedUserId, userId),
        inArray(chapter_assignments.status, [
          CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED,
          CHAPTER_ASSIGNMENT_STATUS.DRAFT,
        ])
      )
    );

  await tx
    .update(chapter_assignments)
    .set({
      peerCheckerId: null,
    })
    .where(
      and(
        inArray(chapter_assignments.projectUnitId, unitIds),
        eq(chapter_assignments.peerCheckerId, userId),
        inArray(chapter_assignments.status, [
          CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED,
          CHAPTER_ASSIGNMENT_STATUS.DRAFT,
          CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK,
        ])
      )
    );

  return affectedAssignments;
}

/** Whether a translated verse of the assignment's chapter has text. Runs in the caller's tx. */
export async function chapterHasContent(
  assignment: { bibleId: number; bookId: number; chapterNumber: number; projectUnitId: number },
  tx: DbTransaction
): Promise<boolean> {
  const [hasContentRow] = await tx
    .select({ count: sql<number>`count(*)` })
    .from(translated_verses)
    .innerJoin(bible_texts, eq(translated_verses.bibleTextId, bible_texts.id))
    .where(
      and(
        eq(bible_texts.bibleId, assignment.bibleId),
        eq(bible_texts.bookId, assignment.bookId),
        eq(bible_texts.chapterNumber, assignment.chapterNumber),
        eq(translated_verses.projectUnitId, assignment.projectUnitId),
        sql`${translated_verses.content} != ''`
      )
    );

  return Number(hasContentRow?.count ?? 0) > 0;
}

/** Deletes the user's grants on the project. Runs in the caller's transaction. */
export async function removeProjectUser(
  projectId: number,
  userId: number,
  tx: DbTransaction
): Promise<Result<void>> {
  const deleted = await tx
    .delete(user_roles)
    .where(and(eq(user_roles.projectId, projectId), eq(user_roles.userId, userId)))
    .returning({ userId: user_roles.userId });

  if (deleted.length === 0) return err(ErrorCode.USER_NOT_IN_PROJECT);
  return ok(undefined);
}

/**
 * A user is a member of a project when they hold a role pinned to it under the
 * project's own organization, or an org-wide role in that organization. The
 * zero-permission Org Member anchor that every invitee gets doesn't count, whether
 * it is org-wide or pinned to the project.
 */
export async function resolveIsProjectMember(projectId: number, userId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: user_roles.id })
    .from(user_roles)
    .innerJoin(projects, eq(projects.organization, user_roles.orgId))
    .innerJoin(roles, eq(roles.id, user_roles.roleId))
    .where(
      and(
        eq(projects.id, projectId),
        eq(user_roles.userId, userId),
        ne(roles.name, ROLES.ORG_MEMBER),
        or(eq(user_roles.projectId, projects.id), isNull(user_roles.projectId))
      )
    )
    .orderBy(user_roles.id)
    .limit(1);
  return row !== undefined;
}

export async function getProjectUserRole(
  projectId: number,
  userId: number
): Promise<number | null> {
  const [row] = await db
    .select({ roleId: user_roles.roleId })
    .from(user_roles)
    .where(and(eq(user_roles.projectId, projectId), eq(user_roles.userId, userId)))
    .limit(1);
  return row ? row.roleId : null;
}

/**
 * Locks the users row until the transaction ends and returns what a project user's record
 * shows of it. A manager's action on a Project-Level User locks the same row first, so the two
 * take turns. Returns null when there is no such user.
 */
export async function lockUser(
  userId: number,
  tx: DbTransaction
): Promise<Pick<ProjectUserGrantRow, 'username' | 'firstName' | 'kind' | 'status'> | null> {
  const [user] = await tx
    .select({
      username: users.username,
      firstName: users.firstName,
      kind: users.kind,
      status: users.status,
    })
    .from(users)
    .where(eq(users.id, userId))
    .for('no key update');
  return user ?? null;
}

/**
 * Deletes the user's roles on the project, except the oldest. A row that names the project
 * under another organization's id counts apart, because it gives no access. Runs in the
 * caller's transaction.
 */
export async function deleteProjectRolesExceptOldest(
  projectId: number,
  userId: number,
  tx: DbTransaction
): Promise<void> {
  const ofUserInProject = and(eq(user_roles.projectId, projectId), eq(user_roles.userId, userId));
  // Locks them all at once, as a removal does. One at a time, a role change and a removal at the
  // same moment could each hold a row that the other waits for.
  await tx.select({ id: user_roles.id }).from(user_roles).where(ofUserInProject).for('update');

  const oldest = tx
    .select({ id: min(user_roles.id) })
    .from(user_roles)
    .where(ofUserInProject)
    .groupBy(user_roles.orgId);
  await tx.delete(user_roles).where(and(ofUserInProject, notInArray(user_roles.id, oldest)));
}

/** Sets the user's role on the project. Runs in the caller's transaction. */
export async function updateProjectUserRole(
  projectId: number,
  userId: number,
  roleId: number,
  roleName: string,
  tx: DbTransaction
): Promise<
  Result<{
    projectId: number;
    userId: number;
    roleId: number;
    roleName: string;
    createdAt: Date | null;
  }>
> {
  const [updated] = await tx
    .update(user_roles)
    .set({ roleId })
    .where(and(eq(user_roles.projectId, projectId), eq(user_roles.userId, userId)))
    .returning({
      projectId: user_roles.projectId,
      userId: user_roles.userId,
      roleId: user_roles.roleId,
      createdAt: user_roles.createdAt,
    });

  if (!updated) {
    return err(ErrorCode.USER_NOT_IN_PROJECT);
  }

  return ok({ ...updated, projectId: updated.projectId ?? projectId, roleName });
}
