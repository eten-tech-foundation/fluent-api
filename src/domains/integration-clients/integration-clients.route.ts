import { createRoute } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent } from 'stoker/openapi/helpers';
import { createMessageObjectSchema } from 'stoker/openapi/schemas';

import { requireIntegrationClient } from '@/middlewares/integration-auth';
import { server } from '@/server/server';

import * as integrationClientsService from './integration-clients.service';
import { whoamiResponseSchema } from './integration-clients.types';

// Integration routes live under /integrations/v1/* (the public, versioned surface for
// outside systems) rather than /integration-clients, which is the domain's name.
// They authenticate with integration API keys, not sessions; see docs/permissions.md.

// ─── GET /integrations/v1/whoami ──────────────────────────────────────────────

const whoamiRoute = createRoute({
  tags: ['Integrations'],
  method: 'get',
  path: '/integrations/v1/whoami',
  security: [{ integrationKeyAuth: [] }],
  middleware: [requireIntegrationClient()] as const,
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      whoamiResponseSchema,
      'The client the API key belongs to, its scopes and the organizations it may read'
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
      createMessageObjectSchema('Authentication required'),
      'Missing or malformed Authorization header, or an unknown, revoked or expired key, or a disabled client'
    ),
    [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
      createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
      'The key could not be checked'
    ),
  },
  summary: 'Check integration credentials',
  description:
    'Returns the integration client identified by the bearer API key. Requires no scope; use it to confirm a key works and see which organizations it can read.',
});

server.openapi(whoamiRoute, (c) => {
  const client = c.get('integrationClient')!;
  return c.json(integrationClientsService.toWhoamiResponse(client), HttpStatusCodes.OK);
});
