import { createMiddleware } from 'hono/factory';
import * as HttpStatusCodes from 'stoker/http-status-codes';

import type { IntegrationScope } from '@/domains/integration-clients/integration-clients.types';
import type { AppEnv } from '@/server/context.types';

import { authenticateKey } from '@/domains/integration-clients/integration-clients.service';
import { logger } from '@/lib/logger';
import { getHttpStatus } from '@/lib/types';

// The auth scheme is case-insensitive (RFC 9110 §11.1), so `bearer` and `BEARER` are accepted.
const BEARER_PATTERN = /^Bearer\s+(\S+)\s*$/i;

/**
 * Authenticates an integration client by its API key (`Authorization: Bearer flk_…`).
 *
 * - 401 when the header is missing or malformed, or the key is unknown, revoked or
 *   expired, or its client is disabled.
 * - 403 when the key is valid but the client lacks `scope`.
 * - 500 when the key lookup itself fails.
 *
 * On success sets `c.var.integrationClient`. Routes under `/integrations/*` are exempt
 * from the session `authenticate` middleware and must use this instead.
 */
export function requireIntegrationClient(scope?: IntegrationScope) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const match = BEARER_PATTERN.exec(c.req.header('Authorization') ?? '');
    if (!match) {
      return c.json(
        { message: 'Missing or malformed Authorization header' },
        HttpStatusCodes.UNAUTHORIZED
      );
    }

    const result = await authenticateKey(match[1]);
    if (!result.ok) {
      return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
    }

    const client = result.data;
    if (scope && !client.scopes.includes(scope)) {
      logger.warn(
        { clientSlug: client.slug, scope, method: c.req.method, path: c.req.path },
        'Integration client lacks required scope'
      );
      return c.json({ message: `Missing required scope: ${scope}` }, HttpStatusCodes.FORBIDDEN);
    }

    c.set('integrationClient', client);
    logger.info(
      {
        clientSlug: client.slug,
        keyPrefix: client.keyPrefix,
        method: c.req.method,
        path: c.req.path,
      },
      'Integration client request'
    );
    return next();
  });
}
