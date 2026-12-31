import { randomBytes } from 'node:crypto';

import type {
  AuthenticatedIntegrationClient,
  IntegrationClientRecord,
  IntegrationKeyAuthRecord,
} from './integration-clients.types';

import { INTEGRATION_SCOPES } from './integration-clients.types';

/** A well-formed key (`flk_` + base64url of 32 bytes), as the service issues them. */
export function buildRawKey(): string {
  return `flk_${randomBytes(32).toString('base64url')}`;
}

export function buildClientRecord(
  overrides: Partial<IntegrationClientRecord> = {}
): IntegrationClientRecord {
  return {
    id: 1,
    slug: 'progressbible',
    name: 'ProgressBible',
    scopes: [INTEGRATION_SCOPES.COMPLETIONS_READ],
    externalOrgIdSource: null,
    disabledAt: null,
    ...overrides,
  };
}

export function buildKeyAuthRecord(
  overrides: Partial<Omit<IntegrationKeyAuthRecord, 'client'>> & {
    client?: Partial<IntegrationClientRecord>;
  } = {}
): IntegrationKeyAuthRecord {
  const { client, ...rest } = overrides;
  return {
    keyId: 10,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    allowedOrgIds: [3, 7],
    ...rest,
    client: buildClientRecord(client),
  };
}

export function buildAuthenticatedClient(
  overrides: Partial<AuthenticatedIntegrationClient> = {}
): AuthenticatedIntegrationClient {
  return {
    clientId: 1,
    slug: 'progressbible',
    keyPrefix: 'flk_abcdefgh',
    scopes: [INTEGRATION_SCOPES.COMPLETIONS_READ],
    allowedOrgIds: [3, 7],
    ...overrides,
  };
}
