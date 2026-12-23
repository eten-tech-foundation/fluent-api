import { createMiddleware } from 'hono/factory';
import * as HttpStatusCodes from 'stoker/http-status-codes';

import type { AppEnv } from '@/server/context.types';

import { getChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import { MAX_POSTGRES_INT } from '@/lib/constants';
import { getHttpStatus } from '@/lib/types';

import type { CommentAction } from './comments.types';

import { canResolveOrDeleteThreadRole, CommentPolicy, isCommentableStage } from './comments.policy';
import * as commentsService from './comments.service';
import { COMMENT_ACTIONS } from './comments.types';

export function requireChapterCommentAccess(paramName = 'chapterAssignmentId') {
  return createMiddleware<AppEnv>(async (c, next) => {
    const user = c.get('user')!;
    const chapterAssignmentId = Number(c.req.param(paramName));
    if (
      !Number.isInteger(chapterAssignmentId) ||
      chapterAssignmentId <= 0 ||
      chapterAssignmentId > MAX_POSTGRES_INT
    ) {
      return c.json({ message: 'Missing chapter assignment ID' }, HttpStatusCodes.BAD_REQUEST);
    }

    const result = await getChapterAssignmentWithAuthContext(chapterAssignmentId, user.id);
    if (!result.ok) {
      return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
    }

    const ctx = result.data;
    const policyUser = { id: user.id, grants: user.grants };
    if (!CommentPolicy.view(policyUser, ctx, ctx.isProjectMember)) {
      return c.json({ message: 'Chapter assignment not found' }, HttpStatusCodes.NOT_FOUND);
    }

    c.set('chapterAssignment', ctx);
    return next();
  });
}

export function requireThreadCommentAccess(action: CommentAction, paramName = 'threadId') {
  return createMiddleware<AppEnv>(async (c, next) => {
    const user = c.get('user')!;
    const threadId = Number(c.req.param(paramName));
    if (!Number.isInteger(threadId) || threadId <= 0 || threadId > MAX_POSTGRES_INT) {
      return c.json({ message: 'Missing comment thread ID' }, HttpStatusCodes.BAD_REQUEST);
    }

    const result = await commentsService.getThreadAuthContext(
      threadId,
      user.id,
      action === COMMENT_ACTIONS.REOPEN
    );
    if (!result.ok) {
      return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
    }

    const { thread, owningAssignment, hasCommentedInThread } = result.data;
    const policyUser = { id: user.id, grants: user.grants };

    if (!CommentPolicy.view(policyUser, owningAssignment, owningAssignment.isProjectMember)) {
      return c.json({ message: 'Comment thread not found' }, HttpStatusCodes.NOT_FOUND);
    }

    let actorAllowed = false;
    switch (action) {
      case COMMENT_ACTIONS.REPLY:
        actorAllowed = true;
        break;
      case COMMENT_ACTIONS.RESOLVE:
      case COMMENT_ACTIONS.DELETE_THREAD:
        actorAllowed = canResolveOrDeleteThreadRole(policyUser, owningAssignment);
        break;
      case COMMENT_ACTIONS.REOPEN:
        actorAllowed = hasCommentedInThread;
        break;
    }

    if (!actorAllowed) {
      return c.json({ message: 'Forbidden' }, HttpStatusCodes.FORBIDDEN);
    }

    const stageLocked =
      !isCommentableStage(owningAssignment.status) ||
      thread.workflowStage !== owningAssignment.status;

    if (stageLocked) {
      return c.json(
        { message: 'Comments from an earlier workflow stage are read-only' },
        HttpStatusCodes.CONFLICT
      );
    }

    return next();
  });
}

export function requireSingleCommentAccess(paramName = 'commentId') {
  return createMiddleware<AppEnv>(async (c, next) => {
    const user = c.get('user')!;
    const commentId = Number(c.req.param(paramName));
    if (!Number.isInteger(commentId) || commentId <= 0 || commentId > MAX_POSTGRES_INT) {
      return c.json({ message: 'Missing comment ID' }, HttpStatusCodes.BAD_REQUEST);
    }

    const result = await commentsService.getCommentAuthContext(commentId, user.id);
    if (!result.ok) {
      return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
    }

    const { comment, thread, owningAssignment } = result.data;
    const policyUser = { id: user.id, grants: user.grants };

    if (!CommentPolicy.view(policyUser, owningAssignment, owningAssignment.isProjectMember)) {
      return c.json({ message: 'Comment not found' }, HttpStatusCodes.NOT_FOUND);
    }

    if (comment.authorId !== user.id) {
      return c.json({ message: 'Forbidden' }, HttpStatusCodes.FORBIDDEN);
    }

    if (
      !isCommentableStage(owningAssignment.status) ||
      thread.workflowStage !== owningAssignment.status
    ) {
      return c.json(
        { message: 'Comments from an earlier workflow stage are read-only' },
        HttpStatusCodes.CONFLICT
      );
    }

    return next();
  });
}
