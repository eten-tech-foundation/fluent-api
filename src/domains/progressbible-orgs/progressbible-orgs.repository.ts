import { asc, inArray, sql } from 'drizzle-orm';

import type { ProgressBibleOrganization } from '@/lib/services/progressbible/progressbible.types';
import type { DbTransaction, Result } from '@/lib/types';

import { db } from '@/db';
import { progressbible_orgs } from '@/db/schema';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type { StoredProgressBibleOrg } from './progressbible-orgs.types';

/** Rows per statement, well under Postgres's 65,535 bind-parameter limit. */
const WRITE_CHUNK_SIZE = 1_000;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += WRITE_CHUNK_SIZE) {
    out.push(items.slice(i, i + WRITE_CHUNK_SIZE));
  }
  return out;
}

/** Every stored organization, removed ones included, by ProgressBible ID. */
export async function listOrgs(tx?: DbTransaction): Promise<Result<StoredProgressBibleOrg[]>> {
  try {
    const rows = await (tx ?? db)
      .select({
        pbOrgId: progressbible_orgs.pbOrgId,
        name: progressbible_orgs.name,
        removedAt: progressbible_orgs.removedAt,
      })
      .from(progressbible_orgs)
      .orderBy(asc(progressbible_orgs.pbOrgId));
    return ok(rows);
  } catch (error) {
    logger.error('Failed to list ProgressBible organizations', { error });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/** The stored organizations with these ProgressBible IDs, removed ones included. */
export async function findOrgsByIds(
  pbOrgIds: number[],
  tx?: DbTransaction
): Promise<Result<StoredProgressBibleOrg[]>> {
  if (pbOrgIds.length === 0) return ok([]);
  try {
    const rows = await (tx ?? db)
      .select({
        pbOrgId: progressbible_orgs.pbOrgId,
        name: progressbible_orgs.name,
        removedAt: progressbible_orgs.removedAt,
      })
      .from(progressbible_orgs)
      .where(inArray(progressbible_orgs.pbOrgId, pbOrgIds))
      .orderBy(asc(progressbible_orgs.pbOrgId));
    return ok(rows);
  } catch (error) {
    logger.error('Failed to look up ProgressBible organizations', {
      error,
      count: pbOrgIds.length,
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Inserts or refreshes each organization as seen at `seenAt`: sets its name and
 * `last_seen_at`, and clears `removed_at`. `first_seen_at` is set only on insert.
 * Rows are written in ID order so concurrent syncs take row locks in the same order.
 */
export async function upsertSeenOrgs(
  orgs: ProgressBibleOrganization[],
  seenAt: Date,
  tx?: DbTransaction
): Promise<Result<void>> {
  try {
    const ordered = [...orgs].sort((a, b) => a.id - b.id);
    for (const chunk of chunks(ordered)) {
      await (tx ?? db)
        .insert(progressbible_orgs)
        .values(
          chunk.map((org) => ({
            pbOrgId: org.id,
            name: org.name,
            firstSeenAt: seenAt,
            lastSeenAt: seenAt,
          }))
        )
        .onConflictDoUpdate({
          target: progressbible_orgs.pbOrgId,
          set: {
            name: sql`excluded.name`,
            lastSeenAt: sql`excluded.last_seen_at`,
            removedAt: null,
          },
        });
    }
    return ok(undefined);
  } catch (error) {
    logger.error('Failed to upsert ProgressBible organizations', { error, count: orgs.length });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/** Sets `removed_at` on the given organizations. */
export async function markRemoved(
  pbOrgIds: number[],
  removedAt: Date,
  tx?: DbTransaction
): Promise<Result<void>> {
  try {
    const ordered = [...pbOrgIds].sort((a, b) => a - b);
    for (const chunk of chunks(ordered)) {
      await (tx ?? db)
        .update(progressbible_orgs)
        .set({ removedAt })
        .where(inArray(progressbible_orgs.pbOrgId, chunk));
    }
    return ok(undefined);
  } catch (error) {
    logger.error('Failed to mark ProgressBible organizations removed', {
      error,
      count: pbOrgIds.length,
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
