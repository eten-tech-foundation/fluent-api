import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import type { WorkerMetricsHooks } from './usfm-export.worker';

const mocks = vi.hoisted(() => ({
  stopRecovery: vi.fn(async () => {}),
  stopQueue: vi.fn(async () => {}),
  error: vi.fn(),
}));

vi.mock('@/lib/blob-storage', () => ({
  isBlobStorageConfigured: () => true,
  initializeBlobStorage: async () => {},
  deleteExpiredExports: async () => {},
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: mocks.error } }));
vi.mock('@/lib/queue', () => ({
  initializeQueue: async () => ({}),
  ensureExportQueues: async () => {},
  ensureAiSuggestionQueue: async () => {},
  stopQueue: mocks.stopQueue,
}));
vi.mock('./ai-trigger.worker', () => ({ registerAiTriggerWorker: async () => {} }));
vi.mock('./ingest-bible-text.worker', () => ({ registerDblIngestTextWorker: async () => {} }));
vi.mock('./queue-heartbeat', () => ({ emitHeartbeatMetrics: async () => {} }));
vi.mock('./usfm-import-recovery', () => ({ startUsfmImportRecovery: () => mocks.stopRecovery }));
vi.mock('./usfm-export.worker', () => ({
  // An active job must not introduce a second wait before pg-boss stops polling.
  registerUSFMExportWorker: async (_boss: unknown, hooks: WorkerMetricsHooks) =>
    hooks.onBatchStart?.(1),
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('WEBJOBS_SHUTDOWN_FILE', undefined);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function startWorker() {
  const signals = new Map<string, () => void>();
  vi.spyOn(process, 'on').mockImplementation((event, listener) => {
    if (event === 'SIGTERM' || event === 'SIGINT') signals.set(event, listener);
    return process;
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  await import('./standalone-worker');
  await vi.waitFor(() => expect(signals.has('SIGTERM')).toBe(true));
  return { signals, exit };
}

function setupShutdownFile() {
  const dir = mkdtempSync(join(tmpdir(), 'fluent-webjob-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'shutdown');
  vi.stubEnv('WEBJOBS_SHUTDOWN_FILE', file);
  return file;
}

it('drains recovery once and bounds a stalled queue close within the WebJob grace period', async () => {
  mocks.stopRecovery.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(resolve, 5_000))
  );
  mocks.stopQueue.mockReturnValueOnce(new Promise(() => {}));
  const { signals, exit } = await startWorker();
  signals.get('SIGTERM')!();
  signals.get('SIGINT')!();
  expect(mocks.stopRecovery).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(mocks.stopQueue).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.stopQueue).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(44_999);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(mocks.error).toHaveBeenCalledWith('Error during shutdown', {
    error: new Error('PgBoss queue stop timed out after 45000ms'),
  });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['before', 'after'])('honors a Kudu stop file created %s worker startup', async (when) => {
  const file = setupShutdownFile();
  if (when === 'before') writeFileSync(file, '');
  const { signals, exit } = await startWorker();
  await vi.advanceTimersByTimeAsync(0);
  if (when === 'after') {
    expect(exit).not.toHaveBeenCalled();
    writeFileSync(file, '');
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  signals.get('SIGTERM')!();
  expect(mocks.stopRecovery).toHaveBeenCalledOnce();
  expect(mocks.stopQueue).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps polling for Kudu and ignores signals while recovery drains', async () => {
  const file = setupShutdownFile();
  const recovery = Promise.withResolvers<void>();
  mocks.stopRecovery.mockReturnValueOnce(recovery.promise);
  const { signals, exit } = await startWorker();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(mocks.stopRecovery).not.toHaveBeenCalled();

  writeFileSync(file, '');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.stopRecovery).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  signals.get('SIGINT')!();
  signals.get('SIGTERM')!();
  expect(mocks.stopRecovery).toHaveBeenCalledOnce();
  expect(mocks.stopQueue).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();

  recovery.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.stopQueue).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(vi.getTimerCount()).toBe(0);
});
