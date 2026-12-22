import type { ChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import type { AppPolicyUser, Result } from '@/lib/types';

import {
  getAssignmentsWithAuthByUnitBookChapters,
  getChapterAssignmentWithAuthContext,
  getStageHistoryForAssignment,
} from '@/domains/chapter-assignments/chapter-assignments.service';
import { listChapterPericopeSpans } from '@/domains/pericopes/pericopes.service';
import { getWorkflowStagesByProjectId } from '@/domains/projects/workflow-stages/workflow-stages.service';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  ChapterCommentsResponse,
  ChapterCommentSummaryResponse,
  CommentRow,
  CommentThreadResponse,
  CommentThreadRow,
} from './comments.types';

import { hydrateThreads } from './comments.hydration';
import { CommentPolicy } from './comments.policy';
import * as repo from './comments.repository';
import {
  buildStageDescriptorMap,
  buildStageSummaries,
  resolveStageDescriptor,
} from './comments.stages';
import { resolveBookMeta } from './comments.target-resolver';

export { uploadAudioComment } from './comments.audio-upload';
export {
  createCommentThread,
  deleteComment,
  deleteThread,
  reopenThread,
  replyToThread,
  resolveThread,
} from './comments.mutations';

interface ThreadAuthContext {
  thread: Pick<CommentThreadRow, 'id' | 'workflowStage'>;
  owningAssignment: ChapterAssignmentWithAuthContext;
  hasCommentedInThread: boolean;
}

interface CommentAuthContext {
  comment: Pick<CommentRow, 'id' | 'authorId'>;
  thread: Pick<CommentThreadRow, 'id' | 'workflowStage'>;
  owningAssignment: ChapterAssignmentWithAuthContext;
}

export async function getThreadAuthContext(
  threadId: number,
  userId: number,
  checkParticipation: boolean
): Promise<Result<ThreadAuthContext>> {
  try {
    const thread = await repo.findThreadById(threadId);
    if (!thread) return err(ErrorCode.COMMENT_THREAD_NOT_FOUND);

    const [assignmentResult, hasCommentedInThread] = await Promise.all([
      getChapterAssignmentWithAuthContext(thread.chapterAssignmentId, userId),
      checkParticipation ? repo.hasUserCommentedInThread(threadId, userId) : false,
    ]);
    if (!assignmentResult.ok) return assignmentResult;

    return ok({ thread, owningAssignment: assignmentResult.data, hasCommentedInThread });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to load thread auth context',
      context: { threadId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function getCommentAuthContext(
  commentId: number,
  userId: number
): Promise<Result<CommentAuthContext>> {
  try {
    const comment = await repo.findCommentById(commentId);
    if (!comment) return err(ErrorCode.COMMENT_NOT_FOUND);

    const thread = await repo.findThreadById(comment.threadId);
    if (!thread) return err(ErrorCode.COMMENT_NOT_FOUND);

    const assignmentResult = await getChapterAssignmentWithAuthContext(
      thread.chapterAssignmentId,
      userId
    );
    if (!assignmentResult.ok) return assignmentResult;

    return ok({ comment, thread, owningAssignment: assignmentResult.data });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to load comment auth context',
      context: { commentId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

async function resolveIntersectingChapterContext(
  assignment: ChapterAssignmentWithAuthContext,
  policyUser: AppPolicyUser
) {
  const spansResult = await listChapterPericopeSpans(
    assignment.projectId,
    assignment.bookId,
    assignment.chapterNumber
  );
  if (!spansResult.ok) return spansResult;

  const sharedVerses = new Map<number, number[]>();
  for (const span of spansResult.data) {
    for (const { chapterNumber, verseNumber } of span.verses) {
      if (chapterNumber === assignment.chapterNumber) continue;
      const verses = sharedVerses.get(chapterNumber) ?? [];
      verses.push(verseNumber);
      sharedVerses.set(chapterNumber, verses);
    }
  }

  const chapterCommentability: Record<string, boolean> = {
    [String(assignment.chapterNumber)]: CommentPolicy.canCommentInChapter(
      policyUser,
      assignment,
      assignment.isProjectMember
    ),
  };

  let adjacentAssignments: ChapterAssignmentWithAuthContext[] = [];
  if (sharedVerses.size > 0) {
    const assignmentsResult = await getAssignmentsWithAuthByUnitBookChapters(
      assignment.projectUnitId,
      assignment.bibleId,
      assignment.bookId,
      [...sharedVerses.keys()],
      policyUser.id
    );
    if (!assignmentsResult.ok) return assignmentsResult;
    adjacentAssignments = assignmentsResult.data.filter((neighbor) =>
      CommentPolicy.view(policyUser, neighbor, neighbor.isProjectMember)
    );
    const byChapter = new Map(adjacentAssignments.map((a) => [a.chapterNumber, a]));
    for (const chapterNumber of sharedVerses.keys()) {
      const neighbor = byChapter.get(chapterNumber);
      chapterCommentability[String(chapterNumber)] = neighbor
        ? CommentPolicy.canCommentInChapter(policyUser, neighbor, neighbor.isProjectMember)
        : false;
    }
  }

  const scope = {
    assignmentId: assignment.id,
    chapterNumber: assignment.chapterNumber,
    neighbors: adjacentAssignments.map((neighbor) => ({
      assignmentId: neighbor.id,
      verseNumbers: sharedVerses.get(neighbor.chapterNumber) ?? [],
    })),
  };
  return ok({ chapterCommentability, adjacentAssignments, scope });
}

export async function listChapterComments(
  viewedAssignment: ChapterAssignmentWithAuthContext,
  policyUser: AppPolicyUser,
  requestedStage?: string
): Promise<Result<ChapterCommentsResponse>> {
  try {
    const [stages, statusHistory, countRows, book, context] = await Promise.all([
      getWorkflowStagesByProjectId(viewedAssignment.projectId),
      getStageHistoryForAssignment(viewedAssignment.id),
      repo.getStageThreadCounts(viewedAssignment.id),
      resolveBookMeta(viewedAssignment.bookId),
      resolveIntersectingChapterContext(viewedAssignment, policyUser),
    ]);

    if (!context.ok) return context;
    const intersecting = context.data;
    const stageMap = buildStageDescriptorMap(stages);
    const stageSummaries = buildStageSummaries({
      currentStageId: viewedAssignment.status,
      stageMap,
      statusHistory,
      countRows,
    });

    const selectedStageId = requestedStage ?? viewedAssignment.status;
    const isKnownStage =
      selectedStageId === viewedAssignment.status ||
      stageSummaries.some((s) => s.id === selectedStageId);
    if (!isKnownStage) {
      return err(ErrorCode.COMMENT_TARGET_INVALID);
    }

    const isSelectedStageCurrent = selectedStageId === viewedAssignment.status;
    const rows = await repo.findChapterThreads(
      intersecting.scope,
      isSelectedStageCurrent ? undefined : selectedStageId
    );
    const comments = await repo.findCommentsByThreadIds(rows.map((row) => row.id));
    const hydrated = await hydrateThreads({
      threads: rows,
      comments,
      viewedAssignment,
      adjacentAssignments: intersecting.adjacentAssignments,
      policyUser,
      book,
      isSelectedStageCurrent,
    });
    const threads: CommentThreadResponse[] = [];
    const adjacentThreads: CommentThreadResponse[] = [];
    for (const thread of hydrated) {
      if (thread.targetType === 'verse' && thread.chapterAssignmentId !== viewedAssignment.id) {
        adjacentThreads.push(thread);
      } else {
        threads.push(thread);
      }
    }

    const currentMeta = resolveStageDescriptor(viewedAssignment.status, stageMap);
    const selectedMeta = resolveStageDescriptor(selectedStageId, stageMap);
    const openThreadCount = stageSummaries.find((s) => s.isCurrent)?.openThreadCount ?? 0;

    return ok({
      chapterAssignmentId: viewedAssignment.id,
      projectUnitId: viewedAssignment.projectUnitId,
      bookId: viewedAssignment.bookId,
      bookName: book.name,
      bookCode: book.code,
      chapterNumber: viewedAssignment.chapterNumber,
      currentStage: { id: currentMeta.id, label: currentMeta.label },
      selectedStage: {
        id: selectedMeta.id,
        label: selectedMeta.label,
        isCurrent: isSelectedStageCurrent,
      },
      canComment:
        isSelectedStageCurrent &&
        CommentPolicy.canCommentInChapter(
          policyUser,
          viewedAssignment,
          viewedAssignment.isProjectMember
        ),
      openThreadCount,
      stages: stageSummaries,
      threads,
      adjacentThreads,
      chapterStages: Object.fromEntries(
        [viewedAssignment, ...intersecting.adjacentAssignments].map((a) => [
          a.chapterNumber,
          a.status,
        ])
      ),
      chapterCommentability: intersecting.chapterCommentability,
    });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to list chapter comments',
      context: { chapterAssignmentId: viewedAssignment.id, userId: policyUser.id },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function getChapterCommentSummary(
  viewedAssignment: ChapterAssignmentWithAuthContext,
  policyUser: AppPolicyUser
): Promise<Result<ChapterCommentSummaryResponse>> {
  try {
    const [stages, book, context] = await Promise.all([
      getWorkflowStagesByProjectId(viewedAssignment.projectId),
      resolveBookMeta(viewedAssignment.bookId),
      resolveIntersectingChapterContext(viewedAssignment, policyUser),
    ]);

    if (!context.ok) return context;
    const intersecting = context.data;
    const stageMap = buildStageDescriptorMap(stages);
    const currentMeta = resolveStageDescriptor(viewedAssignment.status, stageMap);

    const byVerse: Record<string, number> = {};
    const byPericope: ChapterCommentSummaryResponse['byPericope'] = {};

    const byAdjacentVerse: Record<string, number> = {};
    const targets = await repo.countOpenThreadsByTarget(intersecting.scope);
    let openThreadCount = 0;
    for (const target of targets) {
      const owned = target.chapterAssignmentId === viewedAssignment.id;
      if (owned) openThreadCount += target.count;
      if (target.targetType === 'verse') {
        const ref = `${target.startChapterNumber}:${target.startVerseNumber}`;
        if (owned) byVerse[target.startVerseNumber] = target.count;
        else byAdjacentVerse[ref] = target.count;
      } else if (
        target.pericopeNumber !== null &&
        target.startChapterNumber <= viewedAssignment.chapterNumber &&
        target.endChapterNumber >= viewedAssignment.chapterNumber
      ) {
        byPericope[target.pericopeNumber] = {
          openThreadCount: target.count,
          isOwnedByCurrentChapter: owned,
          startChapterNumber: target.startChapterNumber,
        };
      }
    }

    return ok({
      chapterAssignmentId: viewedAssignment.id,
      projectUnitId: viewedAssignment.projectUnitId,
      bookId: viewedAssignment.bookId,
      bookName: book.name,
      chapterNumber: viewedAssignment.chapterNumber,
      currentStage: { id: currentMeta.id, label: currentMeta.label },
      openThreadCount,
      byVerse,
      byAdjacentVerse,
      byPericope,
      canComment: CommentPolicy.canCommentInChapter(
        policyUser,
        viewedAssignment,
        viewedAssignment.isProjectMember
      ),
      adjacentChapterCommentability: intersecting.chapterCommentability,
    });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to compute chapter comment summary',
      context: { chapterAssignmentId: viewedAssignment.id, userId: policyUser.id },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
