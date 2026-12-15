import { z } from '@hono/zod-openapi';

// ─── Scopes ───────────────────────────────────────────────────────────────────

/**
 * Every scope an integration client can hold. `integration_clients.scopes` is a plain
 * text[] column, so this constant (not a Postgres enum) is the source of truth; values
 * are validated with `integrationScopeSchema` before they are written.
 */
export const INTEGRATION_SCOPES = {
  COMPLETIONS_READ: 'completions:read',
} as const;

type IntegrationScopeValue = (typeof INTEGRATION_SCOPES)[keyof typeof INTEGRATION_SCOPES];

const INTEGRATION_SCOPE_VALUES = Object.values(INTEGRATION_SCOPES) as [
  IntegrationScopeValue,
  ...IntegrationScopeValue[],
];

export const integrationScopeSchema = z.enum(INTEGRATION_SCOPE_VALUES);
export type IntegrationScope = z.infer<typeof integrationScopeSchema>;

// ─── External org IDs ─────────────────────────────────────────────────────────

/**
 * Where a client's external org IDs come from. A client with a source has every
 * `integration_client_orgs.external_org_id` checked against that source's list when it is
 * granted; a client without one (null) can use any ID scheme. Stored as plain text, so this
 * constant is the source of truth.
 */
export const EXTERNAL_ORG_ID_SOURCES = {
  /** ProgressBible organization IDs, checked against `progressbible_orgs`. */
  PROGRESSBIBLE: 'progressbible',
} as const;

type ExternalOrgIdSourceValue =
  (typeof EXTERNAL_ORG_ID_SOURCES)[keyof typeof EXTERNAL_ORG_ID_SOURCES];

export const externalOrgIdSourceSchema = z.enum(
  Object.values(EXTERNAL_ORG_ID_SOURCES) as [
    ExternalOrgIdSourceValue,
    ...ExternalOrgIdSourceValue[],
  ]
);
export type ExternalOrgIdSource = z.infer<typeof externalOrgIdSourceSchema>;

// ─── Keys ─────────────────────────────────────────────────────────────────────

/** Every raw key starts with this, so a leaked key is recognisable in secret scanners. */
export const INTEGRATION_KEY_PREFIX = 'flk_';

/** Characters of the raw key stored in `key_prefix` (`flk_` + 8) to identify it in logs. */
export const INTEGRATION_KEY_PREFIX_LENGTH = 12;

// ─── Script inputs ────────────────────────────────────────────────────────────

const integrationClientSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,49}$/, 'Slug must be lowercase letters, digits and hyphens');

const orgGrantSchema = z.object({
  orgId: z.number().int().positive(),
  externalOrgId: z.string().trim().min(1).max(100).nullable(),
});

export type OrgGrantInput = z.infer<typeof orgGrantSchema>;

export const provisionIntegrationKeyInputSchema = z.object({
  slug: integrationClientSlugSchema,
  name: z.string().trim().min(1).max(255).optional(),
  // Undefined leaves an existing client's scopes unchanged; a new client starts with none.
  scopes: z.array(integrationScopeSchema).optional(),
  // Undefined leaves an existing client's source unchanged; null clears it; a new client has none.
  externalOrgIdSource: externalOrgIdSourceSchema.nullable().optional(),
  orgGrants: z.array(orgGrantSchema).default([]),
});

export type ProvisionIntegrationKeyInput = z.input<typeof provisionIntegrationKeyInputSchema>;

export const revokeIntegrationKeyInputSchema = z.object({
  keyPrefix: z.string().startsWith(INTEGRATION_KEY_PREFIX).length(INTEGRATION_KEY_PREFIX_LENGTH),
});

// ─── Repository row shapes ────────────────────────────────────────────────────

export interface IntegrationClientRecord {
  id: number;
  slug: string;
  name: string;
  scopes: string[];
  /** Raw column value; the service reads it with `externalOrgIdSourceSchema`. */
  externalOrgIdSource: string | null;
  disabledAt: Date | null;
}

/**
 * A key in any state (revoked, expired, or with a disabled client) joined to its client and the
 * orgs that client may read. The repository does not filter; the service decides whether it
 * authenticates.
 */
export interface IntegrationKeyAuthRecord {
  keyId: number;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  client: IntegrationClientRecord;
  allowedOrgIds: number[];
}

// ─── Authenticated client (request context) ──────────────────────────────────

export const authenticatedIntegrationClientSchema = z
  .object({
    clientId: z.number().int(),
    slug: z.string(),
    /** Public prefix of the key used for this request, for logs. Never the full key. */
    keyPrefix: z.string(),
    scopes: z.array(integrationScopeSchema),
    allowedOrgIds: z.array(z.number().int()),
  })
  .openapi('IntegrationClient');

export type AuthenticatedIntegrationClient = z.infer<typeof authenticatedIntegrationClientSchema>;

export const whoamiResponseSchema = authenticatedIntegrationClientSchema
  .pick({ slug: true, scopes: true, allowedOrgIds: true })
  .openapi('IntegrationWhoami');

export type WhoamiResponse = z.infer<typeof whoamiResponseSchema>;

// ─── Script results ───────────────────────────────────────────────────────────

export interface IssuedIntegrationKey {
  clientId: number;
  slug: string;
  keyId: number;
  keyPrefix: string;
  /** The full key. Returned once, at issue time, and never stored. */
  rawKey: string;
  scopes: IntegrationScope[];
  externalOrgIdSource: ExternalOrgIdSource | null;
  grantedOrgIds: number[];
  /** Grants that were saved but deserve a look, e.g. an external org ID marked removed. */
  warnings: string[];
}

export interface RevokedIntegrationKey {
  keyId: number;
  keyPrefix: string;
  clientSlug: string;
}
