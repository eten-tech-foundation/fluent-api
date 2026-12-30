import { and, eq, isNotNull, or } from 'drizzle-orm';

import type { DbTransaction, Result } from '@/lib/types';

import { bible_texts, chapter_assignments } from '@/db/schema';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import * as progressRepo from '../progress/chapter-assignments-progress.repository';

/** The chapter that holds a verse recording's bible text, or null when there is none. */
export async function findIdForVerse(
  projectUnitId: number,
  bibleTextId: number,
  tx: DbTransaction
): Promise<Result<number | null>> {
  try {
    const [row] = await tx
      .select({ id: chapter_assignments.id })
      .from(bible_texts)
      .innerJoin(
        chapter_assignments,
        and(
          eq(chapter_assignments.projectUnitId, projectUnitId),
          eq(chapter_assignments.bibleId, bible_texts.bibleId),
          eq(chapter_assignments.bookId, bible_texts.bookId),
          eq(chapter_assignments.chapterNumber, bible_texts.chapterNumber)
        )
      )
      .where(eq(bible_texts.id, bibleTextId));
    return ok(row?.id ?? null);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to find the chapter assignment of a verse audio recording',
      context: { projectUnitId, bibleTextId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Locks the chapter row for the rest of the transaction. A conflict opening or closing
 * touches the same row (migration 0043), so after this returns the rollup read below
 * sees every conflict write that committed before the lock was granted. Answers whether
 * the row exists.
 */
export async function lockById(id: number, tx: DbTransaction): Promise<Result<boolean>> {
  try {
    const [row] = await tx
      .select({ id: chapter_assignments.id })
      .from(chapter_assignments)
      .where(eq(chapter_assignments.id, id))
      .for('update');
    return ok(row !== undefined);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to lock the chapter assignment',
      context: { chapterAssignmentId: id },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/** True while any passage of the chapter is in conflict (same rollup the lists use). */
export async function hasOpenVerseConflict(
  id: number,
  tx: DbTransaction
): Promise<Result<boolean>> {
  try {
    const [row] = await tx
      .select({ hasConflict: progressRepo.hasConflictRollupSql().mapWith(Boolean) })
      .from(chapter_assignments)
      .where(eq(chapter_assignments.id, id));
    return ok(row?.hasConflict ?? false);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to read the verse audio conflict rollup of a chapter assignment',
      context: { chapterAssignmentId: id },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Clears both claim-conflict columns. Only touches a row that has one set, so a chapter
 * that was already clean keeps its updatedAt. Answers whether anything was cleared.
 */
export async function clearClaimConflict(id: number, tx: DbTransaction): Promise<Result<boolean>> {
  try {
    const cleared = await tx
      .update(chapter_assignments)
      .set({ hasClaimConflict: false, claimConflictUserId: null })
      .where(
        and(
          eq(chapter_assignments.id, id),
          or(
            eq(chapter_assignments.hasClaimConflict, true),
            isNotNull(chapter_assignments.claimConflictUserId)
          )
        )
      )
      .returning({ id: chapter_assignments.id });
    return ok(cleared.length > 0);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to clear the claim conflict of a chapter assignment',
      context: { chapterAssignmentId: id },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
