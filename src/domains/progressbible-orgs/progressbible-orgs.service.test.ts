import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './progressbible-orgs.repository';
import { syncProgressBibleOrgs } from './progressbible-orgs.service';
import { buildOrgList, buildPbOrg, buildStoredOrg } from './progressbible-orgs.test-fixtures';

vi.mock('./progressbible-orgs.repository');

// Runs the callback with a stand-in transaction; commit/rollback is covered by the PGlite test.
vi.mock('@/db/transaction', () => ({
  runInTransaction: vi.fn(async (work: (tx: unknown) => unknown) => work({})),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe('syncProgressBibleOrgs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(repo.listOrgs).mockResolvedValue(ok([]));
    vi.mocked(repo.upsertSeenOrgs).mockResolvedValue(ok(undefined));
    vi.mocked(repo.markRemoved).mockResolvedValue(ok(undefined));
  });

  it('reports added, renamed, restored and removed organizations and writes them', async () => {
    vi.mocked(repo.listOrgs).mockResolvedValue(
      ok([
        buildStoredOrg(1),
        buildStoredOrg(2, { name: 'Old Name' }),
        buildStoredOrg(3, { removedAt: new Date('2026-01-01') }),
        buildStoredOrg(4),
        buildStoredOrg(5, { removedAt: new Date('2026-01-01') }),
      ])
    );
    const received = [buildPbOrg(1), buildPbOrg(2), buildPbOrg(3), buildPbOrg(6)];

    const result = await syncProgressBibleOrgs(async () => ok(buildOrgList(received, 2)));

    expect(result).toEqual(
      ok({ received: 4, added: 1, renamed: 1, restored: 1, removed: 1, skipped: 2 })
    );
    expect(repo.upsertSeenOrgs).toHaveBeenCalledWith(received, expect.any(Date), {});
    // 4 is newly missing; 5 was already removed, so it isn't marked again.
    expect(repo.markRemoved).toHaveBeenCalledWith([4], expect.any(Date), {});
  });

  it('keeps the first of repeated IDs and counts and logs the repeats', async () => {
    const received = [buildPbOrg(7, { name: 'First' }), buildPbOrg(7, { name: 'Second' })];

    const result = await syncProgressBibleOrgs(async () => ok(buildOrgList(received)));

    expect(result).toEqual(
      ok({ received: 1, added: 1, renamed: 0, restored: 0, removed: 0, skipped: 1 })
    );
    expect(repo.upsertSeenOrgs).toHaveBeenCalledWith([received[0]], expect.any(Date), {});
    expect(logger.warn).toHaveBeenCalledWith(
      { organizationId: 7, keptName: 'First', skippedName: 'Second' },
      'Skipping duplicate ProgressBible organization ID'
    );
  });

  it('does not mark anything removed when nothing is missing', async () => {
    vi.mocked(repo.listOrgs).mockResolvedValue(ok([buildStoredOrg(1)]));

    await syncProgressBibleOrgs(async () => ok(buildOrgList([buildPbOrg(1)])));

    expect(repo.markRemoved).not.toHaveBeenCalled();
  });

  it('passes a fetch failure through and changes nothing', async () => {
    const failure = err(ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE);

    const result = await syncProgressBibleOrgs(async () => failure);

    expect(result).toBe(failure);
    expect(repo.listOrgs).not.toHaveBeenCalled();
    expect(repo.upsertSeenOrgs).not.toHaveBeenCalled();
  });

  it('refuses an empty list rather than marking every stored organization removed', async () => {
    vi.mocked(repo.listOrgs).mockResolvedValue(ok([buildStoredOrg(1), buildStoredOrg(2)]));

    const result = await syncProgressBibleOrgs(async () => ok(buildOrgList([], 3)));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE);
      expect(result.error.message).toContain('no valid organizations returned (3 skipped)');
    }
    expect(repo.upsertSeenOrgs).not.toHaveBeenCalled();
    expect(repo.markRemoved).not.toHaveBeenCalled();
  });

  it.each([
    ['listing', () => vi.mocked(repo.listOrgs).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR))],
    [
      'upserting',
      () => vi.mocked(repo.upsertSeenOrgs).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR)),
    ],
  ])('returns the repository error when %s fails', async (_label, arrange) => {
    arrange();

    const result = await syncProgressBibleOrgs(async () => ok(buildOrgList([buildPbOrg(1)])));

    expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
    expect(repo.markRemoved).not.toHaveBeenCalled();
  });
});
