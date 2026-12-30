import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbTransaction } from '@/lib/types';

import { logger } from '@/lib/logger';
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
    vi.mocked(repo.findIdForVerse).mockResolvedValue(ok(7));
    vi.mocked(repo.lockById).mockResolvedValue(ok(true));
    vi.mocked(repo.clearClaimConflict).mockResolvedValue(ok(true));
  });

  it('locks the chapter, then clears the flags when no passage is left in conflict', async () => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(ok(false));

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
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(ok(true));

    const result = await clearClaimConflictWhenResolved(12, 3401, tx);

    expect(result).toEqual(ok(undefined));
    expect(repo.clearClaimConflict).not.toHaveBeenCalled();
  });

  it('does nothing, and warns, when the chapter row is gone before the lock', async () => {
    vi.mocked(repo.lockById).mockResolvedValue(ok(false));

    const result = await clearClaimConflictWhenResolved(12, 3401, tx);

    expect(result).toEqual(ok(undefined));
    expect(logger.warn).toHaveBeenCalled();
    expect(repo.hasOpenVerseConflict).not.toHaveBeenCalled();
    expect(repo.clearClaimConflict).not.toHaveBeenCalled();
  });

  it.each([
    ['finding the chapter', () => vi.mocked(repo.findIdForVerse)],
    ['locking it', () => vi.mocked(repo.lockById)],
    ['reading the rollup', () => vi.mocked(repo.hasOpenVerseConflict)],
    ['clearing the flags', () => vi.mocked(repo.clearClaimConflict)],
  ])('passes a database error through when %s fails', async (_step, failing) => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(ok(false));
    failing().mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const result = await clearClaimConflictWhenResolved(12, 3401, tx);

    expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
  });

  it('does nothing for a recording whose chapter has no assignment', async () => {
    vi.mocked(repo.findIdForVerse).mockResolvedValue(ok(null));

    const result = await clearClaimConflictWhenResolved(12, 3401, tx);

    expect(result).toEqual(ok(undefined));
    expect(repo.lockById).not.toHaveBeenCalled();
    expect(repo.clearClaimConflict).not.toHaveBeenCalled();
  });
});

describe('assertNoOpenVerseConflict', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(repo.lockById).mockResolvedValue(ok(true));
  });

  it('passes when no passage is in conflict', async () => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(ok(false));

    expect(await assertNoOpenVerseConflict(7, tx)).toEqual(ok(undefined));
    expect(repo.lockById).toHaveBeenCalledWith(7, tx);
  });

  it('refuses with CHAPTER_ASSIGNMENT_HAS_CONFLICT when one is', async () => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(ok(true));

    expect(await assertNoOpenVerseConflict(7, tx)).toEqual(
      err(ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT)
    );
  });

  it.each([
    ['locking the chapter', () => vi.mocked(repo.lockById)],
    ['reading the rollup', () => vi.mocked(repo.hasOpenVerseConflict)],
  ])('passes a database error through when %s fails', async (_step, failing) => {
    vi.mocked(repo.hasOpenVerseConflict).mockResolvedValue(ok(false));
    failing().mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    expect(await assertNoOpenVerseConflict(7, tx)).toEqual(err(ErrorCode.INTERNAL_ERROR));
  });

  it('answers not found when the chapter row is gone, without reading the rollup', async () => {
    vi.mocked(repo.lockById).mockResolvedValue(ok(false));

    expect(await assertNoOpenVerseConflict(7, tx)).toEqual(
      err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND)
    );
    expect(repo.hasOpenVerseConflict).not.toHaveBeenCalled();
  });
});
