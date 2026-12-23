import 'dotenv/config';
import { existsSync } from 'node:fs';

import {
  deleteExpiredExports,
  initializeBlobStorage,
  isBlobStorageConfigured,
} from '@/lib/blob-storage';
import { logger } from '@/lib/logger';
import {
  ensureAiSuggestionQueue,
  ensureExportQueues,
  initializeQueue,
  stopQueue,
} from '@/lib/queue';
import { stopQueueWithTimeout } from '@/lib/queue-shutdown';

import type { WorkerMetricsSnapshot } from './queue-heartbeat';
import type { WorkerMetricsHooks } from './usfm-export.worker';

import { registerAiTriggerWorker } from './ai-trigger.worker';
import { registerDblIngestTextWorker } from './ingest-bible-text.worker';
import { emitHeartbeatMetrics } from './queue-heartbeat';
import { registerUSFMExportWorker } from './usfm-export.worker';
import { startUsfmImportRecovery } from './usfm-import-recovery';

const workerMetrics: WorkerMetricsSnapshot = {
  startTime: Date.now(),
  jobsProcessed: 0,
  jobsFailed: 0,
  totalProcessingTime: 0,
  activeJobs: 0,
};

const metricsHooks: WorkerMetricsHooks = {
  onBatchStart(count) {
    workerMetrics.activeJobs += count;
  },
  onBatchEnd(count) {
    workerMetrics.activeJobs = Math.max(workerMetrics.activeJobs - count, 0);
  },
  onJobSuccess(durationMs) {
    workerMetrics.jobsProcessed += 1;
    workerMetrics.totalProcessingTime += durationMs;
  },
  onJobFailure(durationMs) {
    workerMetrics.jobsFailed += 1;
    workerMetrics.totalProcessingTime += durationMs;
  },
};

async function startWorker() {
  try {
    logger.info('Starting pg-boss worker in WebJob');

    if (isBlobStorageConfigured()) {
      await initializeBlobStorage();
    } else {
      // Without storage the worker cannot persist results; every job would
      // fail its retries. Refuse to start so the misconfiguration is loud.
      throw new Error(
        'Cloudflare R2 credentials (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY) are required for the export worker'
      );
    }

    const boss = await initializeQueue();

    await ensureExportQueues(boss);

    await ensureAiSuggestionQueue(boss);

    await registerUSFMExportWorker(boss, metricsHooks);
    await registerAiTriggerWorker(boss, metricsHooks);
    await registerDblIngestTextWorker(boss, metricsHooks);
    const stopUsfmImportRecovery = startUsfmImportRecovery(boss);

    logger.info('Worker started and listening for jobs');

    // Emit initial heartbeat on boot so post-deploy verification and ops monitoring
    // confirm worker liveness immediately without waiting a full 5-minute interval.
    emitHeartbeatMetrics(boss, workerMetrics).catch((error) => {
      logger.error('Initial heartbeat failed', { error });
    });

    const cleanupInterval = setInterval(() => {
      deleteExpiredExports().catch((error) => {
        logger.error('Cleanup task failed', { error });
      });
    }, 3600000);

    const heartbeatInterval = setInterval(
      () => {
        emitHeartbeatMetrics(boss, workerMetrics).catch((error) => {
          logger.error('Error in heartbeat', { error });
        });
      },
      5 * 60 * 1000
    );

    let shutdownFileInterval: NodeJS.Timeout | undefined;
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`${signal} received, shutting down worker`);
      clearInterval(shutdownFileInterval);
      clearInterval(heartbeatInterval);
      clearInterval(cleanupInterval);

      try {
        await stopUsfmImportRecovery();
        // pg-boss stops polling and drains active handlers during graceful stop.
        // Waiting on the metrics first would keep accepting work during shutdown.
        if (workerMetrics.activeJobs > 0) {
          logger.info(`Draining ${workerMetrics.activeJobs} active job(s) during shutdown`);
        }
        await stopQueueWithTimeout();
        if (workerMetrics.activeJobs > 0) {
          logger.warn(`Force shutdown with ${workerMetrics.activeJobs} active job(s)`);
        }
        logger.info('Worker shut down');
        process.exit(0);
      } catch (error) {
        logger.error('Error during shutdown', { error });
        process.exit(1);
      }
    };

    process.on('SIGTERM', () => {
      void shutdown('SIGTERM');
    });
    process.on('SIGINT', () => {
      void shutdown('SIGINT');
    });
    // Kudu creates a stop file. watchFile can miss its creation if the file
    // already exists by the time the watcher's first asynchronous stat runs.
    const shutdownFile = process.env.WEBJOBS_SHUTDOWN_FILE;
    if (shutdownFile) {
      const checkShutdownFile = () => {
        if (existsSync(shutdownFile)) void shutdown('WEBJOBS_SHUTDOWN_FILE');
      };
      shutdownFileInterval = setInterval(checkShutdownFile, 1_000);
      shutdownFileInterval.unref();
      checkShutdownFile();
    }

    process.on('uncaughtException', (error) => {
      logger.error('Uncaught exception in worker', {
        error: error.message,
        stack: error.stack,
      });
      void stopQueue();
      process.exit(1);
    });

    process.on('unhandledRejection', (reason) => {
      logger.error('Unhandled rejection in worker', { reason });
      void stopQueue();
      process.exit(1);
    });
  } catch (error) {
    logger.error('Failed to start worker', {
      error: error instanceof Error ? error.message : 'Unknown error',
      stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  }
}

startWorker();
