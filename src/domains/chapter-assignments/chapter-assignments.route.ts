import { createRoute, z } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent, jsonContentRequired } from 'stoker/openapi/helpers';
import { createMessageObjectSchema } from 'stoker/openapi/schemas';

import * as projectHandler from '@/domains/projects/projects.service';
import { PERMISSIONS } from '@/lib/permissions';
import { ErrorCode, getHttpStatus } from '@/lib/types';
import { authenticateUser, requirePermission } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import { requireChapterAssignmentAccess } from './chapter-assignment-auth.middleware';
import { ChapterAssignmentPolicy } from './chapter-assignments.policy';
import * as chapterAssignmentService from './chapter-assignments.service';
import {
  CHAPTER_ASSIGNMENT_ACTIONS,
  chapterAssignmentResponseSchema,
  updateChapterAssignmentAiStatusSchema,
} from './chapter-assignments.types';

const chapterAssignmentIdParam = z.object({
  chapterAssignmentId: z.coerce.number().int().positive(),
});

// ─── POST /chapter-assignments ────────────────────────────────────────────────

const createChapterAssignmentRoute = createRoute({
  tags: ['Chapter Assignments'],
  method: 'post',
  path: '/chapter-assignments',
  middleware: [authenticateUser, requirePermission(PERMISSIONS.CONTENT_ASSIGN)] as const,
  request: {
    body: jsonContent(
      z.object({
        projectUnitId: z.number().int(),
        bibleId: z.number().int(),
        bookId: z.number().int(),
        chapterNumber: z.number().int(),
        assignedUserId: z.number().int().optional(),
        peerCheckerId: z.number().int().optional(),
      }),
      'Chapter assignment data'
    ),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(
      chapterAssignmentResponseSchema,
      'The created chapter assignment'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad Request'),
      'Validation error'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Permission denied'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Project unit or project not found'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Create a new chapter assignment',
  description: 'Creates a new chapter assignment.',
});

server.openapi(createChapterAssignmentRoute, async (c) => {
  const requestData = c.req.valid('json');
  const user = c.get('user')!;
  const policyUser = { id: user.id, grants: user.grants };

  const unitResult = await projectHandler.getProjectIdByUnitId(requestData.projectUnitId);
  if (!unitResult.ok) {
    return c.json({ message: 'Project unit not found' }, HttpStatusCodes.NOT_FOUND);
  }

  const projectResult = await projectHandler.getProjectById(unitResult.data.projectId);
  if (!projectResult.ok) {
    return c.json({ message: 'Project not found' }, HttpStatusCodes.NOT_FOUND);
  }

  if (
    !ChapterAssignmentPolicy.create(
      policyUser,
      projectResult.data.organization,
      projectResult.data.id
    )
  ) {
    return c.json(
      { message: 'Forbidden: You do not have permission to create assignments.' },
      HttpStatusCodes.FORBIDDEN
    );
  }

  const result = await chapterAssignmentService.createChapterAssignment(requestData);
  if (result.ok) return c.json(result.data, HttpStatusCodes.CREATED);
  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── PATCH /chapter-assignments/:chapterAssignmentId ─────────────────────────

const updateChapterAssignmentRoute = createRoute({
  tags: ['Chapter Assignments'],
  method: 'patch',
  path: '/chapter-assignments/{chapterAssignmentId}',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.CONTENT_ASSIGN),
    requireChapterAssignmentAccess(CHAPTER_ASSIGNMENT_ACTIONS.UPDATE),
  ] as const,
  request: {
    params: chapterAssignmentIdParam,
    body: jsonContent(
      z.object({
        assignedUserId: z.number().int(),
        peerCheckerId: z.number().int(),
      }),
      'Users to assign to the chapter assignment.'
    ),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      chapterAssignmentResponseSchema,
      'The updated chapter assignment'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad Request'),
      'Validation error'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Permission denied'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Chapter assignment not found'
    ),
  },
  summary: 'Update a chapter assignment',
  description: 'Updates a chapter assignment.',
});

server.openapi(updateChapterAssignmentRoute, async (c) => {
  const { chapterAssignmentId } = c.req.valid('param');
  const requestData = c.req.valid('json');

  const result = await chapterAssignmentService.updateChapterAssignment(
    chapterAssignmentId,
    requestData
  );
  if (result.ok) return c.json(result.data, HttpStatusCodes.OK);
  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── PATCH /chapter-assignments/:chapterAssignmentId/submit ──────────────────

const submitChapterAssignmentRoute = createRoute({
  tags: ['Chapter Assignments'],
  method: 'patch',
  path: '/chapter-assignments/{chapterAssignmentId}/submit',
  middleware: [
    authenticateUser,
    requireChapterAssignmentAccess(CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT),
  ] as const,
  request: { params: chapterAssignmentIdParam },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      chapterAssignmentResponseSchema,
      'The submitted chapter assignment'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad Request'),
      'Invalid status transition'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Permission denied'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Chapter assignment not found'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.CONFLICT),
      'A passage of the chapter is in conflict. The body is `{ message }`; the internal error code is CHAPTER_ASSIGNMENT_HAS_CONFLICT and is not sent in the body. The stage does not change, for anyone including the PM, until every conflicted passage is resolved.'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Submit a chapter assignment',
  description:
    'Advances chapter assignment to next stage: draft → peer_check → community_review → linguist_check → theological_check → consultant_check → complete. Refused with 409 while any passage of the chapter is in conflict.',
});

server.openapi(submitChapterAssignmentRoute, async (c) => {
  const { chapterAssignmentId } = c.req.valid('param');
  const user = c.get('user')!;

  const result = await chapterAssignmentService.submitChapterAssignment(
    chapterAssignmentId,
    user.id
  );
  if (result.ok) return c.json(result.data, HttpStatusCodes.OK);

  if (result.error.code === ErrorCode.INVALID_STATUS_TRANSITION) {
    return c.json({ message: result.error.message }, HttpStatusCodes.BAD_REQUEST);
  }

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── POST /chapter-assignments/:chapterAssignmentId/claim ────────────────────

const claimChapterAssignmentRoute = createRoute({
  tags: ['Chapter Assignments'],
  method: 'post',
  path: '/chapter-assignments/{chapterAssignmentId}/claim',
  middleware: [
    authenticateUser,
    requireChapterAssignmentAccess(CHAPTER_ASSIGNMENT_ACTIONS.CLAIM),
  ] as const,
  request: { params: chapterAssignmentIdParam },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      chapterAssignmentResponseSchema,
      'Claim result: clean claim, same-user DRAFT idempotent retry, durable conflict on a rival NOT_STARTED or DRAFT assignment (hasClaimConflict=true; claimConflictUserId=first losing claimant; assignedUserId unchanged), or, past DRAFT, the current status and assignee with no conflict flagged'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad Request'),
      'Invalid or missing chapterAssignmentId path param'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Inactive user, or claim denied on an assignment the caller can view (content:assign, missing content:update, same-user non-DRAFT, or rival holds complete/terminal work)'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'No assignment for this id, the caller cannot view it, or the claim was not applied because the assignment changed during the request. Not the another-user conflict response.'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Translator self-claim on first recording',
  description:
    '200 is a clean claim, a same-user DRAFT retry, a conflict when another user holds the chapter in NOT_STARTED or DRAFT (hasClaimConflict; claimConflictUserId = first losing claimant; assignee unchanged), or, when another user holds work past DRAFT and before complete, the current status and assignee with no conflict flagged. 403 is a claim denied on an assignment the caller can view (content:assign, missing content:update, same user past DRAFT, rival on complete). 404 is a missing id, an assignment the caller cannot view, or a claim not applied because the assignment changed during the request. Permissions are unchanged.',
});

server.openapi(claimChapterAssignmentRoute, async (c) => {
  const { chapterAssignmentId } = c.req.valid('param');
  const user = c.get('user')!;

  const result = await chapterAssignmentService.claimChapterAssignment(
    chapterAssignmentId,
    user.id
  );
  if (result.ok) return c.json(result.data, HttpStatusCodes.OK);
  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── GET /chapter-assignments/:chapterAssignmentId ────────────────────────────

const getChapterAssignmentRoute = createRoute({
  tags: ['Chapter Assignments'],
  method: 'get',
  path: '/chapter-assignments/{chapterAssignmentId}',
  middleware: [
    authenticateUser,
    requireChapterAssignmentAccess(CHAPTER_ASSIGNMENT_ACTIONS.READ),
  ] as const,
  request: { params: chapterAssignmentIdParam },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(chapterAssignmentResponseSchema, 'The chapter assignment'),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Permission denied'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Chapter assignment not found'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Get a chapter assignment',
  description: 'Get a chapter assignment.',
});

server.openapi(getChapterAssignmentRoute, async (c) => {
  const assignment = c.get('chapterAssignment')!;
  const response = await chapterAssignmentService.buildChapterAssignmentResponse(assignment);
  return c.json(response, HttpStatusCodes.OK);
});

// ─── DELETE /chapter-assignments/:chapterAssignmentId ────────────────────────

const deleteChapterAssignmentRoute = createRoute({
  tags: ['Chapter Assignments'],
  method: 'delete',
  path: '/chapter-assignments/{chapterAssignmentId}',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.CONTENT_ASSIGN),
    requireChapterAssignmentAccess(CHAPTER_ASSIGNMENT_ACTIONS.DELETE),
  ] as const,
  request: { params: chapterAssignmentIdParam },
  responses: {
    [HttpStatusCodes.NO_CONTENT]: { description: 'Chapter assignment deleted' },
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Permission denied'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Chapter assignment not found'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Delete a chapter assignment',
  description: 'Delete a chapter assignment.',
});

server.openapi(deleteChapterAssignmentRoute, async (c) => {
  const { chapterAssignmentId } = c.req.valid('param');

  const result = await chapterAssignmentService.deleteChapterAssignment(chapterAssignmentId);
  if (result.ok) return c.body(null, HttpStatusCodes.NO_CONTENT);
  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── PATCH /chapter-assignments/:chapterAssignmentId/ai-status ────────────────
const updateAiStatusRoute = createRoute({
  tags: ['Chapter Assignments'],
  method: 'patch',
  path: '/chapter-assignments/{chapterAssignmentId}/ai-status',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.CONTENT_UPDATE),
    requireChapterAssignmentAccess(CHAPTER_ASSIGNMENT_ACTIONS.TOGGLE_AI),
  ] as const,
  summary: 'Toggle AI Suggestion status for Chapter Assignment',
  description:
    'Project Manager only. Enables or disables AI translation suggestions for a specific chapter assignment.',
  request: {
    params: chapterAssignmentIdParam,
    body: jsonContentRequired(updateChapterAssignmentAiStatusSchema, 'AI Status update'),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(createMessageObjectSchema('Updated successfully'), 'Success'),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Insufficient permissions'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema('Not Found'),
      'Chapter assignment not found'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
});

server.openapi(updateAiStatusRoute, async (c) => {
  const { chapterAssignmentId } = c.req.valid('param');
  const { isAiEnabled } = c.req.valid('json');

  const result = await chapterAssignmentService.updateChapterAssignmentAiStatus(
    chapterAssignmentId,
    isAiEnabled
  );
  if (result.ok) return c.json({ message: 'Updated successfully' }, HttpStatusCodes.OK);
  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});
