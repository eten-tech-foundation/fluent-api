import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ensurePgBossSchemaInstalled, fromPostgresSql } from '@/lib/pg-boss-lifecycle';
import { PG_BOSS_SCHEMA } from '@/lib/pg-boss-schema';

const connectionString = process.env.ASSISTANT_CACHE_TEST_DATABASE_URL;

/** Opt-in proof against a freshly created, disposable local PostgreSQL database. */
describe.skipIf(!connectionString)(
  'assistant cache full PostgreSQL migration and app boot',
  () => {
    let sql: postgres.Sql;

    beforeAll(async () => {
      const url = new URL(connectionString!);
      if (
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
        !url.pathname.slice(1).startsWith('phase04_cache_verify_')
      ) {
        throw new Error(
          'Assistant cache integration proof requires a disposable local phase04 database'
        );
      }
      // The pg-boss construction plan manages its own transaction on one connection.
      sql = postgres(connectionString!, { max: 1 });
      const existing = await sql<{ count: number }[]>`
      SELECT COUNT(*)::integer AS count FROM information_schema.tables
      WHERE table_schema = 'public'
    `;
      if (existing[0].count !== 0)
        throw new Error('Assistant cache integration database is not fresh');
    });

    afterAll(async () => sql?.end());

    it('applies the full chain and boots the unchanged app with the resulting schema', async () => {
      await migrate(drizzle(sql), {
        migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
      });
      const [artifactTable] = await sql<{ tableName: string }[]>`
      SELECT table_name AS "tableName" FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'assistant_artifacts'
    `;
      expect(artifactTable).toEqual({ tableName: 'assistant_artifacts' });

      // Mirror provisioning and db:setup. Runtime startup requires an installed schema.
      await sql`CREATE SCHEMA ${sql(PG_BOSS_SCHEMA)}`;
      await ensurePgBossSchemaInstalled(fromPostgresSql(sql));
      process.env.DATABASE_URL = connectionString!;
      const { findCompletedArtifact, publishCompletedArtifact } =
        await import('@/domains/assistant/cache/assistant-cache.repository');
      const artifact = {
        cacheKey: 'd'.repeat(64),
        markdown: 'real PostgreSQL cache proof',
        cacheEpoch: '1',
        outputContractVersion: 'fluent-widgets-v1',
      };
      expect(await publishCompletedArtifact(artifact)).toBe(true);
      expect(await findCompletedArtifact(artifact.cacheKey)).toMatchObject({
        markdown: artifact.markdown,
      });
      const turnKey = 'e'.repeat(64);
      expect(
        await publishCompletedArtifact({
          cacheKey: turnKey,
          markdown: 'real PostgreSQL turn proof',
          cacheEpoch: '1',
          outputContractVersion: 'fluent-turn-v1',
        })
      ).toBe(true);
      expect(
        await publishCompletedArtifact({
          cacheKey: turnKey,
          markdown: 'second writer',
          cacheEpoch: '1',
          outputContractVersion: 'fluent-turn-v1',
        })
      ).toBe(false);
      expect(await findCompletedArtifact(turnKey)).toEqual({
        cacheKey: turnKey,
        markdown: 'real PostgreSQL turn proof',
        cacheEpoch: '1',
        outputContractVersion: 'fluent-turn-v1',
      });
      const { ensureAiSuggestionQueue, ensureExportQueues, initializeQueue, stopQueue } =
        await import('@/lib/queue');
      const boss = await initializeQueue();
      try {
        await ensureExportQueues(boss);
        await ensureAiSuggestionQueue(boss);
        const { default: app } = await import('@/app');
        const response = await app.request('/health');
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ status: 'healthy' });
      } finally {
        await stopQueue();
      }
    });
  },
  60000
);
