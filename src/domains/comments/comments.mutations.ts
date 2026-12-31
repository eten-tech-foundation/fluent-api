import type { ChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import type { AppPolicyUser, DbTransaction, Result } from '@/lib/types';

import { runInTransaction } from '@/db/transaction';
import { getChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type { CreateCommentValues } from './comments.repository';
import type { ResolvedCommentTarget } from './comments.target-resolver';
import type {
  CommentItemResponse,
  CommentRow,
  CommentThreadResponse,
  CommentThreadRow,
  CreateTextCommentInput,
} from './comments.types';

import { hydrateThreads } from './comments.hydration';
import {
  canResolveOrDeleteThreadRole,
  CommentPolicy,
  isCommentableStage,
  resolveCommentAuthorRole,
} from './comments.policy';
import * as repo from './comments.repository';
import { resolveBookMeta, resolveCommentTarget } from './comments.target-resolver';

type Payload = Pick<
  CreateCommentValues,
  'mediaType' | 'body' | 'storageObjectId' | 'contentType' | 'sizeBytes' | 'durationSeconds'
>;

function textPayload(body: string): Payload {
  return {
    mediaType: 'text',
    body,
    storageObjectId: null,
    contentType: null,
    sizeBytes: null,
    durationSeconds: null,
  };
}

interface ThreadSnapshot {
  thread: CommentThreadRow;
  comments: CommentRow[];
  owning: ChapterAssignmentWithAuthContext;
}

async function present(
  snapshot: ThreadSnapshot,
  policyUser: AppPolicyUser
): Promise<Result<CommentThreadResponse>> {
  const { thread, comments, owning } = snapshot;
  const [response] = await hydrateThreads({
    threads: [thread],
    comments,
    viewedAssignment: owning,
    policyUser,
    book: await resolveBookMeta(owning.bookId),
    isSelectedStageCurrent: true,
  });
  return response ? ok(response) : err(ErrorCode.INTERNAL_ERROR);
}

// Resolving the reference or uploading a recording can take time. Recheck the
// owning assignment inside the write transaction, including on the audio path.
export async function saveNewThread(
  target: ResolvedCommentTarget,
  user: AppPolicyUser,
  payload: Payload,
  expectedStage?: string
): Promise<Result<CommentThreadResponse>> {
  const { owningAssignment, ...anchor } = target;
  const created = await runInTransaction(async (tx) => {
    const current = await getChapterAssignmentWithAuthContext(owningAssignment.id, user.id, tx);
    if (!current.ok) return current;
    const owning = current.data;
    if (!CommentPolicy.view(user, owning, owning.isProjectMember))
      return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
    if (
      owning.status !== owningAssignment.status ||
      (expectedStage && owning.status !== expectedStage) ||
      !CommentPolicy.create(user, owning, owning.isProjectMember)
    )
      return err(ErrorCode.COMMENT_STAGE_READ_ONLY);

    const { thread, comment } = await repo.createThreadWithTopLevelComment(
      {
        ...anchor,
        chapterAssignmentId: owning.id,
        workflowStage: owning.status,
      },
      { ...payload, authorId: user.id, authorRole: resolveCommentAuthorRole(user, owning) },
      tx
    );
    return ok({ thread, comments: [comment], owning });
  });
  return created.ok ? present(created.data, user) : created;
}

export async function createCommentThread(
  viewedAssignment: ChapterAssignmentWithAuthContext,
  policyUser: AppPolicyUser,
  input: CreateTextCommentInput
): Promise<Result<CommentThreadResponse>> {
  try {
    const resolved = await resolveCommentTarget(viewedAssignment, policyUser, input);
    if (!resolved.ok) return resolved;
    return await saveNewThread(
      resolved.data,
      policyUser,
      textPayload(input.body),
      input.expectedStage
    );
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to create comment thread',
      context: { chapterAssignmentId: viewedAssignment.id },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

// All changes to a thread, including replies, serialize on its row. A root
// deletion therefore counts replies only after any competing reply commits.
async function lockThread(threadId: number, user: AppPolicyUser, tx: DbTransaction) {
  const thread = await repo.lockThreadForUpdate(threadId, tx);
  if (!thread) return err(ErrorCode.COMMENT_THREAD_NOT_FOUND);
  const owner = await getChapterAssignmentWithAuthContext(thread.chapterAssignmentId, user.id, tx);
  if (!owner.ok) return owner;
  if (!CommentPolicy.view(user, owner.data, owner.data.isProjectMember))
    return err(ErrorCode.COMMENT_THREAD_NOT_FOUND);
  return ok({ thread, owning: owner.data });
}

export async function saveReply(
  threadId: number,
  user: AppPolicyUser,
  payload: Payload
): Promise<Result<{ thread: CommentThreadResponse; replyId: number }>> {
  const inserted = await runInTransaction(async (tx) => {
    const locked = await lockThread(threadId, user, tx);
    if (!locked.ok) return locked;
    const { thread, owning } = locked.data;
    if (!CommentPolicy.reply(user, owning, owning.isProjectMember, thread.workflowStage))
      return err(ErrorCode.COMMENT_STAGE_READ_ONLY);
    if (thread.resolvedAt !== null) return err(ErrorCode.COMMENT_STATUS_CONFLICT);
    const reply = await repo.insertReply(
      {
        ...payload,
        threadId,
        authorId: user.id,
        authorRole: resolveCommentAuthorRole(user, owning),
      },
      tx
    );
    const comments = await repo.findCommentsByThreadIds([threadId], tx);
    return ok({ thread, owning, comments, replyId: reply.id });
  });
  if (!inserted.ok) return inserted;
  const result = await present(inserted.data, user);
  return result.ok ? ok({ thread: result.data, replyId: inserted.data.replyId }) : result;
}

export async function replyToThread(
  threadId: number,
  user: AppPolicyUser,
  body: string
): Promise<Result<CommentItemResponse>> {
  try {
    const result = await saveReply(threadId, user, textPayload(body));
    if (!result.ok) return result;
    const reply = result.data.thread.replies.find((r) => r.id === result.data.replyId);
    return reply ? ok(reply) : err(ErrorCode.INTERNAL_ERROR);
  } catch (error) {
    logger.error({ cause: error, message: 'Failed to reply to thread', context: { threadId } });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

async function setResolved(
  threadId: number,
  user: AppPolicyUser,
  resolve: boolean
): Promise<Result<CommentThreadResponse>> {
  try {
    const result = await runInTransaction(async (tx) => {
      const locked = await lockThread(threadId, user, tx);
      if (!locked.ok) return locked;
      const { thread, owning } = locked.data;
      const allowed = resolve
        ? canResolveOrDeleteThreadRole(user, owning)
        : await repo.hasUserCommentedInThread(threadId, user.id, tx);
      if (!allowed) return err(ErrorCode.FORBIDDEN);
      if (!isCommentableStage(owning.status) || thread.workflowStage !== owning.status)
        return err(ErrorCode.COMMENT_STAGE_READ_ONLY);
      const updated =
        resolve === (thread.resolvedAt !== null)
          ? thread
          : resolve
            ? await repo.markThreadResolved(threadId, user.id, tx)
            : await repo.reopenThreadById(threadId, tx);
      if (!updated) return err(ErrorCode.COMMENT_THREAD_NOT_FOUND);
      const comments = await repo.findCommentsByThreadIds([threadId], tx);
      return ok({ thread: updated, owning, comments });
    });
    return result.ok ? await present(result.data, user) : result;
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to update thread status',
      context: { threadId, resolve },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export function resolveThread(threadId: number, user: AppPolicyUser) {
  return setResolved(threadId, user, true);
}

export function reopenThread(threadId: number, user: AppPolicyUser) {
  return setResolved(threadId, user, false);
}

export async function deleteThread(
  threadId: number,
  user: AppPolicyUser
): Promise<Result<{ deleted: boolean; threadId: number }>> {
  try {
    return await runInTransaction(async (tx) => {
      const locked = await lockThread(threadId, user, tx);
      if (!locked.ok) return locked;
      const { thread, owning } = locked.data;
      if (!canResolveOrDeleteThreadRole(user, owning)) return err(ErrorCode.FORBIDDEN);
      if (!CommentPolicy.deleteThread(user, owning, owning.isProjectMember, thread.workflowStage))
        return err(ErrorCode.COMMENT_STAGE_READ_ONLY);
      await repo.deleteThreadById(threadId, tx);
      return ok({ deleted: true, threadId });
    });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to delete comment thread',
      context: { threadId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function deleteComment(
  commentId: number,
  user: AppPolicyUser
): Promise<
  Result<{ deleted: boolean; commentId: number; threadId: number; threadDeleted: boolean }>
> {
  try {
    return await runInTransaction(async (tx) => {
      const comment = await repo.findCommentById(commentId, tx);
      if (!comment) return err(ErrorCode.COMMENT_NOT_FOUND);
      const locked = await lockThread(comment.threadId, user, tx);
      if (!locked.ok) return locked;
      const { thread, owning } = locked.data;
      if (comment.authorId !== user.id) return err(ErrorCode.FORBIDDEN);
      if (!isCommentableStage(owning.status) || thread.workflowStage !== owning.status)
        return err(ErrorCode.COMMENT_STAGE_READ_ONLY);
      const replies = comment.isTopLevel ? await repo.countRepliesInThread(thread.id, tx) : 0;
      if (
        !CommentPolicy.deleteComment(
          user,
          owning,
          owning.isProjectMember,
          comment,
          thread.workflowStage,
          replies
        )
      )
        return err(ErrorCode.COMMENT_HAS_REPLIES);
      if (comment.isTopLevel) await repo.deleteThreadById(thread.id, tx);
      else if (!(await repo.deleteSingleCommentById(commentId, tx)))
        return err(ErrorCode.COMMENT_NOT_FOUND);
      return ok({
        deleted: true,
        commentId,
        threadId: thread.id,
        threadDeleted: comment.isTopLevel,
      });
    });
  } catch (error) {
    logger.error({ cause: error, message: 'Failed to delete comment', context: { commentId } });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
