import type { DbTransaction, Result } from '@/lib/types';

import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './chapter-assignments-conflict.repository';

/**
 * After the PM resolves a passage (#553): when it was the last one in conflict, the
 * chapter's claim-conflict flags have nothing left to point at, so clear them. A chapter
 * with another passage still in conflict keeps them. Runs in the resolve transaction.
 * The chapter owner and peer checker never change here; only a reassignment does that.
 */
export async function clearClaimConflictWhenResolved(
  projectUnitId: number,
  bibleTextId: number,
  tx: DbTransaction
): Promise<Result<void>> {
  const chapterAssignmentId = await repo.findIdForVerse(projectUnitId, bibleTextId, tx);
  if (chapterAssignmentId === null) {
    // Recordings can exist for a chapter nobody was assigned yet; nothing to clear.
    logger.warn({
      message: 'No chapter assignment for a resolved verse audio recording',
      context: { projectUnitId, bibleTextId },
    });
    return ok(undefined);
  }

  await repo.lockById(chapterAssignmentId, tx);
  if (await repo.hasOpenVerseConflict(chapterAssignmentId, tx)) {
    return ok(undefined);
  }

  await repo.clearClaimConflict(chapterAssignmentId, tx);
  return ok(undefined);
}

/**
 * The advance lock (#553). Locks the chapter row, then reads the rollup, so an upload
 * that opened a conflict first is either seen or waits for this transaction. Applies to
 * everyone, the PM included; only resolving the passages lifts it.
 */
export async function assertNoOpenVerseConflict(
  chapterAssignmentId: number,
  tx: DbTransaction
): Promise<Result<void>> {
  if (!(await repo.lockById(chapterAssignmentId, tx))) {
    return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
  }
  if (await repo.hasOpenVerseConflict(chapterAssignmentId, tx)) {
    return err(ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT);
  }
  return ok(undefined);
}
