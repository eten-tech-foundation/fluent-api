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
  const found = await repo.findIdForVerse(projectUnitId, bibleTextId, tx);
  if (!found.ok) return found;
  const chapterAssignmentId = found.data;
  if (chapterAssignmentId === null) {
    // Recordings can exist for a chapter nobody was assigned yet; nothing to clear.
    logger.warn({
      message: 'No chapter assignment for a resolved verse audio recording',
      context: { projectUnitId, bibleTextId },
    });
    return ok(undefined);
  }

  const locked = await repo.lockById(chapterAssignmentId, tx);
  if (!locked.ok) return locked;
  if (!locked.data) {
    logger.warn({
      message: 'The chapter assignment of a resolved verse audio recording is gone',
      context: { projectUnitId, bibleTextId, chapterAssignmentId },
    });
    return ok(undefined);
  }

  const open = await repo.hasOpenVerseConflict(chapterAssignmentId, tx);
  if (!open.ok) return open;
  if (open.data) return ok(undefined);

  const cleared = await repo.clearClaimConflict(chapterAssignmentId, tx);
  if (!cleared.ok) return cleared;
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
  const locked = await repo.lockById(chapterAssignmentId, tx);
  if (!locked.ok) return locked;
  if (!locked.data) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);

  const open = await repo.hasOpenVerseConflict(chapterAssignmentId, tx);
  if (!open.ok) return open;
  if (open.data) return err(ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT);
  return ok(undefined);
}
