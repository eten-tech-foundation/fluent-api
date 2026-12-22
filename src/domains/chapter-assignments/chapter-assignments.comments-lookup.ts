import type { DbTransaction, Result } from '@/lib/types';

import type { ChapterAssignmentWithAuthContext } from './chapter-assignments.repository';

import * as repo from './chapter-assignments.repository';

export type { ChapterAssignmentWithAuthContext };

export function getAssignmentsWithAuthByUnitBookChapters(
  projectUnitId: number,
  bibleId: number,
  bookId: number,
  chapterNumbers: number[],
  userId: number,
  tx?: DbTransaction
): Promise<Result<ChapterAssignmentWithAuthContext[]>> {
  return repo.findWithAuthContextByUnitBookChapters(
    projectUnitId,
    bibleId,
    bookId,
    chapterNumbers,
    userId,
    tx
  );
}

export async function getStageHistoryForAssignment(assignmentId: number, tx?: DbTransaction) {
  const historyById = await repo.findStatusHistoryByAssignmentIds([assignmentId], tx);
  return historyById.get(assignmentId) ?? [];
}
