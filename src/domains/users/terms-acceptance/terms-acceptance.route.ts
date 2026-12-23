import { createRoute } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent, jsonContentRequired } from 'stoker/openapi/helpers';
import { createErrorSchema, createMessageObjectSchema } from 'stoker/openapi/schemas';

import { getHttpStatus } from '@/lib/types';
import { authenticateUser } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import * as termsAcceptanceService from './terms-acceptance.service';
import { acceptTermsRequestSchema, termsAcceptanceSchema } from './terms-acceptance.types';

// ─── POST /users/me/terms-acceptance ──────────────────────────────────────────

const acceptTermsRoute = createRoute({
  tags: ['Users - Terms Acceptance'],
  method: 'post',
  path: '/users/me/terms-acceptance',
  middleware: [authenticateUser] as const,
  request: {
    body: jsonContentRequired(
      acceptTermsRequestSchema,
      'The version of the terms the user accepted'
    ),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(termsAcceptanceSchema, 'The stored acceptance'),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createErrorSchema(acceptTermsRequestSchema),
      'The terms version is missing or is not a text of 1 to 64 characters'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Unauthorized'),
      'Authentication required'
    ),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(
      createMessageObjectSchema('Forbidden'),
      'The caller account is inactive'
    ),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(
      createMessageObjectSchema('User not found'),
      'The caller account no longer exists'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema('This is not the current version of the terms'),
      'The version is not the current one'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'Internal server error'
    ),
  },
  summary: 'Accept the terms',
  description:
    'Records that the signed-in user accepted the current version of the terms and privacy ' +
    'policy. Sending it again returns the date it was first accepted and changes nothing.',
});

server.openapi(acceptTermsRoute, async (c) => {
  const { termsVersion } = c.req.valid('json');

  const result = await termsAcceptanceService.acceptTerms(c.get('user')!.id, termsVersion);
  if (result.ok) return c.json(result.data, HttpStatusCodes.OK);

  return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
});
