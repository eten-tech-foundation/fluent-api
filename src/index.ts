import 'dotenv/config';
import { serve } from '@hono/node-server';

import { shutdownInFlightGenerations } from '@/domains/assistant/assistant.cache';
import { reclaimOrphanedStorageObjects } from '@/domains/verse-audio/verse-audio.service';
import env from '@/env';
import { initializeAudioStorage, isAudioStorageConfigured } from '@/lib/audio-storage';
import { verifyBlobStorageOnBoot } from '@/lib/blob-storage';
import { startDeadLetterMonitor } from '@/lib/dead-letter-queues';
import { stopHttpAdmissionAndDrain } from '@/lib/http-shutdown';
import { logger } from '@/lib/logger';
import { initializeQueueWithRetry, stopQueue } from '@/lib/queue';
import { closeQueueDashboard } from '@/lib/queue-dashboard';

import app from './app';

const SHUTDOWN_DASHBOARD_TIMEOUT_MS = 5_000;
const SHUTDOWN_QUEUE_TIMEOUT_MS = 45_000;

function runBoundedShutdownStep(
  task: () => Promise<void>,
  timeoutMs: number,
  label: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    task().then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

// The listener opens before any external dependency is touched: Azure's
// startup probe kills the container if the port isn't open in time, and a
// database/storage flap must degrade those features (callers get 503) rather
// than take the whole site down with it. Each subsystem initializes on its own
// so one slow dependency cannot starve the others.
async function startServer() {
  try {
    logger.info('Starting Fluent API server');

    const server = serve({
      fetch: app.fetch,
      port: env.PORT,
    });

    logger.info(`Server is running on port ${env.PORT}`);

    let shuttingDown = false;
    let stopDeadLetterMonitor: (() => Promise<void>) | undefined;
    let audioReclaimInterval: NodeJS.Timeout | null = null;

    // Background init: each task is independent and never throws past its own
    // boundary. The queue loop keeps retrying until shutdown so a DB outage at
    // boot self-heals when connectivity returns.
    const queueReady = initializeQueueWithRetry(() => shuttingDown).then((boss) => {
      if (boss && !shuttingDown) {
        stopDeadLetterMonitor = startDeadLetterMonitor(boss);
      }
    });

    const blobVerified = verifyBlobStorageOnBoot().then(() => undefined);

    // Deleting a project unit cascades its recordings away, but Postgres cannot
    // delete an object in a bucket — this sweep is what actually frees those
    // bytes (and superseded takes on clean units). It only starts once the bucket
    // has answered, so bad credentials or a missing bucket surface here instead
    // of as an hourly failing sweep. Audio being optional, a failed probe is
    // logged and the API keeps serving; the probe result is recorded in the
    // storage module, so the verse-audio routes then answer 503 instead of a
    // 500 per request.
    const audioReady = (async () => {
      if (!isAudioStorageConfigured()) return;
      try {
        await initializeAudioStorage();
        audioReclaimInterval = setInterval(() => {
          reclaimOrphanedStorageObjects().catch((error) => {
            logger.error('Verse audio reclaim task failed', { error });
          });
        }, env.AUDIO_RECLAIM_INTERVAL_MS);
      } catch (error) {
        logger.error('Verse audio storage unavailable; reclaim sweep disabled', { error });
      }
    })();

    void Promise.allSettled([queueReady, blobVerified, audioReady]).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.error('Background initialization task failed', { reason: result.reason });
        }
      }
    });

    const gracefulShutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`${signal} received, shutting down server`);
      try {
        if (audioReclaimInterval) clearInterval(audioReclaimInterval);
        // Stop the monitor's timer now but drain its in-flight sweep alongside
        // the listener close. Awaiting it first would hold the socket open for
        // up to DLQ_SHUTDOWN_TIMEOUT_MS of the orchestrator's grace period.
        // stopDeadLetterMonitor may be unset if shutdown arrives mid-init.
        const monitorStopped = stopDeadLetterMonitor?.() ?? Promise.resolve();

        // Stop HTTP admission, then settle shared BT work and drain attached SSE responses.
        const httpStopped = stopHttpAdmissionAndDrain(server, shutdownInFlightGenerations).then(
          (outcome) => {
            if (outcome === 'forced')
              logger.warn('HTTP drain deadline reached; connections closed');
            else if (outcome === 'timed_out')
              logger.warn('HTTP drain deadline reached; forced close unavailable');
            else logger.info('HTTP server closed');
          }
        );

        await Promise.all([monitorStopped, httpStopped]);

        const [dashboardResult, queueResult] = await Promise.allSettled([
          runBoundedShutdownStep(
            closeQueueDashboard,
            SHUTDOWN_DASHBOARD_TIMEOUT_MS,
            'Queue dashboard close'
          ),
          runBoundedShutdownStep(stopQueue, SHUTDOWN_QUEUE_TIMEOUT_MS, 'PgBoss queue stop'),
        ]);
        if (dashboardResult.status === 'rejected') {
          logger.error('Failed to close queue dashboard cleanly during shutdown', {
            error: dashboardResult.reason,
          });
        }
        if (queueResult.status === 'rejected') {
          logger.error('Failed to stop PgBoss queue cleanly during shutdown', {
            error: queueResult.reason,
          });
        }
        if (dashboardResult.status === 'rejected' || queueResult.status === 'rejected') {
          process.exit(1);
          return;
        }

        logger.info('Shutdown completed');
        process.exit(0);
      } catch (error) {
        logger.error('Error during shutdown', { error });
        process.exit(1);
      }
    };

    process.on('SIGTERM', () => {
      void gracefulShutdown('SIGTERM');
    });
    process.on('SIGINT', () => {
      void gracefulShutdown('SIGINT');
    });
  } catch (error) {
    logger.error('Failed to start server', { error });
    process.exit(1);
  }
}

startServer();
