import type { DbTransaction, Result } from '@/lib/types';

import { db } from '@/db';
import { runInTransaction } from '@/db/transaction';
import * as aiSuggestionsService from '@/domains/ai-suggestions/ai-suggestions.service';
import * as projectsService from '@/domains/projects/projects.service';
import {
  lockProject,
  readStagesSeeded,
} from '@/domains/projects/workflow-stages/workflow-stages.service';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type { ChapterAssignmentWithAuthContext } from './chapter-assignments.repository';
import type {
  ChapterAssignmentRecord,
  ChapterAssignmentStatus,
  CreateChapterAssignmentRequestData,
  UpdateChapterAssignmentRequestData,
} from './chapter-assignments.types';

import { isIdempotentSelfClaim } from './chapter-assignments.policy';
import * as repo from './chapter-assignments.repository';
import { buildChapterAssignmentResponse } from './chapter-assignments.response';
import {
  applyAutoTransition,
  recordStatusChange,
  recordUserAssignmentChanges,
} from './chapter-assignments.transitions';
import { CHAPTER_ASSIGNMENT_STATUS } from './chapter-assignments.types';
import { assertNoOpenVerseConflict } from './conflict/chapter-assignments-conflict.service';

export {
  buildChapterAssignmentResponse,
  buildChapterAssignmentResponses,
  toChapterAssignmentResponse,
} from './chapter-assignments.response';
export { getStageEnteredAtByAssignmentIds } from './chapter-assignments.stage-entered-at.lookup';
export { clearClaimConflictWhenResolved } from './conflict/chapter-assignments-conflict.service';
export function getChapterAssignment(id: number) {
  return repo.findByIdWithOrg(id);
}

/** Auth-context load for middleware policy evaluation. */
export function getChapterAssignmentWithAuthContext(
  id: number,
  userId: number
): Promise<Result<ChapterAssignmentWithAuthContext>> {
  return repo.findByIdWithAuthContext(id, userId);
}
export { hasConflictRollupSql } from './progress/chapter-assignments-progress.repository';
export { getAssignmentsProgress } from './progress/chapter-assignments-progress.service';
export function getAssignmentForVerse(projectUnitId: number, bibleTextId: number) {
  return repo.findForVerse(projectUnitId, bibleTextId);
}

/** History for a status change another domain makes in its own transaction (FA-R6). */
export function recordStatusHistory(
  tx: DbTransaction,
  chapterAssignmentId: number,
  status: ChapterAssignmentStatus
) {
  return repo.insertStatusHistory(tx, chapterAssignmentId, status);
}

/** History for an assignee change another domain makes in its own transaction (FA-R6). */
export function recordUserAssignmentHistory(
  tx: DbTransaction,
  chapterAssignmentId: number,
  assignedUserId: number,
  role: 'drafter' | 'peer_checker',
  status: ChapterAssignmentStatus
) {
  return repo.insertUserAssignmentHistory(tx, chapterAssignmentId, assignedUserId, role, status);
}

export async function createChapterAssignment(data: CreateChapterAssignmentRequestData) {
  const result = await db.transaction(async (tx) => {
    try {
      const assignment = await repo.insert(data, tx);

      await repo.insertStatusHistory(tx, assignment.id, CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED);

      let shouldTriggerAi = false;
      if (assignment.assignedUserId) {
        await repo.insertUserAssignmentHistory(
          tx,
          assignment.id,
          assignment.assignedUserId,
          'drafter',
          CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED
        );
        shouldTriggerAi = true;
      }
      if (assignment.peerCheckerId) {
        await repo.insertUserAssignmentHistory(
          tx,
          assignment.id,
          assignment.peerCheckerId,
          'peer_checker',
          CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED
        );
      }

      return ok({
        response: await buildChapterAssignmentResponse(assignment, tx),
        shouldTriggerAi,
      });
    } catch (error) {
      logger.error({
        cause: error,
        message: 'Failed to create chapter assignment',
        context: { data },
      });
      return err(ErrorCode.INTERNAL_ERROR);
    }
  });

  if (!result.ok) {
    return result;
  }

  if (result.data.shouldTriggerAi) {
    const assignment = result.data.response;
    try {
      await aiSuggestionsService.handleChapterAssigned(
        assignment.projectUnitId,
        assignment.bibleId,
        assignment.bookId,
        assignment.chapterNumber
      );
    } catch (error) {
      logger.error({
        cause: error,
        message: 'Failed to enqueue AI suggestions after chapter assignment',
        context: {
          projectUnitId: assignment.projectUnitId,
          bibleId: assignment.bibleId,
          bookId: assignment.bookId,
          chapterNumber: assignment.chapterNumber,
        },
      });
    }
  }

  return ok(result.data.response);
}

/**
 * Bulk-create chapter assignments for a project unit from bible texts.
 * Internal cross-domain function called during project-unit setup —
 * returns raw records since this is never sent directly to a client.
 */
async function createChapterAssignmentForProjectUnitInTransaction(
  projectUnitId: number,
  bibleId: number,
  bookIds: number[],
  tx: DbTransaction
): Promise<ChapterAssignmentRecord[]> {
  const chapters = await repo.findChaptersForProjectUnit(bibleId, bookIds, tx);
  if (chapters.length === 0) return [];

  const records = chapters.map((c) => ({
    projectUnitId,
    bibleId: c.bibleId,
    bookId: c.bookId,
    chapterNumber: c.chapterNumber,
    assignedUserId: null,
    peerCheckerId: null,
  }));

  const inserted = await repo.insertMany(records, tx);
  if (inserted.length > 0) {
    const historyRecords = inserted.map((a) => ({
      chapterAssignmentId: a.id,
      status: CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED,
    }));
    await repo.insertManyStatusHistory(tx, historyRecords);
  }

  return inserted;
}

export async function createChapterAssignmentForProjectUnit(
  projectUnitId: number,
  bibleId: number,
  bookIds: number[],
  tx?: DbTransaction
) {
  try {
    const inserted = tx
      ? await createChapterAssignmentForProjectUnitInTransaction(
          projectUnitId,
          bibleId,
          bookIds,
          tx
        )
      : await db.transaction((transaction) =>
          createChapterAssignmentForProjectUnitInTransaction(
            projectUnitId,
            bibleId,
            bookIds,
            transaction
          )
        );

    return ok(inserted);
  } catch (error) {
    logger.error({
      cause: error,
      message: `Failed to create chapter assignments for project unit: ${error instanceof Error ? error.message : String(error)}`,
      stack: error instanceof Error ? error.stack : undefined,
      context: { projectUnitId, bibleId, bookIds },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function updateChapterAssignment(
  id: number,
  data: UpdateChapterAssignmentRequestData,
  externalTx?: DbTransaction
) {
  const exec = async (tx: DbTransaction) => {
    const current = await repo.findById(id, tx);
    if (!current) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);

    const finalData = applyAutoTransition(current, data);
    const updateData =
      data.assignedUserId !== undefined
        ? { ...finalData, hasClaimConflict: false, claimConflictUserId: null }
        : finalData;
    const updated = await repo.update(id, updateData, tx);
    if (!updated) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);

    await recordStatusChange(tx, current, updated);
    const shouldTriggerAi = await recordUserAssignmentChanges(tx, current, updated, data);

    const touched = await projectsService.touchProjectActivity(updated.projectUnitId, tx);
    if (!touched.ok) return touched;

    return ok({
      response: await buildChapterAssignmentResponse(updated, tx),
      shouldTriggerAi,
    });
  };

  let result;
  if (externalTx) {
    result = await exec(externalTx);
  } else {
    try {
      result = await runInTransaction(exec);
    } catch (error) {
      logger.error({
        cause: error,
        message: 'Failed to update chapter assignment',
        context: { chapterAssignmentId: id, data },
      });
      return err(ErrorCode.INTERNAL_ERROR);
    }
  }

  if (!result.ok) {
    return result;
  }

  if (result.data.shouldTriggerAi) {
    const assignment = result.data.response;
    try {
      await aiSuggestionsService.handleChapterAssigned(
        assignment.projectUnitId,
        assignment.bibleId,
        assignment.bookId,
        assignment.chapterNumber
      );
    } catch (error) {
      logger.error({
        cause: error,
        message: 'Failed to enqueue AI suggestions after updating user assignment',
        context: {
          projectUnitId: assignment.projectUnitId,
          bibleId: assignment.bibleId,
          bookId: assignment.bookId,
          chapterNumber: assignment.chapterNumber,
        },
      });
    }
  }

  return ok(result.data.response);
}

export async function submitChapterAssignment(chapterAssignmentId: number, userId: number) {
  const exec = async (tx: DbTransaction) => {
    const initial = await repo.findById(chapterAssignmentId, tx);
    if (!initial) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);

    const projectId = await repo.findProjectIdByUnitId(initial.projectUnitId, tx);
    if (!projectId) return err(ErrorCode.INTERNAL_ERROR);

    const lockResult = await lockProject(tx, projectId);
    if (!lockResult.ok) return lockResult;

    // Refresh assignment after lock to avoid stale status under concurrency.
    const current = await repo.findById(chapterAssignmentId, tx);
    if (!current) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);

    const stages = await readStagesSeeded(tx, projectId);

    const currentIndex = stages.findIndex((s) => s.defaultName === current.status);
    if (currentIndex === -1 || currentIndex >= stages.length - 1) {
      return err(ErrorCode.INVALID_STATUS_TRANSITION);
    }

    // #553: a passage in conflict holds the chapter back, for everyone including the PM.
    const noConflict = await assertNoOpenVerseConflict(chapterAssignmentId, tx);
    if (!noConflict.ok) return noConflict;

    const nextStatus = stages[currentIndex + 1].defaultName as ChapterAssignmentStatus;

    // Determine the snapshot user (who submitted it).
    // For peer check, it's the peer checker. For everything else, it's the assigned drafter.
    let snapshotUser = current.assignedUserId;
    if (current.status === CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK) {
      snapshotUser = current.peerCheckerId ?? userId;
    }

    const contentResult = await repo.getContent(tx, current);
    if (!contentResult.ok) return contentResult;

    if (current.status === CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK) {
      const submittedTime = new Date();
      const updated = await repo.submitPeerCheckIfEligible(
        chapterAssignmentId,
        userId,
        nextStatus,
        submittedTime,
        tx
      );
      if (!updated) {
        const latest = await repo.findById(chapterAssignmentId, tx);
        if (!latest) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
        return ok(await buildChapterAssignmentResponse(latest, tx));
      }

      await repo.insertSnapshot(tx, {
        chapterAssignmentId,
        status: current.status,
        assignedUserId: snapshotUser,
        content: contentResult.data,
      });
      await recordStatusChange(tx, current, updated);
      await recordUserAssignmentChanges(tx, current, updated, {
        peerCheckerId: updated.peerCheckerId,
        status: nextStatus,
        submittedTime,
      });
      const touched = await projectsService.touchProjectActivity(updated.projectUnitId, tx);
      if (!touched.ok) return touched;
      return ok(await buildChapterAssignmentResponse(updated, tx));
    }

    await repo.insertSnapshot(tx, {
      chapterAssignmentId,
      status: current.status,
      assignedUserId: snapshotUser,
      content: contentResult.data,
    });

    return updateChapterAssignment(
      chapterAssignmentId,
      { submittedTime: new Date(), status: nextStatus },
      tx
    );
  };

  try {
    return await runInTransaction(exec);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to submit chapter assignment',
      context: { chapterAssignmentId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export function deleteChapterAssignment(id: number) {
  return repo.remove(id);
}

/**
 * S6 (#552): someone else holds the chapter and it has left Draft, which means it is past
 * Draft in the workflow: Not started comes before Draft, so a rival claim there still flags
 * a conflict. A late claim flags no conflict, since the work has moved on, but still answers
 * 200 with the current stage and owner, so the app sends that claim's takes as alternates.
 */
function isPastDraftRival(
  assignment: { assignedUserId: number | null; status: string | null },
  userId: number
): boolean {
  return (
    assignment.assignedUserId != null &&
    assignment.assignedUserId !== userId &&
    assignment.status !== CHAPTER_ASSIGNMENT_STATUS.DRAFT &&
    assignment.status !== CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED
  );
}

export async function claimChapterAssignment(id: number, userId: number) {
  try {
    const result = await runInTransaction(async (tx) => {
      const { claimed, record } = await repo.claimIfUnassigned(id, userId, tx);

      if (claimed && record) {
        await repo.insertStatusHistory(tx, id, CHAPTER_ASSIGNMENT_STATUS.DRAFT);
        await repo.insertUserAssignmentHistory(
          tx,
          id,
          userId,
          'drafter',
          CHAPTER_ASSIGNMENT_STATUS.DRAFT
        );
        const activity = await projectsService.recordProjectAssignmentActivity(
          record.projectUnitId,
          tx
        );
        if (!activity.ok) return activity;
        return ok({
          response: await buildChapterAssignmentResponse(record, tx),
          shouldTriggerAi: true,
        });
      }

      const current = await repo.findById(id, tx);
      if (!current) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);

      // Same-user idempotency matches policy.claim (DRAFT only).
      if (isIdempotentSelfClaim(current, userId)) {
        return ok({
          response: await buildChapterAssignmentResponse(current, tx),
          shouldTriggerAi: false,
        });
      }
      if (current.assignedUserId === userId) {
        return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
      }
      if (isPastDraftRival(current, userId)) {
        return ok({
          response: await buildChapterAssignmentResponse(current, tx),
          shouldTriggerAi: false,
        });
      }

      const flagged = await repo.flagClaimConflict(id, userId, tx);
      if (flagged) {
        return ok({
          response: await buildChapterAssignmentResponse(flagged, tx),
          shouldTriggerAi: false,
        });
      }

      // CAS miss: deleted, reassigned to the caller, terminal, or raced under us.
      // Never return a conflict-shaped 200 for a write that did not happen.
      const latest = await repo.findById(id, tx);
      if (!latest) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
      if (isIdempotentSelfClaim(latest, userId)) {
        return ok({
          response: await buildChapterAssignmentResponse(latest, tx),
          shouldTriggerAi: false,
        });
      }
      if (latest.assignedUserId === userId) {
        return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
      }
      if (isPastDraftRival(latest, userId)) {
        return ok({
          response: await buildChapterAssignmentResponse(latest, tx),
          shouldTriggerAi: false,
        });
      }
      // Never synthesize a conflict from a CAS miss — only return what was
      // persisted. Retry once under READ COMMITTED if a rival assignee is still
      // visible; otherwise the durable write did not happen.
      if (latest.assignedUserId != null) {
        const retried = await repo.flagClaimConflict(id, userId, tx);
        if (retried) {
          return ok({
            response: await buildChapterAssignmentResponse(retried, tx),
            shouldTriggerAi: false,
          });
        }
        logger.warn({
          message: 'Claim conflict CAS missed twice with rival assignee still visible',
          context: { id, userId, assignedUserId: latest.assignedUserId, status: latest.status },
        });
      }
      return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
    });

    if (!result.ok) {
      return result;
    }

    if (result.data.shouldTriggerAi) {
      const assignment = result.data.response;
      try {
        await aiSuggestionsService.handleChapterAssigned(
          assignment.projectUnitId,
          assignment.bibleId,
          assignment.bookId,
          assignment.chapterNumber
        );
      } catch (error) {
        logger.error({
          cause: error,
          message: 'Failed to enqueue AI suggestions after chapter claim',
          context: {
            projectUnitId: assignment.projectUnitId,
            bibleId: assignment.bibleId,
            bookId: assignment.bookId,
            chapterNumber: assignment.chapterNumber,
          },
        });
      }
    }

    return ok(result.data.response);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to claim chapter assignment',
      context: { id, userId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function updateChapterAssignmentAiStatus(
  assignmentId: number,
  isAiEnabled: boolean
): Promise<Result<void>> {
  try {
    const result = await runInTransaction(async (tx) => {
      const assignment = await repo.findById(assignmentId, tx);
      if (!assignment) return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);

      if (assignment.isAiEnabled !== isAiEnabled) {
        await repo.update(assignmentId, { isAiEnabled }, tx);
      }
      return ok(assignment);
    });
    if (!result.ok) return result;

    if (isAiEnabled) {
      const { projectUnitId, bibleId, bookId, chapterNumber } = result.data;
      try {
        // Runs after the isAiEnabled update has committed (not inside a transaction);
        // catch errors so a failed AI trigger doesn't affect the already-saved status.
        await aiSuggestionsService.handleChapterAssigned(
          projectUnitId,
          bibleId,
          bookId,
          chapterNumber
        );
      } catch (error) {
        logger.error({
          cause: error,
          message: 'Failed to enqueue AI suggestions after toggling AI status',
          context: { projectUnitId, bibleId, bookId, chapterNumber },
        });
      }
    }

    return ok(undefined);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to toggle AI status for chapter assignment',
      context: { assignmentId, isAiEnabled },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
