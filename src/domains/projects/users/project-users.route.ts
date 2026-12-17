import { createRoute } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent, jsonContentRequired } from 'stoker/openapi/helpers';
import { createMessageObjectSchema } from 'stoker/openapi/schemas';

import { requireProjectAccess } from '@/domains/projects/project-auth.middleware';
import { PROJECT_ACTIONS } from '@/domains/projects/projects.types';
import { getRoleId } from '@/domains/user-roles/user-roles.service';
import { PERMISSIONS } from '@/lib/permissions';
import { isProjectRole } from '@/lib/roles';
import { canAssignRole } from '@/lib/services/permissions/authorize';
import { getHttpStatus } from '@/lib/types';
import { authenticateUser, requirePermission } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import * as projectUsersService from './project-users.service';
import {
  addProjectUserSchema,
  projectIdParamSchema,
  projectUserResponseSchema,
  removeProjectUserParamSchema,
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
  description: 'Returns all users assigned to a project',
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
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad Request'),
      'Invalid input or role'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('Conflict'),
      'User already in project'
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
      'Manager access required or insufficient privileges to assign this role'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Bulk add users to project',
  description: 'Adds multiple users to the project in one request. Manager only.',
});

server.openapi(addProjectUsersRoute, async (c) => {
  const { projectId } = c.req.valid('param');
  const { userIds, roleName } = c.req.valid('json');
  const caller = c.get('user')!;
  const project = c.get('project')!;

  if (!isProjectRole(roleName)) {
    return c.json(
      { message: 'Invalid role: only project roles can be assigned to a project.' },
      HttpStatusCodes.BAD_REQUEST
    );
  }

  const policyUser = { id: caller.id, grants: caller.grants };
  if (!canAssignRole(policyUser, roleName, project.organization, projectId)) {
    return c.json(
      { message: 'Forbidden: Insufficient privileges to assign this role.' },
      HttpStatusCodes.FORBIDDEN
    );
  }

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
    params: removeProjectUserParamSchema,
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
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Remove user from project',
  description:
    'Removes a user from the project, auto-clearing any active chapter assignments. Manager only.',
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
    params: removeProjectUserParamSchema,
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
      'Manager access required, insufficient privileges to assign this role, or self-update attempted'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
      'Project, User, or Role not found'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Update user role in project',
  description:
    "Updates a project member's role. Manager only. Project Managers may not change their own role.",
});

server.openapi(updateProjectUserRoleRoute, async (c) => {
  const { projectId, userId } = c.req.valid('param');
  const { roleName } = c.req.valid('json');
  const caller = c.get('user')!;
  const project = c.get('project')!;

  if (!isProjectRole(roleName)) {
    return c.json(
      { message: 'Invalid role: only project roles can be assigned to a project.' },
      HttpStatusCodes.BAD_REQUEST
    );
  }

  const policyUser = { id: caller.id, grants: caller.grants };
  if (!canAssignRole(policyUser, roleName, project.organization, projectId)) {
    return c.json(
      { message: 'Forbidden: Insufficient privileges to assign this role.' },
      HttpStatusCodes.FORBIDDEN
    );
  }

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
