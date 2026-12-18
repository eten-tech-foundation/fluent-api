import { afterEach, describe, expect, it, vi } from 'vitest';

import { reportDeadLetterQueues } from '@/lib/dead-letter-queues';
import { PG_BOSS_RUNTIME_SCHEMA_VERSION, PG_BOSS_SCHEMA } from '@/lib/pg-boss-schema';
import { fakeBoss, queueResult } from '@/test/utils/test-helpers';

const client = vi.hoisted(() => ({
  trackTrace: vi.fn(),
  trackMetric: vi.fn(),
}));
vi.mock('@/env', () => ({
  default: { NODE_ENV: 'production', APPLICATIONINSIGHTS_CONNECTION_STRING: 'test-only' },
}));
vi.mock('applicationinsights', () => ({
  default: {
    setup: () => ({ setAzureMonitorOptions: () => ({ start: () => {} }) }),
    defaultClient: client,
  },
}));

afterEach(() => vi.restoreAllMocks());

describe('dLQ Application Insights telemetry', () => {
  it('sends queryable dimensions through the real production logger without job payloads', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { boss, getQueues, executeSql } = fakeBoss();
    getQueues.mockResolvedValue([queueResult('usfm-export-dlq')]);
    executeSql.mockImplementation(async (query) => {
      if (query.includes(`${PG_BOSS_SCHEMA}.version`))
        return { rows: [{ version: PG_BOSS_RUNTIME_SCHEMA_VERSION }] };
      return {
        rows: [
          { depth: 1, queuedCount: 1, activeCount: 0, deferredCount: 0, oldestCreatedOn: null },
        ],
      };
    });

    await reportDeadLetterQueues(boss);

    expect(client.trackTrace).toHaveBeenCalledWith({
      message: 'Worker dead-letter queue contains jobs',
      severity: 2,
      properties: {
        event: 'worker_dlq_depth',
        queueName: 'usfm-export-dlq',
        depth: 1,
        queuedCount: 1,
        activeCount: 0,
        deferredCount: 0,
        oldestCreatedOn: null,
      },
    });

    expect(client.trackMetric).toHaveBeenCalledWith({
      name: 'worker_dlq_depth',
      value: 1,
      properties: {
        queueName: 'usfm-export-dlq',
      },
    });
  });
});
