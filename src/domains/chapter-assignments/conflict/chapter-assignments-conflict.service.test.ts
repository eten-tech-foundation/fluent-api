import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbTransaction } from '@/lib/types';

import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './chapter-assignments-conflict.repository';
import {
  assertNoOpenVerseConflict,
  clearClaimConflictWhenResolved,
} from './chapter-assignments-conflict.service';

vi.mock('./chapter-assignments-conflict.repository', () => ({
  findIdForVerse: vi.fn(),
  lockById: vi.fn(),
  hasOpenVerseConflict: vi.fn(),
  clearClaimConflict: vi.fn(),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const tx = { _isMockTx: true } as unknown as DbTransaction;

describe('clearClaimConflictWhenResolved', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(repo.findIdForVerse).mockResolvedValue(7);
    vi.mocked(repo.lockById).mockResolvedValue(true);
    vi.mocked(repo.clearClaimConflict).mockResolvedValue(true);
  });

  it('locks the chapter, then clears the flags when no passage is left in conflict', async () => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(false);

    const result = await clearClaimConflictWhenResolved(12, 3401, tx);

    expect(result).toEqual(ok(undefined));
    expect(repo.findIdForVerse).toHaveBeenCalledWith(12, 3401, tx);
    expect(repo.lockById).toHaveBeenCalledWith(7, tx);
    expect(repo.clearClaimConflict).toHaveBeenCalledWith(7, tx);
    expect(vi.mocked(repo.lockById).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(repo.hasOpenVerseConflict).mock.invocationCallOrder[0]
    );
  });

  it('keeps the flags while another passage is still in conflict', async () => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(true);

    const result = await clearClaimConflictWhenResolved(12, 3401, tx);

    expect(result).toEqual(ok(undefined));
    expect(repo.clearClaimConflict).not.toHaveBeenCalled();
  });

  it('does nothing for a recording whose chapter has no assignment', async () => {
    vi.mocked(repo.findIdForVerse).mockResolvedValue(null);

    const result = await clearClaimConflictWhenResolved(12, 3401, tx);

    expect(result).toEqual(ok(undefined));
    expect(repo.lockById).not.toHaveBeenCalled();
    expect(repo.clearClaimConflict).not.toHaveBeenCalled();
  });
});

describe('assertNoOpenVerseConflict', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(repo.lockById).mockResolvedValue(true);
  });

  it('passes when no passage is in conflict', async () => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(false);

    expect(await assertNoOpenVerseConflict(7, tx)).toEqual(ok(undefined));
    expect(repo.lockById).toHaveBeenCalledWith(7, tx);
  });

  it('refuses with CHAPTER_ASSIGNMENT_HAS_CONFLICT when one is', async () => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(true);

    expect(await assertNoOpenVerseConflict(7, tx)).toEqual(
      err(ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT)
    );
  });

  it('answers not found when the chapter row is gone, without reading the rollup', async () => {
    vi.mocked(repo.lockById).mockResolvedValue(false);

    expect(await assertNoOpenVerseConflict(7, tx)).toEqual(
      err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND)
    );
    expect(repo.hasOpenVerseConflict).not.toHaveBeenCalled();
  });
});
