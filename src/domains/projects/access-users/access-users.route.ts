import { createRoute } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent, jsonContentRequired } from 'stoker/openapi/helpers';
import { createErrorSchema, createMessageObjectSchema } from 'stoker/openapi/schemas';

import { requireProjectAccess } from '@/domains/projects/project-auth.middleware';
import { PROJECT_ACTIONS } from '@/domains/projects/projects.types';
import { projectIdParamSchema } from '@/domains/projects/users/project-users.types';
import { PERMISSIONS } from '@/lib/permissions';
import { getHttpStatus } from '@/lib/types';
import { authenticateUser, requirePermission } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import * as accessUsersService from './access-users.service';
import { createAccessUserRequestSchema, createdAccessUserSchema } from './access-users.types';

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
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(
      createMessageObjectSchema('Access links are not configured'),
      'The server has no Access Link encryption key'
    ),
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
    request: {
      ipAddress: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? null,
      userAgent: c.req.header('user-agent') ?? null,
    },
  });
  if (result.ok) return c.json(result.data, HttpStatusCodes.CREATED);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});
