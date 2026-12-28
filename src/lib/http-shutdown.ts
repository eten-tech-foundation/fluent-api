import { withTimeout } from '@/lib/with-timeout';

const HTTP_DRAIN_TIMEOUT_MS = 5_000;

interface ClosableHttpServer {
  close: (callback: (error?: Error) => void) => unknown;
  closeAllConnections?: () => void;
}

type HttpDrainOutcome = 'drained' | 'forced' | 'timed_out';

/** Stop admission first, then give the listener and active producers one shared deadline. */
export function stopHttpAdmissionAndDrain(
  server: ClosableHttpServer,
  settleActiveResponses: () => Promise<void>,
  timeoutMs = HTTP_DRAIN_TIMEOUT_MS
): Promise<HttpDrainOutcome> {
  const listener = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  const drained = Promise.all([listener, settleActiveResponses()]).then(() => 'drained' as const);

  return withTimeout<HttpDrainOutcome>(drained, timeoutMs, () => {
    if (!server.closeAllConnections) return 'timed_out';
    server.closeAllConnections();
    return 'forced';
  });
}
