import type { SQL } from 'drizzle-orm/sql';

import { and, asc, eq, gt, inArray, isNull, or } from 'drizzle-orm';

import type {
  ChapterAssignmentRecord,
  ChapterAssignmentStatus,
} from '@/domains/chapter-assignments/chapter-assignments.types';
import type { DbTransaction, Result } from '@/lib/types';

import { db } from '@/db';
import {
  chapter_assignments,
  project_unit_bible_books,
  project_units,
  projects,
} from '@/db/schema';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type { ChapterAssignmentWithProjectId } from './project-chapter-assignments.types';

export async function getByProject(
  projectId: number,
  milestoneId?: number
): Promise<Result<ChapterAssignmentRecord[]>> {
  try {
    const conditions = [eq(project_units.projectId, projectId)];
    if (milestoneId) {
      conditions.push(eq(project_units.id, milestoneId));
    }

    const assignments = await db
      .select({
        id: chapter_assignments.id,
        projectUnitId: chapter_assignments.projectUnitId,
        bibleId: chapter_assignments.bibleId,
        bookId: chapter_assignments.bookId,
        chapterNumber: chapter_assignments.chapterNumber,
        assignedUserId: chapter_assignments.assignedUserId,
        peerCheckerId: chapter_assignments.peerCheckerId,
        status: chapter_assignments.status,
        submittedTime: chapter_assignments.submittedTime,
        isAiEnabled: chapter_assignments.isAiEnabled,
        hasClaimConflict: chapter_assignments.hasClaimConflict,
        claimConflictUserId: chapter_assignments.claimConflictUserId,
        createdAt: chapter_assignments.createdAt,
        updatedAt: chapter_assignments.updatedAt,
      })
      .from(chapter_assignments)
      .innerJoin(project_units, eq(chapter_assignments.projectUnitId, project_units.id))
      .innerJoin(
        project_unit_bible_books,
        and(
          eq(project_unit_bible_books.projectUnitId, chapter_assignments.projectUnitId),
          eq(project_unit_bible_books.bookId, chapter_assignments.bookId)
        )
      )
      .where(and(...conditions, isNull(project_unit_bible_books.deletedAt)));

    return ok(assignments);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to get project chapter assignments',
      context: { projectId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function deleteByProject(
  projectId: number
): Promise<Result<{ deletedCount: number }>> {
  try {
    // Delete assignments across all of the project's units in one statement.
    // (Previously this selected a single unit with limit(1) and deleted only its
    // assignments, orphaning the rest if a project ever had more than one unit.)
    const deletedAssignments = await db
      .delete(chapter_assignments)
      .where(
        inArray(
          chapter_assignments.projectUnitId,
          db
            .select({ id: project_units.id })
            .from(project_units)
            .where(eq(project_units.projectId, projectId))
        )
      )
      .returning({ id: chapter_assignments.id });

    return ok({ deletedCount: deletedAssignments.length });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to delete chapter assignments for project',
      context: { projectId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function getAssignmentIdsByProject(
  projectId: number,
  tx?: DbTransaction
): Promise<number[]> {
  const conn = tx ?? db;
  const rows = await conn
    .select({ id: chapter_assignments.id })
    .from(chapter_assignments)
    .innerJoin(project_units, eq(chapter_assignments.projectUnitId, project_units.id))
    .innerJoin(
      project_unit_bible_books,
      and(
        eq(project_unit_bible_books.projectUnitId, chapter_assignments.projectUnitId),
        eq(project_unit_bible_books.bookId, chapter_assignments.bookId)
      )
    )
    .where(and(eq(project_units.projectId, projectId), isNull(project_unit_bible_books.deletedAt)));

  return rows.map((r) => r.id);
}

export async function findNotAssignedProjectIds(
  projectUnitIds: number[],
  tx: DbTransaction
): Promise<number[]> {
  const rows = await tx
    .select({ projectId: project_units.projectId })
    .from(project_units)
    .innerJoin(projects, eq(project_units.projectId, projects.id))
    .where(and(inArray(project_units.id, projectUnitIds), eq(projects.status, 'not_assigned')));
  return rows.map((r) => r.projectId);
}

export async function activateProjects(projectIds: number[], tx: DbTransaction): Promise<void> {
  if (projectIds.length === 0) return;
  await tx.update(projects).set({ status: 'active' }).where(inArray(projects.id, projectIds));
}

export async function findProjectUnitIdsByAssignmentIds(
  ids: number[],
  tx: DbTransaction
): Promise<number[]> {
  const rows = await tx
    .select({ projectUnitId: chapter_assignments.projectUnitId })
    .from(chapter_assignments)
    .where(inArray(chapter_assignments.id, ids));
  return [...new Set(rows.map((r) => r.projectUnitId))];
}

export const MAX_CHAPTER_ASSIGNMENTS_PER_REQUEST = 1000;

export async function findStatusesByIds(
  ids: number[],
  tx: DbTransaction
): Promise<Array<{ id: number; status: ChapterAssignmentStatus }>> {
  if (ids.length === 0) return [];
  // FOR UPDATE + ORDER BY id: eligibility check and reset must serialize against
  // concurrent status changes, and overlapping resets must lock in a stable order.
  // Callers that also touch projects (e.g. resetSelectedChapters) must lockProject first
  // so lock order matches submitChapterAssignment (project, then assignments).
  const rows = await tx
    .select({ id: chapter_assignments.id, status: chapter_assignments.status })
    .from(chapter_assignments)
    .where(inArray(chapter_assignments.id, ids))
    .orderBy(asc(chapter_assignments.id))
    .for('update');
  return rows.map((row) => ({
    id: row.id,
    status: row.status as ChapterAssignmentStatus,
  }));
}

/**
 * `hasConflict` is the conflict rollup the chapter-assignments domain owns (#553): the
 * service passes the SQL in, so this repository depends on neither that service nor its
 * repository.
 */
export async function getByProjects(
  projectIds: number[],
  excludeProjectIds: number[],
  updatedAfter: Date | undefined,
  hasConflict: SQL<boolean>
): Promise<Result<ChapterAssignmentWithProjectId[]>> {
  try {
    const assignments = await db
      .select({
        id: chapter_assignments.id,
        projectUnitId: chapter_assignments.projectUnitId,
        projectId: project_units.projectId,
        bibleId: chapter_assignments.bibleId,
        bookId: chapter_assignments.bookId,
        chapterNumber: chapter_assignments.chapterNumber,
        assignedUserId: chapter_assignments.assignedUserId,
        peerCheckerId: chapter_assignments.peerCheckerId,
        status: chapter_assignments.status,
        submittedTime: chapter_assignments.submittedTime,
        isAiEnabled: chapter_assignments.isAiEnabled,
        hasClaimConflict: chapter_assignments.hasClaimConflict,
        claimConflictUserId: chapter_assignments.claimConflictUserId,
        createdAt: chapter_assignments.createdAt,
        updatedAt: chapter_assignments.updatedAt,
        hasConflict: hasConflict.mapWith(Boolean),
      })
      .from(chapter_assignments)
      .innerJoin(project_units, eq(chapter_assignments.projectUnitId, project_units.id))
      .innerJoin(
        project_unit_bible_books,
        and(
          eq(project_unit_bible_books.projectUnitId, chapter_assignments.projectUnitId),
          eq(project_unit_bible_books.bookId, chapter_assignments.bookId)
        )
      )
      .where(
        and(
          buildAssignmentFilter(projectIds, excludeProjectIds, updatedAfter),
          isNull(project_unit_bible_books.deletedAt)
        )
      );

    return ok(assignments);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to get chapter assignments for projects',
      context: { projectIds, updatedAfter },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

function buildAssignmentFilter(
  projectIds: number[],
  excludeProjectIds: number[],
  updatedAfter: Date | undefined
) {
  const conditions: SQL[] = [];

  if (excludeProjectIds.length > 0) {
    const newIds = projectIds.filter((id) => !excludeProjectIds.includes(id));
    if (newIds.length > 0) {
      conditions.push(inArray(project_units.projectId, newIds));
    }
  }
  if (updatedAfter) {
    const syncedIds = excludeProjectIds.length > 0 ? excludeProjectIds : projectIds;
    const incrementalCondition = and(
      inArray(project_units.projectId, syncedIds),
      gt(chapter_assignments.updatedAt, updatedAfter)
    );
    if (incrementalCondition) conditions.push(incrementalCondition);
  }
  if (conditions.length === 0) return inArray(project_units.projectId, projectIds);

  return conditions.length === 1 ? conditions[0] : or(...conditions);
}
