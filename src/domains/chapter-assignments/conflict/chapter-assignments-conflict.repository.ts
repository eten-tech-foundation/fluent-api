import { and, eq, isNotNull, or } from 'drizzle-orm';

import type { DbTransaction } from '@/lib/types';

import { bible_texts, chapter_assignments } from '@/db/schema';

import * as progressRepo from '../progress/chapter-assignments-progress.repository';

/** The chapter that holds a verse recording's bible text, or null when there is none. */
export async function findIdForVerse(
  projectUnitId: number,
  bibleTextId: number,
  tx: DbTransaction
): Promise<number | null> {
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
  return row?.id ?? null;
}

/**
 * Locks the chapter row for the rest of the transaction. A conflict opening or closing
 * touches the same row (migration 0043), so after this returns the rollup read below
 * sees every conflict write that committed before the lock was granted.
 */
export async function lockById(id: number, tx: DbTransaction): Promise<boolean> {
  const [row] = await tx
    .select({ id: chapter_assignments.id })
    .from(chapter_assignments)
    .where(eq(chapter_assignments.id, id))
    .for('update');
  return row !== undefined;
}

/** True while any passage of the chapter is in conflict (same rollup the lists use). */
export async function hasOpenVerseConflict(id: number, tx: DbTransaction): Promise<boolean> {
  const [row] = await tx
    .select({ hasConflict: progressRepo.hasConflictRollupSql().mapWith(Boolean) })
    .from(chapter_assignments)
    .where(eq(chapter_assignments.id, id));
  return row?.hasConflict ?? false;
}

/**
 * Clears both claim-conflict columns. Only touches a row that has one set, so a chapter
 * that was already clean keeps its updatedAt. Returns whether anything was cleared.
 */
export async function clearClaimConflict(id: number, tx: DbTransaction): Promise<boolean> {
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
  return cleared.length > 0;
}
