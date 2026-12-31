import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Result } from '@/lib/types';

import env from '@/env';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type { ProgressBibleOrgSyncSummary } from './progressbible-orgs.types';

import { startProgressBibleOrgSync } from './progressbible-orgs.scheduler';

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const summary: ProgressBibleOrgSyncSummary = {
  received: 1,
  added: 1,
  renamed: 0,
  restored: 0,
  removed: 0,
  skipped: 0,
};
const originalKey = env.PROGRESSBIBLE_API_KEY;

describe('startProgressBibleOrgSync', () => {
  let stop: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    env.PROGRESSBIBLE_API_KEY = 'test-progressbible-key-0123456789abcdef';
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
    env.PROGRESSBIBLE_API_KEY = originalKey;
  });

  it('does nothing, and says so once, when no key is set', async () => {
    env.PROGRESSBIBLE_API_KEY = undefined;
    const sync = vi.fn();

    stop = startProgressBibleOrgSync({ sync });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);

    expect(sync).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      'ProgressBible organization sync disabled: PROGRESSBIBLE_API_KEY is not set'
    );
  });

  it('runs right after start (not during it), then once per interval', async () => {
    const sync = vi.fn().mockResolvedValue(ok(summary));

    stop = startProgressBibleOrgSync({ intervalMs: INTERVAL_MS, sync });
    expect(sync).not.toHaveBeenCalled(); // start returns before any network or DB work

    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('retries sooner after a failure, logging it, then returns to the interval', async () => {
    const sync = vi
      .fn()
      .mockResolvedValueOnce(err(ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE))
      .mockResolvedValue(ok(summary));

    stop = startProgressBibleOrgSync({
      intervalMs: INTERVAL_MS,
      retryAfterFailureMs: RETRY_MS,
      sync,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.warn).toHaveBeenCalledWith(
      { code: ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE, retryInMs: RETRY_MS },
      expect.stringContaining('ProgressBible organization sync failed; keeping the stored list')
    );

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(sync).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(sync).toHaveBeenCalledTimes(2); // back on the daily interval after the success
  });

  it('survives a sync that throws and tries again', async () => {
    const sync = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValue(ok(summary));

    stop = startProgressBibleOrgSync({
      intervalMs: INTERVAL_MS,
      retryAfterFailureMs: RETRY_MS,
      sync,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.error).toHaveBeenCalledWith(
      'ProgressBible organization sync threw; keeping the stored list',
      expect.objectContaining({ error: expect.any(Error) })
    );

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('never overlaps runs: the next one is scheduled only after the current one ends', async () => {
    let finish: (value: Result<ProgressBibleOrgSyncSummary>) => void = () => {};
    const sync = vi.fn(
      () =>
        new Promise<Result<ProgressBibleOrgSyncSummary>>((resolve) => {
          finish = resolve;
        })
    );

    stop = startProgressBibleOrgSync({ intervalMs: 1_000, sync });
    await vi.advanceTimersByTimeAsync(5_000); // first run still in flight
    expect(sync).toHaveBeenCalledTimes(1);

    finish(ok(summary));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('stops: no further runs once the returned function is called', async () => {
    const sync = vi.fn().mockResolvedValue(ok(summary));

    stop = startProgressBibleOrgSync({ intervalMs: INTERVAL_MS, sync });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(sync).toHaveBeenCalledTimes(1);
  });
});
