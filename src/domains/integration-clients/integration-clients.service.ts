import { createHash, randomBytes } from 'node:crypto';

import type { DbTransaction, Result } from '@/lib/types';

import { runInTransaction } from '@/db/transaction';
import { findProgressBibleOrgs } from '@/domains/progressbible-orgs/progressbible-orgs.service';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ErrorMessages, ok } from '@/lib/types';

import type {
  AuthenticatedIntegrationClient,
  ExternalOrgIdSource,
  IntegrationClientRecord,
  IntegrationKeyAuthRecord,
  IntegrationScope,
  IssuedIntegrationKey,
  OrgGrantInput,
  ProvisionIntegrationKeyInput,
  RevokedIntegrationKey,
  WhoamiResponse,
} from './integration-clients.types';

import * as repo from './integration-clients.repository';
import {
  EXTERNAL_ORG_ID_SOURCES,
  externalOrgIdSourceSchema,
  INTEGRATION_KEY_PREFIX,
  INTEGRATION_KEY_PREFIX_LENGTH,
  integrationScopeSchema,
  provisionIntegrationKeyInputSchema,
  revokeIntegrationKeyInputSchema,
} from './integration-clients.types';

/** `last_used_at` is written at most once per key in this window. */
const LAST_USED_THROTTLE_MS = 60_000;

/** `flk_` + base64url of 32 random bytes (43 characters). */
const INTEGRATION_KEY_PATTERN = /^flk_[\w-]{43}$/;

/** A ProgressBible organization ID as text: a positive integer with no leading zeros. */
const PROGRESSBIBLE_ORG_ID_PATTERN = /^[1-9]\d{0,9}$/;
const MAX_PG_INTEGER = 2_147_483_647;

// ─── Key material ─────────────────────────────────────────────────────────────

function hashKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function keyPrefixOf(rawKey: string): string {
  return rawKey.slice(0, INTEGRATION_KEY_PREFIX_LENGTH);
}

function generateKey(): string {
  return `${INTEGRATION_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** Drops stored scopes this build doesn't recognise, logging each one (FA-R8). */
function knownScopes(client: IntegrationClientRecord): IntegrationScope[] {
  return client.scopes.flatMap((scope) => {
    const parsed = integrationScopeSchema.safeParse(scope);
    if (parsed.success) return [parsed.data];
    logger.warn({ clientSlug: client.slug, scope }, 'Ignoring unknown integration client scope');
    return [];
  });
}

/** A VALIDATION_ERROR whose message says what was wrong, for the operator scripts. */
function validationError(detail: string): Extract<Result<never>, { ok: false }> {
  return {
    ok: false,
    error: {
      code: ErrorCode.VALIDATION_ERROR,
      message: `${ErrorMessages[ErrorCode.VALIDATION_ERROR]}: ${detail}`,
    },
  };
}

/** The client's external org ID source; an unrecognised stored value is logged and ignored (FA-R8). */
function externalOrgIdSourceOf(client: IntegrationClientRecord): ExternalOrgIdSource | null {
  if (client.externalOrgIdSource === null) return null;
  const parsed = externalOrgIdSourceSchema.safeParse(client.externalOrgIdSource);
  if (parsed.success) return parsed.data;
  logger.warn(
    { clientSlug: client.slug, externalOrgIdSource: client.externalOrgIdSource },
    'Ignoring unknown external org ID source; external org IDs are not checked'
  );
  return null;
}

// ─── Authentication ───────────────────────────────────────────────────────────

/** Why a looked-up key can't authenticate, or null when it can. */
function rejectionReason(key: IntegrationKeyAuthRecord | null, now: Date): string | null {
  if (!key) return 'unknown';
  if (key.revokedAt) return 'revoked';
  if (key.expiresAt && key.expiresAt.getTime() <= now.getTime()) return 'expired';
  if (key.client.disabledAt) return 'client_disabled';
  return null;
}

/**
 * Resolves a raw API key to its client. Malformed, unknown, revoked and expired keys,
 * and keys of a disabled client, all return UNAUTHORIZED; the reason is logged (with
 * the key prefix, never the key) but not returned, so callers can't probe key state.
 * A malformed key is logged without a prefix: it may be some other secret pasted by
 * mistake, so none of it is logged.
 */
export async function authenticateKey(
  rawKey: string
): Promise<Result<AuthenticatedIntegrationClient>> {
  if (!INTEGRATION_KEY_PATTERN.test(rawKey)) {
    logger.warn({ reason: 'malformed' }, 'Integration key rejected');
    return err(ErrorCode.UNAUTHORIZED);
  }

  const found = await repo.findKeyByHash(hashKey(rawKey));
  if (!found.ok) return found;

  const key = found.data;
  const keyPrefix = keyPrefixOf(rawKey);
  const now = new Date();

  const rejection = rejectionReason(key, now);
  if (!key || rejection) {
    logger.warn({ keyPrefix, reason: rejection }, 'Integration key rejected');
    return err(ErrorCode.UNAUTHORIZED);
  }

  if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() >= LAST_USED_THROTTLE_MS) {
    const staleBefore = new Date(now.getTime() - LAST_USED_THROTTLE_MS);
    const touched = await repo.touchLastUsed(key.keyId, now, staleBefore);
    if (!touched.ok) {
      // Bookkeeping only: a failed write must not block an otherwise valid request.
      logger.warn({ keyPrefix }, 'Could not record integration key use; continuing');
    }
  }

  return ok({
    clientId: key.client.id,
    slug: key.client.slug,
    keyPrefix,
    scopes: knownScopes(key.client),
    allowedOrgIds: key.allowedOrgIds,
  });
}

/** The credential check a client sees from `GET /integrations/v1/whoami`. */
export function toWhoamiResponse(client: AuthenticatedIntegrationClient): WhoamiResponse {
  return { slug: client.slug, scopes: client.scopes, allowedOrgIds: client.allowedOrgIds };
}

// ─── Provisioning (used by src/db/scripts) ───────────────────────────────────

async function ensureClient(
  input: {
    slug: string;
    name?: string;
    scopes?: IntegrationScope[];
    externalOrgIdSource?: ExternalOrgIdSource | null;
  },
  tx: DbTransaction
): Promise<Result<IntegrationClientRecord>> {
  const existing = await repo.findClientBySlug(input.slug, tx);
  if (!existing.ok) return existing;

  if (!existing.data) {
    return repo.insertClient(
      {
        slug: input.slug,
        name: input.name ?? input.slug,
        scopes: input.scopes ?? [],
        externalOrgIdSource: input.externalOrgIdSource ?? null,
      },
      tx
    );
  }

  const client = existing.data;
  const nameChanged = input.name !== undefined && input.name !== client.name;
  const scopesChanged =
    input.scopes !== undefined &&
    [...input.scopes].sort().join(',') !== [...client.scopes].sort().join(',');
  const sourceChanged =
    input.externalOrgIdSource !== undefined &&
    input.externalOrgIdSource !== client.externalOrgIdSource;
  if (!nameChanged && !scopesChanged && !sourceChanged) return ok(client);

  return repo.updateClient(
    client.id,
    {
      ...(nameChanged ? { name: input.name } : {}),
      ...(scopesChanged ? { scopes: input.scopes } : {}),
      ...(sourceChanged ? { externalOrgIdSource: input.externalOrgIdSource } : {}),
    },
    tx
  );
}

/**
 * Checks external org IDs against ProgressBible's organization list. Each must be a
 * ProgressBible organization ID that is in the list; unknown or malformed IDs are a
 * VALIDATION_ERROR naming them. An org ProgressBible has since dropped (`removed_at` set) is
 * accepted, with a warning returned for the caller to show.
 */
async function checkProgressBibleOrgIds(
  grants: OrgGrantInput[],
  tx?: DbTransaction
): Promise<Result<string[]>> {
  const externalIds = grants.flatMap((g) => (g.externalOrgId === null ? [] : [g.externalOrgId]));
  if (externalIds.length === 0) return ok([]);

  const malformed = externalIds.filter(
    (id) => !PROGRESSBIBLE_ORG_ID_PATTERN.test(id) || Number(id) > MAX_PG_INTEGER
  );
  if (malformed.length > 0) {
    return validationError(
      `not ProgressBible organization IDs (expected a positive whole number): ${malformed.join(', ')}`
    );
  }

  const found = await findProgressBibleOrgs(externalIds.map(Number), tx);
  if (!found.ok) return found;

  const byId = new Map(found.data.map((org) => [String(org.pbOrgId), org]));
  const unknown = externalIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    return validationError(
      `not in ProgressBible's organization list: ${unknown.join(', ')}. ` +
        'If the list has never been loaded here, run npm run db:sync-progressbible-orgs first.'
    );
  }

  return ok(
    externalIds.flatMap((id) => {
      const org = byId.get(id)!;
      if (!org.removedAt) return [];
      return [
        `ProgressBible organization ${id} (${org.name}) is no longer in ProgressBible's list ` +
          `(marked removed ${org.removedAt.toISOString().slice(0, 10)}); granted anyway.`,
      ];
    })
  );
}

/**
 * Grants the client read access to each org. A repeated org ID is a VALIDATION_ERROR and an
 * unknown one INVALID_REFERENCE. When the client has an external org ID source, its external
 * IDs are checked against it first (see checkProgressBibleOrgIds). Returns any warnings.
 */
export async function grantOrgs(
  client: IntegrationClientRecord,
  grants: OrgGrantInput[],
  tx?: DbTransaction
): Promise<Result<{ warnings: string[] }>> {
  const orgIds = grants.map((g) => g.orgId);
  const repeated = orgIds.filter((id, i) => orgIds.indexOf(id) !== i);
  if (repeated.length > 0) {
    return validationError(`org IDs listed more than once: ${[...new Set(repeated)].join(', ')}`);
  }

  let warnings: string[] = [];
  if (externalOrgIdSourceOf(client) === EXTERNAL_ORG_ID_SOURCES.PROGRESSBIBLE) {
    const checked = await checkProgressBibleOrgIds(grants, tx);
    if (!checked.ok) return checked;
    warnings = checked.data;
  }

  const granted = await repo.upsertOrgGrants(client.id, grants, tx);
  if (!granted.ok) return granted;
  return ok({ warnings });
}

/** Issues a new key for the client. The raw key is in the result and nowhere else. */
async function issueKey(
  clientId: number,
  tx?: DbTransaction
): Promise<Result<{ keyId: number; keyPrefix: string; rawKey: string }>> {
  const rawKey = generateKey();
  const keyPrefix = keyPrefixOf(rawKey);
  const inserted = await repo.insertKey({ clientId, keyHash: hashKey(rawKey), keyPrefix }, tx);
  if (!inserted.ok) return inserted;
  return ok({ keyId: inserted.data.id, keyPrefix, rawKey });
}

/**
 * Creates the client if it doesn't exist (or updates its name and scopes when given),
 * grants the orgs and issues a key, all in one transaction.
 */
export async function provisionIntegrationKey(
  input: ProvisionIntegrationKeyInput
): Promise<Result<IssuedIntegrationKey>> {
  const parsed = provisionIntegrationKeyInputSchema.safeParse(input);
  if (!parsed.success) return err(ErrorCode.VALIDATION_ERROR);
  const { slug, name, scopes, externalOrgIdSource, orgGrants } = parsed.data;

  return runInTransaction(async (tx) => {
    const client = await ensureClient({ slug, name, scopes, externalOrgIdSource }, tx);
    if (!client.ok) return client;

    const granted = await grantOrgs(client.data, orgGrants, tx);
    if (!granted.ok) return granted;

    const issued = await issueKey(client.data.id, tx);
    if (!issued.ok) return issued;

    return ok({
      clientId: client.data.id,
      slug: client.data.slug,
      keyId: issued.data.keyId,
      keyPrefix: issued.data.keyPrefix,
      rawKey: issued.data.rawKey,
      scopes: knownScopes(client.data),
      externalOrgIdSource: externalOrgIdSourceOf(client.data),
      grantedOrgIds: orgGrants.map((g) => g.orgId),
      warnings: granted.data.warnings,
    });
  });
}

/**
 * Revokes the one unrevoked key with this prefix. NOT_FOUND when none matches;
 * CONFLICT when several do, so a prefix collision never revokes the wrong key.
 */
export async function revokeKey(keyPrefix: string): Promise<Result<RevokedIntegrationKey>> {
  const parsed = revokeIntegrationKeyInputSchema.safeParse({ keyPrefix });
  if (!parsed.success) return err(ErrorCode.VALIDATION_ERROR);

  const matches = await repo.findUnrevokedKeysByPrefix(parsed.data.keyPrefix);
  if (!matches.ok) return matches;
  if (matches.data.length === 0) return err(ErrorCode.NOT_FOUND);
  if (matches.data.length > 1) return err(ErrorCode.CONFLICT);

  const [match] = matches.data;
  const revoked = await repo.revokeKey(match.keyId, new Date());
  if (!revoked.ok) return revoked;

  return ok({ keyId: match.keyId, keyPrefix: match.keyPrefix, clientSlug: match.clientSlug });
}
