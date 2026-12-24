import { createRoute } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent, jsonContentRequired } from 'stoker/openapi/helpers';
import { createMessageObjectSchema } from 'stoker/openapi/schemas';

import { requireProjectAccess } from '@/domains/projects/project-auth.middleware';
import { PROJECT_ACTIONS } from '@/domains/projects/projects.types';
import { getRoleId } from '@/domains/user-roles/user-roles.service';
import { PERMISSIONS } from '@/lib/permissions';
import { ErrorMessages, getHttpStatus } from '@/lib/types';
import { authenticateUser, requirePermission } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import * as projectUsersService from './project-users.service';
import {
  addProjectUserSchema,
  projectIdParamSchema,
  projectUserParamSchema,
  projectUserResponseSchema,
  updateProjectUserRoleBodySchema,
} from './project-users.types';

// ─── GET /projects/:projectId/users ──────────────────────────────────────────

const getProjectUsersRoute = createRoute({
  tags: ['Projects - Users'],
  method: 'get',
  path: '/projects/{projectId}/users',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_VIEW),
    requireProjectAccess(PROJECT_ACTIONS.READ, 'projectId'),
  ] as const,
  request: { params: projectIdParamSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      projectUserResponseSchema.array().openapi('ProjectUsers'),
      'List of users in the project'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Project access required'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Project not found'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Get project users',
  description:
    'Returns all users assigned to a project, each with a display name, a status and a kind. A Project-Level User shows the name a manager gave them.',
});

server.openapi(getProjectUsersRoute, async (c) => {
  const { projectId } = c.req.valid('param');

  const result = await projectUsersService.getProjectUsers(projectId);
  if (result.ok) return c.json(result.data, HttpStatusCodes.OK);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── POST /projects/:projectId/users ─────────────────────────────────────────

const addProjectUsersRoute = createRoute({
  tags: ['Projects - Users'],
  method: 'post',
  path: '/projects/{projectId}/users',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: {
    params: projectIdParamSchema,
    body: jsonContentRequired(addProjectUserSchema, 'Users to add to the project'),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(
      projectUserResponseSchema.array().openapi('ProjectUsersAdded'),
      'User(s) successfully added to project'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Conflict'),
      'User already in project, or one of the users is a Project-Level User'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema('Not Found'),
      'Project or one or more users not found'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Manager access required'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Bulk add users to project',
  description:
    'Adds multiple users to the project in one request. Manager only. A Project-Level User can only be a Translator or Observer, in the project they were created in, so a request that names one returns 409 and adds nobody.',
});

server.openapi(addProjectUsersRoute, async (c) => {
  const { projectId } = c.req.valid('param');
  const { userIds, roleName } = c.req.valid('json');
  const caller = c.get('user')!;

  const roleId = await getRoleId(roleName);
  const result = await projectUsersService.addProjectUsers(
    caller.id,
    projectId,
    userIds,
    roleId,
    roleName
  );
  if (result.ok) return c.json(result.data, HttpStatusCodes.CREATED);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── DELETE /projects/:projectId/users/:userId ────────────────────────────────

const removeProjectUserRoute = createRoute({
  tags: ['Projects - Users'],
  method: 'delete',
  path: '/projects/{projectId}/users/{userId}',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: {
    params: projectUserParamSchema,
  },
  responses: {
    [HttpStatusCodes.NO_CONTENT]: {
      description: 'User successfully removed from project. Any active assignments were cleared.',
    },
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Manager access required'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Project or User not found'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema(ErrorMessages.ACCESS_USER_NOT_REMOVABLE),
      'A Project-Level User cannot be removed'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Remove user from project',
  description:
    'Removes a user from the project, auto-clearing any active chapter assignments. Manager only. A Project-Level User cannot be removed: revoke their access instead.',
});

server.openapi(removeProjectUserRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');

  const result = await projectUsersService.removeProjectUser(projectId, userId);
  if (result.ok) return c.body(null, HttpStatusCodes.NO_CONTENT);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});

// ─── PATCH /projects/:projectId/users/:userId ────────────────────────────────

const updateProjectUserRoleRoute = createRoute({
  tags: ['Projects - Users'],
  method: 'patch',
  path: '/projects/{projectId}/users/{userId}',
  middleware: [
    authenticateUser,
    requirePermission(PERMISSIONS.PROJECT_UPDATE),
    requireProjectAccess(PROJECT_ACTIONS.UPDATE, 'projectId'),
  ] as const,
  request: {
    params: projectUserParamSchema,
    body: jsonContentRequired(updateProjectUserRoleBodySchema, 'New role for the project user'),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(projectUserResponseSchema, 'User role successfully updated'),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad Request'),
      'Invalid input or role'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'Manager access required or self-update attempted'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Project, User, or Role not found'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema(ErrorMessages.ACCESS_USER_ROLE_NOT_ALLOWED),
      'A Project-Level User is revoked, or the role is not Translator or Observer'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Update user role in project',
  description:
    "Updates a project member's role. The new role replaces every role they have in the project. Manager only. Project Managers may not change their own role. A Project-Level User can only be a Translator or Observer, in the project they were created in.",
});

server.openapi(updateProjectUserRoleRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');
  const { roleName } = c.req.valid('json');
  const caller = c.get('user')!;

  const roleId = await getRoleId(roleName);
  const result = await projectUsersService.updateProjectUserRole(
    caller.id,
    projectId,
    userId,
    roleId,
    roleName
  );
  if (result.ok) return c.json(result.data, HttpStatusCodes.OK);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});
