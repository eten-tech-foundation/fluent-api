import { stopQueue } from '@/lib/queue';
import { withTimeout } from '@/lib/with-timeout';

// Include initialization and pool cleanup, which pg-boss's handler timeout excludes.
const QUEUE_SHUTDOWN_TIMEOUT_MS = 45_000;

export function stopQueueWithTimeout(): Promise<void> {
  return withTimeout(stopQueue(), QUEUE_SHUTDOWN_TIMEOUT_MS, 'PgBoss queue stop');
}
