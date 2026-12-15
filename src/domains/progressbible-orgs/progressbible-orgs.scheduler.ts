import type { Result } from '@/lib/types';

import env from '@/env';
import { logger } from '@/lib/logger';
import { isProgressBibleConfigured } from '@/lib/services/progressbible/progressbible.client';

import type { ProgressBibleOrgSyncSummary } from './progressbible-orgs.types';

import { syncProgressBibleOrgs } from './progressbible-orgs.service';

/** After a failed sync, try again this soon instead of waiting a full interval. */
const RETRY_AFTER_FAILURE_MS = 15 * 60 * 1000;

interface ProgressBibleOrgSyncSchedule {
  intervalMs?: number;
  retryAfterFailureMs?: number;
  sync?: () => Promise<Result<ProgressBibleOrgSyncSummary>>;
}

/**
 * Starts the background organization sync: one run right away, then one every
 * `PROGRESSBIBLE_ORG_SYNC_INTERVAL_MS`, or sooner after a failure. Runs never overlap, never
 * throw, and never block startup (see "Degraded startup" in CONTEXT.md): a ProgressBible or
 * database outage is logged and retried, and the stored list is kept meanwhile.
 *
 * Does nothing when `PROGRESSBIBLE_API_KEY` is unset. Returns a function that stops the
 * schedule; a run already in flight finishes, but none follows it.
 */
export function startProgressBibleOrgSync({
  intervalMs = env.PROGRESSBIBLE_ORG_SYNC_INTERVAL_MS,
  retryAfterFailureMs = RETRY_AFTER_FAILURE_MS,
  sync = syncProgressBibleOrgs,
}: ProgressBibleOrgSyncSchedule = {}): () => void {
  if (!isProgressBibleConfigured()) {
    logger.info('ProgressBible organization sync disabled: PROGRESSBIBLE_API_KEY is not set');
    return () => {};
  }

  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const retryInMs = Math.min(retryAfterFailureMs, intervalMs);

  async function run() {
    let succeeded = false;
    try {
      const result = await sync();
      succeeded = result.ok;
      if (!result.ok) {
        logger.warn(
          { code: result.error.code, retryInMs },
          `ProgressBible organization sync failed; keeping the stored list: ${result.error.message}`
        );
      }
    } catch (error) {
      logger.error('ProgressBible organization sync threw; keeping the stored list', { error });
    }
    schedule(succeeded ? intervalMs : retryInMs);
  }

  function schedule(delayMs: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      void run();
    }, delayMs);
    // Never the reason the process stays alive (scripts, tests, shutdown).
    timer.unref();
  }

  schedule(0);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
