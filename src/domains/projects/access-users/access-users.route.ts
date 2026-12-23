import { createRoute } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent, jsonContentRequired } from 'stoker/openapi/helpers';
import { createErrorSchema, createMessageObjectSchema } from 'stoker/openapi/schemas';

import { requireProjectAccess } from '@/domains/projects/project-auth.middleware';
import { PROJECT_ACTIONS } from '@/domains/projects/projects.types';
import {
  projectIdParamSchema,
  projectUserParamSchema,
} from '@/domains/projects/users/project-users.types';
import { PERMISSIONS } from '@/lib/permissions';
import { requestOrigin } from '@/lib/request-origin';
import { getHttpStatus } from '@/lib/types';
import { authenticateUser, requirePermission } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import * as accessUsersService from './access-users.service';
import {
  accessLinkSchema,
  accessUserSchema,
  createAccessUserRequestSchema,
  createdAccessUserSchema,
  updateAccessUserRequestSchema,
} from './access-users.types';

// The answer of every route that stores or shows a link while the encryption key is missing.
const ACCESS_LINKS_NOT_CONFIGURED_RESPONSE = jsonContent(
  createMessageObjectSchema('Access links are not configured'),
  'The server has no Access Link encryption key'
);

// ─── POST /projects/:projectId/access-users ───────────────────────────────────

const createAccessUserRoute = createRoute({
  tags: ['Projects - Access Users'],
  method: 'post',
  path: '/projects/{projectId}/access-users',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: {
    params: projectIdParamSchema,
    body: jsonContentRequired(
      createAccessUserRequestSchema,
      'Display name and role of the Project-Level User'
    ),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(
      createdAccessUserSchema,
      'The Project-Level User and the URL of its Access Link'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createErrorSchema(createAccessUserRequestSchema),
      'Invalid project id, blank or too long display name, or a role other than Project Translator or Project Observer'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'The caller account is inactive, or the caller may not manage the users of this project'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema('Project not found'),
      'The project does not exist or the caller cannot read it'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Display name is already taken in this project'),
      'Another Project-Level User of the project has this display name'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: ACCESS_LINKS_NOT_CONFIGURED_RESPONSE,
  },
  summary: 'Create a Project-Level User',
  description:
    'Creates a user who signs in to this project with an Access Link instead of an email ' +
    'address and password, and returns the link. Project Managers of the project, Org ' +
    'Managers of its organization and SuperAdmins only.',
});

server.openapi(createAccessUserRoute, async (c) => {
  const { projectId } = c.req.valid('param');
  const { displayName, role } = c.req.valid('json');

  const result = await accessUsersService.createAccessUser({
    projectId,
    displayName,
    role,
    actorUserId: c.get('user')!.id,
    request: requestOrigin(c),
  });
  if (result.ok) {
    c.header('Cache-Control', 'no-store');
    return c.json(result.data, HttpStatusCodes.CREATED);
  }

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── Managing one Project-Level User ──────────────────────────────────────────

// The answers every manage route can give, whatever else it does.
const MANAGE_ERROR_RESPONSES = {
  [HttpStatusCodes.BAD_REQUEST]: jsonContent(
    createErrorSchema(projectUserParamSchema),
    'Invalid project id or user id'
  ),
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
    createMessageObjectSchema('Unauthorized'),
    'Authentication required'
  ),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(
    createMessageObjectSchema('Forbidden'),
    'The caller account is inactive, or the caller may not manage the users of this project'
  ),
  [HttpStatusCodes.NOT_FOUND]: jsonContent(
    createMessageObjectSchema('Project-Level User not found in this project'),
    'Project or Project-Level User not found'
  ),
  [HttpStatusCodes.CONFLICT]: jsonContent(
    createMessageObjectSchema('This Project-Level User is revoked. Restore them first'),
    'The Project-Level User is revoked'
  ),
  [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
    createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
    'Internal server error'
  ),
};

// ─── PATCH /projects/:projectId/access-users/:userId ──────────────────────────

const updateAccessUserRoute = createRoute({
  tags: ['Projects - Access Users'],
  method: 'patch',
  path: '/projects/{projectId}/access-users/{userId}',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: {
    params: projectUserParamSchema,
    body: jsonContentRequired(
      updateAccessUserRequestSchema,
      'The new display name, the new role, or both'
    ),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(accessUserSchema, 'The Project-Level User after the change'),
    ...MANAGE_ERROR_RESPONSES,
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createErrorSchema(updateAccessUserRequestSchema),
      'Invalid project id or user id, a blank or too long display name, a role other than Project Translator or Project Observer, or a body with neither field'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Display name is already taken in this project'),
      'Another Project-Level User of the project has this display name, or this Project-Level User is revoked'
    ),
  },
  summary: 'Edit a Project-Level User',
  description:
    "Sets displayName (unique among the project's Project-Level Users, ignoring case), role " +
    '(Project Translator or Project Observer), or both. A new role replaces every role the user ' +
    'has in the project. Manager only.',
});

server.openapi(updateAccessUserRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');
  const { displayName, role } = c.req.valid('json');

  const result = await accessUsersService.updateAccessUser({
    projectId,
    targetUserId: userId,
    displayName,
    role,
  });
  if (result.ok) return c.json(result.data, HttpStatusCodes.OK);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── GET /projects/:projectId/access-users/:userId/link ───────────────────────

const revealAccessLinkRoute = createRoute({
  tags: ['Projects - Access Users'],
  method: 'get',
  path: '/projects/{projectId}/access-users/{userId}/link',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: { params: projectUserParamSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(accessLinkSchema, 'The URL of the current Access Link'),
    ...MANAGE_ERROR_RESPONSES,
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: ACCESS_LINKS_NOT_CONFIGURED_RESPONSE,
  },
  summary: 'Show the Access Link of a Project-Level User',
  description: 'Returns the current Access Link URL and records access_link.viewed. Manager only.',
});

server.openapi(revealAccessLinkRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');

  const result = await accessUsersService.revealAccessLink({
    projectId,
    targetUserId: userId,
    actorUserId: c.get('user')!.id,
    request: requestOrigin(c),
  });
  if (result.ok) {
    c.header('Cache-Control', 'no-store');
    return c.json(result.data, HttpStatusCodes.OK);
  }

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── POST /projects/:projectId/access-users/:userId/link/regenerate ───────────

const regenerateAccessLinkRoute = createRoute({
  tags: ['Projects - Access Users'],
  method: 'post',
  path: '/projects/{projectId}/access-users/{userId}/link/regenerate',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: { params: projectUserParamSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(accessLinkSchema, 'The URL of the new Access Link'),
    ...MANAGE_ERROR_RESPONSES,
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: ACCESS_LINKS_NOT_CONFIGURED_RESPONSE,
  },
  summary: 'Regenerate the Access Link of a Project-Level User',
  description:
    'Replaces the Access Link with a new one and ends every session of the user. ' +
    'The old link stops signing in. Manager only.',
});

server.openapi(regenerateAccessLinkRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');

  const result = await accessUsersService.regenerateAccessLink({
    projectId,
    targetUserId: userId,
    actorUserId: c.get('user')!.id,
    request: requestOrigin(c),
  });
  if (result.ok) {
    c.header('Cache-Control', 'no-store');
    return c.json(result.data, HttpStatusCodes.OK);
  }

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── POST /projects/:projectId/access-users/:userId/revoke ────────────────────

const revokeAccessUserRoute = createRoute({
  tags: ['Projects - Access Users'],
  method: 'post',
  path: '/projects/{projectId}/access-users/{userId}/revoke',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: { params: projectUserParamSchema },
  responses: {
    [HttpStatusCodes.NO_CONTENT]: { description: 'The Project-Level User is revoked' },
    ...MANAGE_ERROR_RESPONSES,
  },
  summary: 'Revoke a Project-Level User',
  description:
    'Deactivates the user, ends every session and invalidates the Access Link. ' +
    'The user stays in the project. Manager only.',
});

server.openapi(revokeAccessUserRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');

  const result = await accessUsersService.revokeAccessUser({
    projectId,
    targetUserId: userId,
    actorUserId: c.get('user')!.id,
    request: requestOrigin(c),
  });
  if (result.ok) return c.body(null, HttpStatusCodes.NO_CONTENT);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── POST /projects/:projectId/access-users/:userId/restore ───────────────────

const restoreAccessUserRoute = createRoute({
  tags: ['Projects - Access Users'],
  method: 'post',
  path: '/projects/{projectId}/access-users/{userId}/restore',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: { params: projectUserParamSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(accessLinkSchema, 'The URL of the new Access Link'),
    ...MANAGE_ERROR_RESPONSES,
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('This Project-Level User is not revoked'),
      'The Project-Level User is not revoked'
    ),
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: ACCESS_LINKS_NOT_CONFIGURED_RESPONSE,
  },
  summary: 'Restore a revoked Project-Level User',
  description:
    'Reactivates a revoked user with a new Access Link. The old link keeps failing. Manager only.',
});

server.openapi(restoreAccessUserRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');

  const result = await accessUsersService.restoreAccessUser({
    projectId,
    targetUserId: userId,
    actorUserId: c.get('user')!.id,
    request: requestOrigin(c),
  });
  if (result.ok) {
    c.header('Cache-Control', 'no-store');
    return c.json(result.data, HttpStatusCodes.OK);
  }

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});
