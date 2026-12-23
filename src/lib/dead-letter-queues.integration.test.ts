import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { getConstructionPlans, PgBoss } from 'pg-boss';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ExportResult } from '@/domains/usfm/usfm.types';

import { createUSFMZipStreamAsync, getProjectName } from '@/domains/usfm/usfm.service';
import { uploadExportStream } from '@/lib/blob-storage';
import {
  deadLetterQueueName,
  DLQ_RETENTION_SECONDS,
  ensureWorkerQueue,
  reportDeadLetterQueues,
} from '@/lib/dead-letter-queues';
import { migrateExclusiveWorkerQueue } from '@/lib/exclusive-worker-queue-migration';
import { logger } from '@/lib/logger';
import { assertPgBossDoctorHealthy } from '@/lib/pg-boss-lifecycle';
import { PG_BOSS_RUNTIME_SCHEMA_VERSION, PG_BOSS_SCHEMA } from '@/lib/pg-boss-schema';
import {
  ensureAiSuggestionQueue,
  ensureExportQueues,
  initializeQueue,
  QUEUE_NAMES,
} from '@/lib/queue';
import { stopQueueWithTimeout } from '@/lib/queue-shutdown';
import { triggerAiSuggestions } from '@/lib/services/fluent-ai/fluent-ai.client';
import { registerAiTriggerWorker } from '@/workers/ai-trigger.worker';
import { registerUSFMExportWorker } from '@/workers/usfm-export.worker';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), metric: vi.fn() },
}));
vi.mock('@/domains/usfm/usfm.service', () => ({
  createUSFMZipStreamAsync: vi.fn(),
  getProjectName: vi.fn(),
}));
vi.mock('@/lib/blob-storage', () => ({ uploadExportStream: vi.fn() }));
vi.mock('@/lib/services/fluent-ai/fluent-ai.client', () => ({ triggerAiSuggestions: vi.fn() }));

const connectionString = process.env.DLQ_TEST_DATABASE_URL;

// This suite writes jobs and expires synthetic fixtures. Never use the app's
// DATABASE_URL or a shared database. See docs/runbooks/worker-dead-letter-queues.md.
describe.skipIf(!connectionString)('dead-letter queues with PostgreSQL and pg-boss 12', () => {
  let boss: PgBoss;
  let migrationSql: postgres.Sql;
  const errors: Error[] = [];
  const exportQueue = QUEUE_NAMES.USFM_EXPORT;
  const exportDlq = deadLetterQueueName(exportQueue);

  async function rows(name: string) {
    return (
      await boss
        .getDb()
        .executeSql(`SELECT * FROM ${PG_BOSS_SCHEMA}.job WHERE name = $1 ORDER BY created_on, id`, [
          name,
        ])
    ).rows;
  }

  beforeAll(async () => {
    const url = new URL(connectionString!);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname !== '/fluent_dlq_test'
    ) {
      throw new Error('DLQ tests require a disposable local database named fluent_dlq_test');
    }
    boss = new PgBoss({
      connectionString,
      schema: PG_BOSS_SCHEMA,
      supervise: false,
      schedule: false,
      max: 2,
    });
    boss.on('error', (error) => errors.push(error));
    await boss.start();
    if ((await boss.getQueues()).some((queue) => !queue.name.startsWith('__'))) {
      throw new Error('DLQ tests require an empty disposable database');
    }
    migrationSql = postgres(connectionString!, { max: 1 });
  });

  afterAll(async () => {
    await migrationSql?.end();
    await boss?.stop({ graceful: true });
    expect(errors).toEqual([]);
  });

  it('recognizes an unfinished index in the installed pg-boss doctor output even on exit 0', async () => {
    // Isolate the deliberately missing index from the live worker and its queues.
    const schema = `${PG_BOSS_SCHEMA}_doctor_test`;
    const sql = migrationSql;
    await sql`CREATE SCHEMA ${sql(schema)}`;
    try {
      await sql.unsafe(getConstructionPlans(schema, { createSchema: false }));
      await sql`DROP INDEX ${sql(schema)}.job_common_i14`;
      await sql`
        INSERT INTO ${sql(schema)}.bam (name, version, table_name, command)
        VALUES ('test', ${PG_BOSS_RUNTIME_SCHEMA_VERSION}, 'job_common',
          'CREATE INDEX CONCURRENTLY job_common_i14 ON job_common (name)')
      `;
      const output = execFileSync(
        process.execPath,
        ['node_modules/pg-boss/dist/cli.js', 'doctor', '--schema', schema],
        { env: { ...process.env, PGBOSS_DATABASE_URL: connectionString }, encoding: 'utf8' }
      );
      expect(output).toContain('job_common_i14');
      expect(() => assertPgBossDoctorHealthy(output)).toThrow(/incomplete async index builds/i);
    } finally {
      await sql`DROP SCHEMA ${sql(schema)} CASCADE`;
    }
  });

  it('drains the running handler and leaves the next job for another worker on shutdown', async () => {
    const name = 'shutdown-probe';
    await boss.createQueue(name);
    const first = await boss.send(name);
    const finish = Promise.withResolvers<void>();
    const handle = vi.fn(() => finish.promise);
    vi.stubEnv('DATABASE_URL', connectionString);
    try {
      const worker = await initializeQueue();
      await worker.work(name, { batchSize: 1 }, handle);
      await vi.waitFor(() => expect(handle).toHaveBeenCalledOnce(), { timeout: 5_000 });
      const stopping = stopQueueWithTimeout();
      await vi.waitFor(() =>
        expect(worker.getWipData()).toContainEqual(
          expect.objectContaining({ name, state: 'stopping' })
        )
      );
      const next = await boss.send(name);
      finish.resolve();
      await stopping;
      expect((await boss.getJobById(name, first!))?.state).toBe('completed');
      expect((await boss.getJobById(name, next!))?.state).toBe('created');
      expect(handle).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      vi.unstubAllEnvs();
      await stopQueueWithTimeout();
    }
  }, 15_000);

  it('keeps legacy source history and existing DLQ rows unchanged during setup', async () => {
    const source = 'legacy-history-probe';
    const dlq = deadLetterQueueName(source);
    await boss.createQueue(dlq);
    await boss.createQueue(source, { policy: 'standard', retryLimit: 0 });
    const oldSourceId = await boss.send(source, { projectUnitId: 10 });
    await boss.fetch(source);
    await boss.fail(source, oldSourceId!, new Error('legacy failure'));
    await boss.send(dlq, { originalPayload: 'keep this evidence' });
    const sourceBefore = await rows(source);
    const dlqBefore = await rows(dlq);
    await ensureWorkerQueue(boss, source, { policy: 'exclusive', retryLimit: 0 });
    await ensureWorkerQueue(boss, source, { policy: 'exclusive', retryLimit: 0 });
    expect(await rows(source)).toEqual(sourceBefore);
    expect(await rows(dlq)).toEqual(dlqBefore);
    expect(await boss.getQueue(source)).toMatchObject({
      policy: 'standard',
      deadLetter: dlq,
    });
    expect(await boss.getQueue(dlq)).toMatchObject({
      retentionSeconds: DLQ_RETENTION_SECONDS,
    });
  });

  it('preserves custom routing and monitors retained and new failures after setup', async () => {
    const source = 'custom-routing-probe';
    const destination = 'custom-failures';
    await boss.createQueue(destination, {
      retentionSeconds: DLQ_RETENTION_SECONDS * 2,
      deleteAfterSeconds: DLQ_RETENTION_SECONDS * 2,
    });
    await boss.createQueue(source, {
      policy: 'standard',
      deadLetter: destination,
      retryLimit: 0,
    });
    await boss.send(destination, { fixture: 'retained custom failure' });
    const before = await rows(destination);

    await ensureWorkerQueue(boss, source, { policy: 'exclusive', retryLimit: 0 });
    await ensureWorkerQueue(boss, source, { policy: 'exclusive', retryLimit: 0 });

    expect(await boss.getQueue(source)).toMatchObject({
      policy: 'standard',
      deadLetter: destination,
    });
    expect(await boss.getQueue(deadLetterQueueName(source))).toBeNull();
    expect(await boss.getQueue(destination)).toMatchObject({
      retentionSeconds: DLQ_RETENTION_SECONDS * 2,
      deleteAfterSeconds: DLQ_RETENTION_SECONDS * 2,
    });
    expect(await rows(destination)).toEqual(before);

    const id = await boss.send(source, { fixture: 'new custom failure' });
    await boss.fetch(source);
    await boss.fail(source, id!, new Error('custom destination failure'));
    const retained = await rows(destination);
    expect(retained).toHaveLength(2);
    await reportDeadLetterQueues(boss);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'worker_dlq_depth', queueName: destination, depth: 2 }),
      expect.any(String)
    );
    expect(await rows(destination)).toEqual(retained);
  });

  it('refuses the schema-26-only policy migration after the schema upgrade', async () => {
    await ensureExportQueues(boss);
    const before = await rows(exportQueue);

    await expect(migrateExclusiveWorkerQueue(migrationSql, exportQueue, true)).rejects.toThrow(
      'Migration requires the pg-boss 12.1.1 schema version 26'
    );

    expect(await rows(exportQueue)).toEqual(before);
    expect((await boss.getQueue(exportQueue))?.policy).toBe('exclusive');
  });

  it('enforces exclusive singleton dedupe on shared and dedicated queues', async () => {
    await ensureExportQueues(boss);
    await boss.createQueue('exclusive-partition-probe', { policy: 'exclusive', partition: true });
    const options = { singletonKey: 'partition-dedupe-proof' };
    for (const queueName of [exportQueue, 'exclusive-partition-probe']) {
      const id = await boss.send(queueName, { fixture: 'dedupe' }, options);
      expect(id).toBeTruthy();
      expect(await boss.send(queueName, { fixture: 'duplicate' }, options)).toBeNull();
      await boss.cancel(queueName, id!);
    }
  });

  it('tracks a terminal failure back to its source and clears the DLQ only after recovery', async () => {
    await ensureWorkerQueue(boss, 'retry-probe', { retryLimit: 1, retryDelay: 0 });
    const payload = { projectUnitId: 20, requestedBy: 7 };
    const id = await boss.send('retry-probe', payload);
    await boss.fetch('retry-probe');
    await boss.fail('retry-probe', id!, new Error('first attempt'));
    expect((await boss.getJobById('retry-probe', id!))?.state).toBe('retry');
    await reportDeadLetterQueues(boss);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ queueName: 'retry-probe-dlq', depth: 0 }),
      expect.any(String)
    );
    await boss.fetch('retry-probe');
    await boss.fail('retry-probe', id!, new Error('terminal attempt'));
    const before = await rows('retry-probe-dlq');
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      state: 'created',
      data: payload,
      source_name: 'retry-probe',
      source_id: id,
      source_root_id: id,
      source_output: { message: 'terminal attempt' },
    });
    expect(before[0].id).not.toBe(id);
    expect((before[0].keep_until.getTime() - before[0].created_on.getTime()) / 1000).toBeCloseTo(
      DLQ_RETENTION_SECONDS,
      0
    );
    await reportDeadLetterQueues(boss);
    await reportDeadLetterQueues(boss);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'worker_dlq_depth',
        queueName: 'retry-probe-dlq',
        depth: 1,
      }),
      expect.any(String)
    );
    expect(await rows('retry-probe-dlq')).toEqual(before);

    await boss.retry('retry-probe', id!);
    const [retried] = await boss.fetch('retry-probe');
    expect(retried.id).toBe(id);
    await boss.complete('retry-probe', retried.id);
    expect((await boss.getJobById('retry-probe', id!))?.state).toBe('completed');
    expect(await rows('retry-probe-dlq')).toEqual(before);
    await boss.deleteJob('retry-probe-dlq', before[0].id);
    expect(await rows('retry-probe-dlq')).toHaveLength(0);
    vi.mocked(logger.metric).mockClear();
    await reportDeadLetterQueues(boss);
    expect(logger.metric).toHaveBeenCalledWith('worker_dlq_depth', 0, {
      queueName: 'retry-probe-dlq',
    });
  });

  it('runs the real export worker through an upload failure and exhausted retries', async () => {
    await boss.updateQueue(exportQueue, { retryLimit: 1, retryDelay: 0, retryBackoff: false });
    vi.mocked(createUSFMZipStreamAsync).mockImplementation(async () => {
      const data: ExportResult = { stream: Readable.from(['zip']), cleanup: vi.fn() };
      return { ok: true, data };
    });
    vi.mocked(uploadExportStream).mockRejectedValue(new Error('simulated R2 outage'));
    await registerUSFMExportWorker(boss);
    const payload = { projectUnitId: 30, requestedBy: 7 };
    const id = await boss.send(exportQueue, payload);
    await vi.waitFor(
      async () => {
        expect((await boss.getJobById(exportQueue, id!))?.state).toBe('failed');
      },
      { timeout: 15_000, interval: 100 }
    );
    expect(uploadExportStream).toHaveBeenCalledTimes(2);
    expect(await rows(exportDlq)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: payload,
          state: 'created',
          source_output: expect.objectContaining({
            message: expect.stringContaining('simulated R2 outage'),
          }),
        }),
      ])
    );
  }, 20_000);

  it('lets a transient export failure recover without adding a DLQ entry', async () => {
    const dlqBefore = await rows(exportDlq);
    vi.mocked(uploadExportStream)
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValue({
        filename: 'export.zip',
        sizeBytes: 3,
        expiresAt: new Date(Date.now() + 60_000),
      });
    vi.mocked(getProjectName).mockResolvedValue({ ok: true, data: 'Test' });
    const id = await boss.send(exportQueue, { projectUnitId: 31, requestedBy: 7 });
    await vi.waitFor(
      async () => {
        expect((await boss.getJobById(exportQueue, id!))?.state).toBe('completed');
      },
      { timeout: 15_000, interval: 100 }
    );
    expect(await rows(exportDlq)).toEqual(dlqBefore);
  }, 20_000);

  it('routes each failed AI batch member to its DLQ through the real worker', async () => {
    await ensureAiSuggestionQueue(boss);
    await boss.updateQueue(QUEUE_NAMES.AI_SUGGESTIONS, {
      retryLimit: 1,
      retryDelay: 0,
      retryBackoff: false,
    });
    vi.mocked(triggerAiSuggestions).mockRejectedValue(new Error('simulated AI outage'));
    await registerAiTriggerWorker(boss, {});
    const ids: Array<string | null> = [];
    for (const projectUnitId of [40, 41]) {
      ids.push(
        await boss.send(
          QUEUE_NAMES.AI_SUGGESTIONS,
          {
            projectUnitId,
            bibleId: 1,
            bookCode: 'GEN',
            chapterNumber: 1,
            verseStart: 1,
            verseEnd: 2,
          },
          { singletonKey: `project-unit-${projectUnitId}` }
        )
      );
    }
    expect(ids.every(Boolean)).toBe(true);
    await vi.waitFor(
      async () => {
        for (const id of ids)
          expect((await boss.getJobById(QUEUE_NAMES.AI_SUGGESTIONS, id!))?.state).toBe('failed');
      },
      { timeout: 15_000, interval: 100 }
    );
    expect(await rows('ai-suggestions-dlq')).toHaveLength(2);
    await reportDeadLetterQueues(boss);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ queueName: 'ai-suggestions-dlq', depth: 2 }),
      expect.any(String)
    );
  }, 20_000);

  it('observes worker timeouts and pg-boss retention, including an accurate return to zero', async () => {
    await ensureWorkerQueue(boss, 'expiry-probe', { retryLimit: 0, expireInSeconds: 1 });
    const id = await boss.send('expiry-probe', { fixture: 'expired worker' });
    await boss.fetch('expiry-probe');
    // Only this synthetic fixture is aged. No production or pre-existing data.
    await boss
      .getDb()
      .executeSql(
        `UPDATE ${PG_BOSS_SCHEMA}.job SET started_on = now() - interval '2 seconds' WHERE name = $1 AND id = $2`,
        ['expiry-probe', id]
      );
    await boss.supervise('expiry-probe');
    expect((await boss.getJobById('expiry-probe', id!))?.state).toBe('failed');
    expect(await rows('expiry-probe-dlq')).toHaveLength(1);
    await reportDeadLetterQueues(boss);
    const retained = await rows('expiry-probe-dlq');
    await boss.supervise('expiry-probe-dlq');
    expect(await rows('expiry-probe-dlq')).toEqual(retained);
    await boss
      .getDb()
      .executeSql(
        `UPDATE ${PG_BOSS_SCHEMA}.job SET keep_until = now() - interval '1 second' WHERE name = $1`,
        ['expiry-probe-dlq']
      );
    await boss
      .getDb()
      .executeSql(`UPDATE ${PG_BOSS_SCHEMA}.queue SET maintain_on = NULL WHERE name = $1`, [
        'expiry-probe-dlq',
      ]);
    await boss.supervise('expiry-probe-dlq');
    expect(await rows('expiry-probe-dlq')).toHaveLength(0);
    await reportDeadLetterQueues(boss);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ queueName: 'expiry-probe-dlq', depth: 0 }),
      expect.any(String)
    );
  });
});
