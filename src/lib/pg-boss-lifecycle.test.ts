import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';

import {
  assertPgBossDoctorHealthy,
  ensurePgBossSchemaInstalled,
  formatPgBossCliFailure,
} from '@/lib/pg-boss-lifecycle';
import { PG_BOSS_RUNTIME_SCHEMA_VERSION } from '@/lib/pg-boss-schema';

type LifecycleSql = Parameters<typeof ensurePgBossSchemaInstalled>[0];

function toPgliteLifecycleSql(db: PGlite): LifecycleSql {
  return {
    query: async <Row extends object>(text: string) => (await db.query<Row>(text)).rows,
    unsafe: async (planSql: string) => {
      await db.exec(planSql);
    },
  };
}

async function withPglite(run: (db: PGlite, sql: LifecycleSql) => Promise<void>) {
  const db = new PGlite();
  try {
    await run(db, toPgliteLifecycleSql(db));
  } finally {
    await db.close();
  }
}

describe('pg-boss schema lifecycle helpers', () => {
  it('installs the runtime schema on an empty pgboss schema and treats reruns as a no-op', async () => {
    await withPglite(async (db, sql) => {
      await db.exec('CREATE SCHEMA pgboss');

      const first = await ensurePgBossSchemaInstalled(sql);
      expect(first).toEqual({
        status: 'installed',
        version: PG_BOSS_RUNTIME_SCHEMA_VERSION,
        owner: 'postgres',
      });

      const queueCount = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM pgboss.queue'
      );
      expect(queueCount.rows[0].count).toBe(0);

      const second = await ensurePgBossSchemaInstalled(sql);
      expect(second).toEqual({
        status: 'already-installed',
        version: PG_BOSS_RUNTIME_SCHEMA_VERSION,
        owner: 'postgres',
      });
    });
  });

  it('fails when the pgboss namespace does not exist', async () => {
    await withPglite(async (_db, sql) => {
      await expect(ensurePgBossSchemaInstalled(sql)).rejects.toThrow(
        /pgboss schema does not exist/i
      );
    });
  });

  it('refuses installation when the connected role is not the pgboss schema owner', async () => {
    await withPglite(async (db, sql) => {
      await db.exec('CREATE ROLE api_user; CREATE SCHEMA pgboss AUTHORIZATION api_user;');

      await expect(ensurePgBossSchemaInstalled(sql)).rejects.toThrow(
        /Refusing pg-boss schema setup as postgres: pgboss objects must be created by schema owner api_user/
      );
    });
  });

  it('refuses partial unversioned objects in the pgboss schema', async () => {
    await withPglite(async (db, sql) => {
      await db.exec('CREATE SCHEMA pgboss; CREATE TABLE pgboss.orphan (id int);');

      await expect(ensurePgBossSchemaInstalled(sql)).rejects.toThrow(/partial pg-boss objects/i);
    });
  });

  it('refuses auto-upgrading an existing schema-26 installation and points to queue:migrate-schema', async () => {
    await withPglite(async (db, sql) => {
      await db.exec(`
        CREATE SCHEMA pgboss;
        CREATE TABLE pgboss.version (version int primary key);
        INSERT INTO pgboss.version (version) VALUES (26);
      `);

      await expect(ensurePgBossSchemaInstalled(sql)).rejects.toThrow(/queue:migrate-schema/);
    });
  });

  it('refuses unexpected schema versions', async () => {
    await withPglite(async (db, sql) => {
      await db.exec(`
        CREATE SCHEMA pgboss;
        CREATE TABLE pgboss.version (version int primary key);
        INSERT INTO pgboss.version (version) VALUES (25);
      `);

      await expect(ensurePgBossSchemaInstalled(sql)).rejects.toThrow(
        /unexpected pgboss schema version 25/i
      );
    });
  });

  it('forwards pg-boss CLI stdout and stderr recovery details on failure', () => {
    const cliError = Object.assign(new Error('Command failed'), {
      stdout:
        'Schema "pgboss" version 46\nINVALID (present but marked invalid)\n  pgboss.job.job_i14',
      stderr: new TextEncoder().encode(
        'rebuild: CREATE INDEX CONCURRENTLY job_i14 ON pgboss.job_common ...'
      ),
    });

    const formatted = formatPgBossCliFailure('pg-boss doctor', cliError);
    expect(formatted).toContain('INVALID (present but marked invalid)');
    expect(formatted).toContain('rebuild: CREATE INDEX CONCURRENTLY');
  });

  it('rejects lingering incomplete BAM async index builds reported by pg-boss doctor', () => {
    expect(() =>
      assertPgBossDoctorHealthy('Schema "pgboss" version 46 (latest: 46)\n\n✓ No drift detected')
    ).not.toThrow();

    expect(() =>
      assertPgBossDoctorHealthy(
        'Schema "pgboss" version 46 (latest: 46)\n\nBuilding (async index build in progress, not yet drift) (1):\n  job_common.job_i14\n\n✓ No drift detected'
      )
    ).toThrow(/incomplete async index builds/i);
  });
});
