import { createRoute } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { Buffer } from 'node:buffer';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import { jsonContent } from 'stoker/openapi/helpers';
import { createMessageObjectSchema } from 'stoker/openapi/schemas';

import { MAX_AUDIO_BYTES } from '@/domains/verse-audio/verse-audio.types';
import { isAudioStorageAvailable } from '@/lib/audio-storage';
import { getHttpStatus } from '@/lib/types';
import { authenticateUser } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import {
  requireChapterCommentAccess,
  requireSingleCommentAccess,
  requireThreadCommentAccess,
} from './comments-auth.middleware';
import * as commentsService from './comments.service';
import {
  audioCommentFormSchema,
  chapterAssignmentIdParamSchema,
  chapterCommentsResponseSchema,
  chapterCommentSummaryResponseSchema,
  COMMENT_ACTIONS,
  commentIdParamSchema,
  commentItemResponseSchema,
  commentThreadResponseSchema,
  createCommentReplyBodySchema,
  createCommentThreadBodySchema,
  deleteCommentResponseSchema,
  deleteThreadResponseSchema,
  listChapterCommentsQuerySchema,
  threadIdParamSchema,
} from './comments.types';

const commonErrorResponses = {
  [HttpStatusCodes.BAD_REQUEST]: jsonContent(
    createMessageObjectSchema('Invalid request'),
    'Invalid ID or request'
  ),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Access denied'),
  [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
    createMessageObjectSchema('Internal error'),
    'Could not load or update comments'
  ),
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
    createMessageObjectSchema('Unauthorized'),
    'Authentication required'
  ),
  [HttpStatusCodes.NOT_FOUND]: jsonContent(
    createMessageObjectSchema('Not found'),
    'Resource not found'
  ),
};

const listCommentsRoute = createRoute({
  tags: ['Comments'],
  method: 'get',
  path: '/chapter-assignments/{chapterAssignmentId}/comments',
  middleware: [authenticateUser, requireChapterCommentAccess()] as const,
  request: {
    params: chapterAssignmentIdParamSchema,
    query: listChapterCommentsQuerySchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      chapterCommentsResponseSchema,
      'Stage-scoped comments, stage selector summaries, and cross-chapter commentability'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Invalid request'),
      'Invalid stage filter'
    ),
  },
  summary: 'List comments for a chapter assignment',
});

server.openapi(listCommentsRoute, async (c) => {
  const user = c.get('user')!;
  const assignment = c.get('chapterAssignment')!;
  const { stage } = c.req.valid('query');

  const result = await commentsService.listChapterComments(
    assignment,
    { id: user.id, grants: user.grants },
    stage
  );
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.OK);
});

const summaryCommentsRoute = createRoute({
  tags: ['Comments'],
  method: 'get',
  path: '/chapter-assignments/{chapterAssignmentId}/comments/summary',
  middleware: [authenticateUser, requireChapterCommentAccess()] as const,
  request: {
    params: chapterAssignmentIdParamSchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(
      chapterCommentSummaryResponseSchema,
      'Open comment counts per chapter, verse, and pericope for drafting badges and stage warnings'
    ),
  },
  summary: 'Get open comment summary for a chapter assignment',
});

server.openapi(summaryCommentsRoute, async (c) => {
  const user = c.get('user')!;
  const assignment = c.get('chapterAssignment')!;

  const result = await commentsService.getChapterCommentSummary(assignment, {
    id: user.id,
    grants: user.grants,
  });
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.OK);
});

const createCommentRoute = createRoute({
  tags: ['Comments'],
  method: 'post',
  path: '/chapter-assignments/{chapterAssignmentId}/comments',
  middleware: [authenticateUser, requireChapterCommentAccess()] as const,
  request: {
    params: chapterAssignmentIdParamSchema,
    body: {
      content: {
        'application/json': {
          schema: createCommentThreadBodySchema,
        },
      },
      required: true,
    },
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.CREATED]: jsonContent(commentThreadResponseSchema, 'Created comment thread'),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Invalid target'),
      'Invalid verse or pericope target'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Caller cannot comment on target chapter'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Stage read-only'),
      'Target chapter stage cannot receive new comments'
    ),
  },
  summary: 'Create a verse or pericope comment thread',
});

server.openapi(createCommentRoute, async (c) => {
  const user = c.get('user')!;
  const assignment = c.get('chapterAssignment')!;
  const body = c.req.valid('json');

  const result = await commentsService.createCommentThread(
    assignment,
    { id: user.id, grants: user.grants },
    body
  );
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.CREATED);
});

const uploadAudioCommentRoute = createRoute({
  tags: ['Comments'],
  method: 'post',
  path: '/chapter-assignments/{chapterAssignmentId}/comments/audio',
  middleware: [
    authenticateUser,
    requireChapterCommentAccess(),
    bodyLimit({
      maxSize: MAX_AUDIO_BYTES + 64 * 1024, // Leave room for multipart headers.
      onError: (c) =>
        c.json({ message: 'Audio file exceeds the 30 MB limit' }, HttpStatusCodes.REQUEST_TOO_LONG),
    }),
  ] as const,
  request: {
    params: chapterAssignmentIdParamSchema,
    body: {
      content: {
        'multipart/form-data': {
          schema: audioCommentFormSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.CREATED]: jsonContent(
      commentThreadResponseSchema,
      'Created audio comment or reply'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad request'),
      'Missing/unsupported audio or invalid target'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Forbidden'),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Stage read-only'),
      'Target stage is read-only or thread is resolved'
    ),
    [HttpStatusCodes.REQUEST_TOO_LONG]: jsonContent(
      createMessageObjectSchema('Payload too large'),
      'Audio exceeds 30 MB'
    ),
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(
      createMessageObjectSchema('Storage unavailable'),
      'Audio storage is unavailable'
    ),
  },
  summary: 'Upload an audio comment or audio reply (mobile client parity)',
});

server.openapi(uploadAudioCommentRoute, async (c) => {
  if (!isAudioStorageAvailable()) {
    return c.json(
      { message: 'Audio storage service unavailable' },
      HttpStatusCodes.SERVICE_UNAVAILABLE
    );
  }

  const user = c.get('user')!;
  const assignment = c.get('chapterAssignment')!;
  const { file, ...fields } = c.req.valid('form');
  if (file instanceof File && file.size > MAX_AUDIO_BYTES) {
    return c.json(
      { message: 'Audio file exceeds the 30 MB limit' },
      HttpStatusCodes.REQUEST_TOO_LONG
    );
  }
  if (!(file instanceof File)) {
    return c.json({ message: 'Missing audio file' }, HttpStatusCodes.BAD_REQUEST);
  }
  const result = await commentsService.uploadAudioComment(
    assignment,
    { id: user.id, grants: user.grants },
    { ...fields, contentType: file.type, data: Buffer.from(await file.arrayBuffer()) }
  );
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.CREATED);
});

const replyCommentRoute = createRoute({
  tags: ['Comments'],
  method: 'post',
  path: '/comments/threads/{threadId}/replies',
  middleware: [authenticateUser, requireThreadCommentAccess(COMMENT_ACTIONS.REPLY)] as const,
  request: {
    params: threadIdParamSchema,
    body: {
      content: {
        'application/json': {
          schema: createCommentReplyBodySchema,
        },
      },
      required: true,
    },
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.CREATED]: jsonContent(commentItemResponseSchema, 'Created reply'),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Forbidden'),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Stage read-only'),
      'Cannot reply to a resolved or earlier-stage thread'
    ),
  },
  summary: 'Reply to a top-level comment thread',
});

server.openapi(replyCommentRoute, async (c) => {
  const user = c.get('user')!;
  const { threadId } = c.req.valid('param');
  const { body } = c.req.valid('json');

  const result = await commentsService.replyToThread(
    threadId,
    { id: user.id, grants: user.grants },
    body
  );
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.CREATED);
});

const resolveThreadRoute = createRoute({
  tags: ['Comments'],
  method: 'post',
  path: '/comments/threads/{threadId}/resolve',
  middleware: [authenticateUser, requireThreadCommentAccess(COMMENT_ACTIONS.RESOLVE)] as const,
  request: {
    params: threadIdParamSchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(commentThreadResponseSchema, 'Resolved comment thread'),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Forbidden'),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Stage read-only'),
      'Cannot resolve thread in an earlier stage'
    ),
  },
  summary: 'Resolve a comment thread',
});

server.openapi(resolveThreadRoute, async (c) => {
  const user = c.get('user')!;
  const { threadId } = c.req.valid('param');

  const result = await commentsService.resolveThread(threadId, {
    id: user.id,
    grants: user.grants,
  });
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.OK);
});

const reopenThreadRoute = createRoute({
  tags: ['Comments'],
  method: 'post',
  path: '/comments/threads/{threadId}/reopen',
  middleware: [authenticateUser, requireThreadCommentAccess(COMMENT_ACTIONS.REOPEN)] as const,
  request: {
    params: threadIdParamSchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(commentThreadResponseSchema, 'Reopened comment thread'),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Forbidden'),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Stage read-only'),
      'Cannot reopen thread in an earlier stage'
    ),
  },
  summary: 'Reopen a resolved comment thread',
});

server.openapi(reopenThreadRoute, async (c) => {
  const user = c.get('user')!;
  const { threadId } = c.req.valid('param');

  const result = await commentsService.reopenThread(threadId, {
    id: user.id,
    grants: user.grants,
  });
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.OK);
});

const deleteThreadRoute = createRoute({
  tags: ['Comments'],
  method: 'delete',
  path: '/comments/threads/{threadId}',
  middleware: [
    authenticateUser,
    requireThreadCommentAccess(COMMENT_ACTIONS.DELETE_THREAD),
  ] as const,
  request: {
    params: threadIdParamSchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(deleteThreadResponseSchema, 'Thread deleted'),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Forbidden'),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Stage read-only'),
      'Cannot delete thread in an earlier stage'
    ),
  },
  summary: 'Delete an entire comment thread and its replies',
});

server.openapi(deleteThreadRoute, async (c) => {
  const user = c.get('user')!;
  const { threadId } = c.req.valid('param');

  const result = await commentsService.deleteThread(threadId, {
    id: user.id,
    grants: user.grants,
  });
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.OK);
});

const deleteCommentRoute = createRoute({
  tags: ['Comments'],
  method: 'delete',
  path: '/comments/{commentId}',
  middleware: [authenticateUser, requireSingleCommentAccess()] as const,
  request: {
    params: commentIdParamSchema,
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(deleteCommentResponseSchema, 'Comment deleted'),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Forbidden'),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Conflict'),
      'Top-level comment has replies or stage is read-only'
    ),
  },
  summary: 'Delete a single comment or empty thread authored by the caller',
});

server.openapi(deleteCommentRoute, async (c) => {
  const user = c.get('user')!;
  const { commentId } = c.req.valid('param');

  const result = await commentsService.deleteComment(commentId, {
    id: user.id,
    grants: user.grants,
  });
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }
  return c.json(result.data, HttpStatusCodes.OK);
});
