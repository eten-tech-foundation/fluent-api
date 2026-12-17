import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  serve: vi.fn(() => ({})),
  drain: vi.fn<() => Promise<string>>(),
  closeQueueDashboard: vi.fn(async () => {}),
  stopQueue: vi.fn(async () => {}),
  stopMonitor: vi.fn(async () => {}),
  loggerError: vi.fn(),
}));
vi.mock('@hono/node-server', () => ({ serve: mocks.serve }));
vi.mock('./app', () => ({ default: { fetch: vi.fn() } }));
vi.mock('@/env', () => ({ default: { PORT: 3000 } }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: mocks.loggerError },
}));
vi.mock('@/domains/assistant/assistant.cache', () => ({ shutdownInFlightGenerations: vi.fn() }));
vi.mock('@/domains/verse-audio/verse-audio.service', () => ({
  reclaimOrphanedStorageObjects: vi.fn(),
}));
vi.mock('@/lib/audio-storage', () => ({
  initializeAudioStorage: vi.fn(),
  isAudioStorageConfigured: () => false,
}));
vi.mock('@/lib/blob-storage', () => ({ verifyBlobStorageOnBoot: async () => {} }));
vi.mock('@/lib/dead-letter-queues', () => ({ startDeadLetterMonitor: () => mocks.stopMonitor }));
vi.mock('@/lib/http-shutdown', () => ({ stopHttpAdmissionAndDrain: mocks.drain }));
vi.mock('@/lib/queue', () => ({
  initializeQueueWithRetry: async () => ({}),
  stopQueue: mocks.stopQueue,
}));
vi.mock('@/lib/queue-dashboard', () => ({ closeQueueDashboard: mocks.closeQueueDashboard }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.drain.mockReset();
  mocks.closeQueueDashboard.mockReset().mockResolvedValue(undefined);
  mocks.stopQueue.mockReset().mockResolvedValue(undefined);
  mocks.stopMonitor.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mountServerWithSignals() {
  const signals = new Map<string, () => void>();
  vi.spyOn(process, 'on').mockImplementation((event, listener) => {
    if (event === 'SIGTERM' || event === 'SIGINT') signals.set(event, listener);
    return process;
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  await import('./index');
  await Promise.resolve();
  return { signals, exit };
}

it('drains and exits only once when both shutdown signals arrive repeatedly', async () => {
  let finish!: (value: string) => void;
  mocks.drain.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const { signals, exit } = await mountServerWithSignals();
  signals.get('SIGTERM')!();
  signals.get('SIGINT')!();
  signals.get('SIGTERM')!();
  expect(mocks.drain).toHaveBeenCalledOnce();
  expect(mocks.stopMonitor).toHaveBeenCalledOnce();
  expect(mocks.stopQueue).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
  finish('drained');
  await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0));
  expect(mocks.stopQueue).toHaveBeenCalledOnce();
  expect(mocks.closeQueueDashboard).toHaveBeenCalledOnce();
  signals.get('SIGINT')!();
  expect(mocks.drain).toHaveBeenCalledOnce();
});

it.each(['listener', 'monitor'])(
  'still closes both pools after a failed %s drain',
  async (failed) => {
    mocks.drain.mockResolvedValue('drained');
    const error = new Error('drain failed');
    if (failed === 'listener') mocks.drain.mockRejectedValue(error);
    else mocks.stopMonitor.mockRejectedValue(error);
    const { signals, exit } = await mountServerWithSignals();

    signals.get('SIGTERM')!();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(mocks.closeQueueDashboard).toHaveBeenCalledOnce();
    expect(mocks.stopQueue).toHaveBeenCalledOnce();
    expect(mocks.loggerError).toHaveBeenCalledWith('Failed to drain active work during shutdown', {
      error,
    });
  }
);

it('still stops the runtime queue when closing the dashboard rejects', async () => {
  mocks.drain.mockResolvedValue('drained');
  mocks.closeQueueDashboard.mockRejectedValue(new Error('dashboard close failed'));
  const { signals, exit } = await mountServerWithSignals();

  signals.get('SIGTERM')!();
  await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(1));
  expect(mocks.stopQueue).toHaveBeenCalledOnce();
  expect(mocks.loggerError).toHaveBeenCalledWith(
    'Failed to close queue dashboard cleanly during shutdown',
    expect.objectContaining({ error: expect.any(Error) })
  );
});

it('bounds a hanging dashboard close and still completes runtime queue shutdown', async () => {
  vi.useFakeTimers();
  mocks.drain.mockResolvedValue('drained');
  mocks.closeQueueDashboard.mockReturnValue(new Promise(() => {}));
  const { signals, exit } = await mountServerWithSignals();

  signals.get('SIGTERM')!();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(mocks.stopQueue).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
});

it('allows five seconds to drain and at most 45 more for both pools to close', async () => {
  vi.useFakeTimers();
  mocks.drain.mockImplementation(
    () => new Promise((resolve) => setTimeout(resolve, 5_000, 'forced'))
  );
  mocks.stopMonitor.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 5_000)));
  mocks.closeQueueDashboard.mockReturnValue(new Promise(() => {}));
  mocks.stopQueue.mockReturnValue(new Promise(() => {}));
  const { signals, exit } = await mountServerWithSignals();

  signals.get('SIGTERM')!();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(mocks.stopQueue).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.stopQueue).toHaveBeenCalledOnce();
  expect(mocks.closeQueueDashboard).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(44_999);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(mocks.loggerError).toHaveBeenCalledWith(
    'Failed to stop PgBoss queue cleanly during shutdown',
    { error: new Error('PgBoss queue stop timed out after 45000ms') }
  );
  expect(vi.getTimerCount()).toBe(0);
});
