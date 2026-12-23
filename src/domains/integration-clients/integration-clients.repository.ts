import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm';

import type { DbTransaction, Result } from '@/lib/types';

import { db } from '@/db';
import { integration_client_keys, integration_client_orgs, integration_clients } from '@/db/schema';
import { handleConstraintError } from '@/lib/db-errors';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  IntegrationClientRecord,
  IntegrationKeyAuthRecord,
  OrgGrantInput,
} from './integration-clients.types';

const clientColumns = {
  id: integration_clients.id,
  slug: integration_clients.slug,
  name: integration_clients.name,
  scopes: integration_clients.scopes,
  externalOrgIdSource: integration_clients.externalOrgIdSource,
  disabledAt: integration_clients.disabledAt,
};

// ─── Authentication ───────────────────────────────────────────────────────────

/**
 * The key with this hash, whatever its state, joined to its client and the orgs that
 * client may read. Revoked, expired and disabled checks are the service's job (FA-R5).
 */
export async function findKeyByHash(
  keyHash: string
): Promise<Result<IntegrationKeyAuthRecord | null>> {
  try {
    const allowedOrgIds = sql<number[]>`coalesce(
      array_agg(${integration_client_orgs.orgId} ORDER BY ${integration_client_orgs.orgId})
        FILTER (WHERE ${integration_client_orgs.orgId} IS NOT NULL),
      '{}'::int[]
    )`;

    const [row] = await db
      .select({
        keyId: integration_client_keys.id,
        expiresAt: integration_client_keys.expiresAt,
        revokedAt: integration_client_keys.revokedAt,
        lastUsedAt: integration_client_keys.lastUsedAt,
        ...clientColumns,
        allowedOrgIds,
      })
      .from(integration_client_keys)
      .innerJoin(integration_clients, eq(integration_clients.id, integration_client_keys.clientId))
      .leftJoin(
        integration_client_orgs,
        eq(integration_client_orgs.clientId, integration_clients.id)
      )
      .where(eq(integration_client_keys.keyHash, keyHash))
      .groupBy(integration_client_keys.id, integration_clients.id);

    if (!row) return ok(null);

    return ok({
      keyId: row.keyId,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      lastUsedAt: row.lastUsedAt,
      client: {
        id: row.id,
        slug: row.slug,
        name: row.name,
        scopes: row.scopes,
        externalOrgIdSource: row.externalOrgIdSource,
        disabledAt: row.disabledAt,
      },
      allowedOrgIds: row.allowedOrgIds,
    });
  } catch (error) {
    logger.error({ cause: error, message: 'Failed to look up integration key' });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Sets `last_used_at` to `now` unless it is already at or after `staleBefore`. The guard
 * keeps concurrent requests on several instances from all writing the same row.
 */
export async function touchLastUsed(
  keyId: number,
  now: Date,
  staleBefore: Date
): Promise<Result<void>> {
  try {
    await db
      .update(integration_client_keys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(integration_client_keys.id, keyId),
          or(
            isNull(integration_client_keys.lastUsedAt),
            lt(integration_client_keys.lastUsedAt, staleBefore)
          )
        )
      );
    return ok(undefined);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to update integration key last_used_at',
      context: { keyId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

// ─── Clients ──────────────────────────────────────────────────────────────────

export async function findClientBySlug(
  slug: string,
  tx?: DbTransaction
): Promise<Result<IntegrationClientRecord | null>> {
  try {
    const [row] = await (tx ?? db)
      .select(clientColumns)
      .from(integration_clients)
      .where(eq(integration_clients.slug, slug));
    return ok(row ?? null);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to find integration client',
      context: { slug },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function insertClient(
  values: { slug: string; name: string; scopes: string[]; externalOrgIdSource: string | null },
  tx?: DbTransaction
): Promise<Result<IntegrationClientRecord>> {
  try {
    const [row] = await (tx ?? db)
      .insert(integration_clients)
      .values(values)
      .returning(clientColumns);
    if (!row) return err(ErrorCode.INTERNAL_ERROR);
    return ok(row);
  } catch (error) {
    return handleConstraintError(error);
  }
}

export async function updateClient(
  id: number,
  values: { name?: string; scopes?: string[]; externalOrgIdSource?: string | null },
  tx?: DbTransaction
): Promise<Result<IntegrationClientRecord>> {
  try {
    const [row] = await (tx ?? db)
      .update(integration_clients)
      .set(values)
      .where(eq(integration_clients.id, id))
      .returning(clientColumns);
    if (!row) return err(ErrorCode.NOT_FOUND);
    return ok(row);
  } catch (error) {
    return handleConstraintError(error);
  }
}

// ─── Org grants ───────────────────────────────────────────────────────────────

/**
 * Grants each org to the client. Re-granting an org keeps its existing
 * `external_org_id` unless a new one is given.
 */
export async function upsertOrgGrants(
  clientId: number,
  grants: OrgGrantInput[],
  tx?: DbTransaction
): Promise<Result<void>> {
  if (grants.length === 0) return ok(undefined);
  try {
    await (tx ?? db)
      .insert(integration_client_orgs)
      .values(
        grants.map((g) => ({ clientId, orgId: g.orgId, externalOrgId: g.externalOrgId ?? null }))
      )
      .onConflictDoUpdate({
        target: [integration_client_orgs.clientId, integration_client_orgs.orgId],
        set: {
          externalOrgId: sql`coalesce(excluded.external_org_id, ${integration_client_orgs.externalOrgId})`,
        },
      });
    return ok(undefined);
  } catch (error) {
    return handleConstraintError(error);
  }
}

// ─── Keys ─────────────────────────────────────────────────────────────────────

export async function insertKey(
  values: { clientId: number; keyHash: string; keyPrefix: string },
  tx?: DbTransaction
): Promise<Result<{ id: number }>> {
  try {
    const [row] = await (tx ?? db)
      .insert(integration_client_keys)
      .values(values)
      .returning({ id: integration_client_keys.id });
    if (!row) return err(ErrorCode.INTERNAL_ERROR);
    return ok(row);
  } catch (error) {
    return handleConstraintError(error);
  }
}

/** Unrevoked keys whose stored prefix equals `keyPrefix`, oldest first. */
export async function findUnrevokedKeysByPrefix(
  keyPrefix: string
): Promise<Result<{ keyId: number; keyPrefix: string; clientSlug: string }[]>> {
  try {
    const rows = await db
      .select({
        keyId: integration_client_keys.id,
        keyPrefix: integration_client_keys.keyPrefix,
        clientSlug: integration_clients.slug,
      })
      .from(integration_client_keys)
      .innerJoin(integration_clients, eq(integration_clients.id, integration_client_keys.clientId))
      .where(
        and(
          eq(integration_client_keys.keyPrefix, keyPrefix),
          isNull(integration_client_keys.revokedAt)
        )
      )
      .orderBy(asc(integration_client_keys.id));
    return ok(rows);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to find integration keys by prefix',
      context: { keyPrefix },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function revokeKey(keyId: number, revokedAt: Date): Promise<Result<void>> {
  try {
    const rows = await db
      .update(integration_client_keys)
      .set({ revokedAt })
      .where(and(eq(integration_client_keys.id, keyId), isNull(integration_client_keys.revokedAt)))
      .returning({ id: integration_client_keys.id });
    if (rows.length === 0) return err(ErrorCode.NOT_FOUND);
    return ok(undefined);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to revoke integration key',
      context: { keyId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
