import type {
  ProgressBibleOrganization,
  ProgressBibleOrganizationList,
} from '@/lib/services/progressbible/progressbible.types';
import type { DbTransaction, Result } from '@/lib/types';

import { runInTransaction } from '@/db/transaction';
import { logger } from '@/lib/logger';
import { getProgressBibleOrganizations } from '@/lib/services/progressbible/progressbible.client';
import { ErrorCode, ErrorMessages, ok } from '@/lib/types';

import type {
  ProgressBibleOrgSyncSummary,
  StoredProgressBibleOrg,
} from './progressbible-orgs.types';

import * as repo from './progressbible-orgs.repository';

type FetchOrganizations = () => Promise<Result<ProgressBibleOrganizationList>>;

/** Keeps the first row for each ID; later repeats are logged and counted as skipped. */
function dedupeById(organizations: ProgressBibleOrganization[]): {
  unique: ProgressBibleOrganization[];
  duplicates: number;
} {
  const byId = new Map<number, ProgressBibleOrganization>();
  let duplicates = 0;
  for (const org of organizations) {
    const first = byId.get(org.id);
    if (first) {
      duplicates += 1;
      logger.warn(
        { organizationId: org.id, keptName: first.name, skippedName: org.name },
        'Skipping duplicate ProgressBible organization ID'
      );
      continue;
    }
    byId.set(org.id, org);
  }
  return { unique: [...byId.values()], duplicates };
}

/** Compares the received list with what is stored; the counts a sync reports. */
function diff(received: ProgressBibleOrganization[], stored: StoredProgressBibleOrg[]) {
  const storedById = new Map(stored.map((org) => [org.pbOrgId, org]));
  const receivedIds = new Set(received.map((org) => org.id));
  let added = 0;
  let renamed = 0;
  let restored = 0;
  for (const org of received) {
    const existing = storedById.get(org.id);
    if (!existing) {
      added += 1;
      continue;
    }
    if (existing.name !== org.name) renamed += 1;
    if (existing.removedAt) restored += 1;
  }
  const newlyRemovedIds = stored
    .filter((org) => !org.removedAt && !receivedIds.has(org.pbOrgId))
    .map((org) => org.pbOrgId);
  return { added, renamed, restored, newlyRemovedIds };
}

/**
 * Copies ProgressBible's authoritative organization list into `progressbible_orgs`.
 *
 * - Organizations in the list are inserted or refreshed (name, `last_seen_at`) and un-removed.
 * - Stored organizations missing from the list are marked removed, never deleted.
 * - If ProgressBible can't be reached, or sends no valid organizations, nothing is changed:
 *   the last good copy stays, and the error is returned for the caller to log.
 * - The writes run in one transaction, so a failure part-way leaves the previous copy intact.
 */
export async function syncProgressBibleOrgs(
  fetchOrganizations: FetchOrganizations = getProgressBibleOrganizations
): Promise<Result<ProgressBibleOrgSyncSummary>> {
  const fetched = await fetchOrganizations();
  if (!fetched.ok) return fetched;

  const { unique, duplicates } = dedupeById(fetched.data.organizations);
  const skipped = fetched.data.skippedInvalid + duplicates;

  if (unique.length === 0) {
    logger.warn(
      { skipped },
      'ProgressBible returned no valid organizations; keeping the stored list unchanged'
    );
    return {
      ok: false,
      error: {
        code: ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE,
        message: `${ErrorMessages[ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE]}: no valid organizations returned (${skipped} skipped)`,
      },
    };
  }

  const seenAt = new Date();
  const result = await runInTransaction(async (tx) => {
    const stored = await repo.listOrgs(tx);
    if (!stored.ok) return stored;

    const { added, renamed, restored, newlyRemovedIds } = diff(unique, stored.data);

    const upserted = await repo.upsertSeenOrgs(unique, seenAt, tx);
    if (!upserted.ok) return upserted;

    if (newlyRemovedIds.length > 0) {
      const removed = await repo.markRemoved(newlyRemovedIds, seenAt, tx);
      if (!removed.ok) return removed;
    }

    return ok({
      received: unique.length,
      added,
      renamed,
      restored,
      removed: newlyRemovedIds.length,
      skipped,
    });
  });

  if (result.ok) logger.info(result.data, 'ProgressBible organization sync completed');
  return result;
}

/**
 * The stored ProgressBible organizations with these IDs, removed ones included (check
 * `removedAt`). IDs not in the list are simply absent from the result.
 */
export async function findProgressBibleOrgs(
  pbOrgIds: number[],
  tx?: DbTransaction
): Promise<Result<StoredProgressBibleOrg[]>> {
  return repo.findOrgsByIds(pbOrgIds, tx);
}
