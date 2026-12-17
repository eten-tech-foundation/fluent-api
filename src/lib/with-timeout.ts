/**
 * Bound the wait without cancelling the underlying operation. A label rejects
 * on timeout, or the caller can supply a fallback for a recoverable timeout.
 */
export async function withTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  onTimeout: string | (() => T)
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  }).then(() => {
    if (typeof onTimeout === 'function') return onTimeout();
    throw new Error(`${onTimeout} timed out after ${timeoutMs}ms`);
  });

  try {
    return await Promise.race([task, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
