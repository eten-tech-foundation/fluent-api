import { PGlite } from '@electric-sql/pglite';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertPgBossDoctorHealthy,
  assertPgBossSchemaOwner,
  ensurePgBossSchemaInstalled,
  formatPgBossCliFailure,
  fromPostgresSql,
} from '@/lib/pg-boss-lifecycle';
import {
  PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION,
  PG_BOSS_RUNTIME_SCHEMA_VERSION,
  PG_BOSS_SCHEMA,
} from '@/lib/pg-boss-schema';

type LifecycleSql = Parameters<typeof ensurePgBossSchemaInstalled>[0];

function toPgliteLifecycleSql(db: PGlite, trace?: string[]): LifecycleSql {
  return {
    query: async <Row extends object>(text: string) => {
      trace?.push(text.trim());
      return (await db.query<Row>(text)).rows;
    },
    unsafe: async (planSql: string) => {
      trace?.push('UNSAFE_PLAN');
      await db.exec(planSql);
    },
  };
}

describe('pg-boss schema lifecycle helpers', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  beforeEach(async () => {
    await db.exec(`DROP SCHEMA IF EXISTS ${PG_BOSS_SCHEMA} CASCADE; DROP ROLE IF EXISTS api_user;`);
  });

  afterAll(async () => {
    await db?.close();
  });

  it('installs schema under an advisory lock and treats reruns as a no-op', async () => {
    await db.exec(`CREATE SCHEMA ${PG_BOSS_SCHEMA}`);
    const trace: string[] = [];
    const tracedSql = toPgliteLifecycleSql(db, trace);

    const first = await ensurePgBossSchemaInstalled(tracedSql);
    expect(first).toEqual({
      status: 'installed',
      version: PG_BOSS_RUNTIME_SCHEMA_VERSION,
      owner: 'postgres',
    });
    expect(trace[0]).toMatch(/^SELECT pg_advisory_lock\(/);
    expect(trace.at(-1)).toMatch(/^SELECT pg_advisory_unlock\(/);
    expect(trace).toContain('UNSAFE_PLAN');

    const queueCount = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ${PG_BOSS_SCHEMA}.queue`
    );
    expect(queueCount.rows[0].count).toBe(0);

    trace.length = 0;
    const second = await ensurePgBossSchemaInstalled(tracedSql);
    expect(second).toEqual({
      status: 'already-installed',
      version: PG_BOSS_RUNTIME_SCHEMA_VERSION,
      owner: 'postgres',
    });
    expect(trace[0]).toMatch(/^SELECT pg_advisory_lock\(/);
    expect(trace.at(-1)).toMatch(/^SELECT pg_advisory_unlock\(/);
    expect(trace).not.toContain('UNSAFE_PLAN');
  }, 30_000);

  it('serializes concurrent installs so the second caller sees already-installed', async () => {
    await db.exec(`CREATE SCHEMA ${PG_BOSS_SCHEMA}`);
    let tail = Promise.resolve();
    let unsafeCalls = 0;

    const serializedSql: LifecycleSql = {
      ...toPgliteLifecycleSql(db),
      withSession: async (run) => {
        const previous = tail;
        let releaseQueue!: () => void;
        tail = new Promise<void>((resolve) => {
          releaseQueue = resolve;
        });
        await previous;
        try {
          return await run({
            ...toPgliteLifecycleSql(db),
            unsafe: async (planSql) => {
              unsafeCalls += 1;
              await Promise.resolve();
              await db.exec(planSql);
            },
          });
        } finally {
          releaseQueue();
        }
      },
    };

    const [first, second] = await Promise.all([
      ensurePgBossSchemaInstalled(serializedSql),
      ensurePgBossSchemaInstalled(serializedSql),
    ]);

    expect(first).toEqual({
      status: 'installed',
      version: PG_BOSS_RUNTIME_SCHEMA_VERSION,
      owner: 'postgres',
    });
    expect(second).toEqual({
      status: 'already-installed',
      version: PG_BOSS_RUNTIME_SCHEMA_VERSION,
      owner: 'postgres',
    });
    expect(unsafeCalls).toBe(1);
  }, 30_000);

  it('reserves and releases a single postgres.js session for locked lifecycle checks', async () => {
    const release = vi.fn();
    const reservedUnsafe = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ currentRole: 'api_user', owner: 'api_user' }])
      .mockResolvedValueOnce([{ version: PG_BOSS_RUNTIME_SCHEMA_VERSION }])
      .mockResolvedValueOnce([]);
    const poolUnsafe = vi.fn();
    // Use lazy, unconnected clients to keep both postgres.js interfaces intact.
    const reserved = Object.assign(postgres(), { unsafe: reservedUnsafe, release });
    const fakePool = Object.assign(postgres(), {
      unsafe: poolUnsafe,
      reserve: vi.fn(async () => reserved),
    });

    const result = await ensurePgBossSchemaInstalled(fromPostgresSql(fakePool));
    expect(result).toEqual({
      status: 'already-installed',
      version: PG_BOSS_RUNTIME_SCHEMA_VERSION,
      owner: 'api_user',
    });
    expect(poolUnsafe).not.toHaveBeenCalled();
    expect(reservedUnsafe.mock.calls[0][0]).toMatch(/^SELECT pg_advisory_lock\(/);
    expect(reservedUnsafe.mock.calls.at(-1)?.[0]).toMatch(/^SELECT pg_advisory_unlock\(/);
    expect(release).toHaveBeenCalledOnce();
  });

  it('fails when the pgboss namespace does not exist', async () => {
    await expect(ensurePgBossSchemaInstalled(toPgliteLifecycleSql(db))).rejects.toThrow(
      /pgboss schema does not exist/i
    );
  });

  it('refuses installation when the connected role is not the pgboss schema owner', async () => {
    await db.exec(`CREATE ROLE api_user; CREATE SCHEMA ${PG_BOSS_SCHEMA} AUTHORIZATION api_user;`);

    await expect(ensurePgBossSchemaInstalled(toPgliteLifecycleSql(db))).rejects.toThrow(
      /Refusing pg-boss schema setup as postgres: pgboss objects must be created by schema owner api_user/
    );
  });

  it('uses the same ownership check for explicit upgrades', () => {
    const ownership = { currentRole: 'postgres', owner: 'api_user' };
    expect(() => assertPgBossSchemaOwner(ownership, 'upgrade')).toThrow(
      /Refusing pg-boss schema upgrade as postgres.*schema owner api_user/
    );
    expect(() =>
      assertPgBossSchemaOwner({ ...ownership, currentRole: 'api_user' }, 'upgrade')
    ).not.toThrow();
  });

  it('preserves the setup failure if unlocking the session also fails', async () => {
    const failure = new Error('setup failed');
    const sql = toPgliteLifecycleSql(db);
    const query = vi
      .spyOn(sql, 'query')
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(new Error('unlock failed'));
    await expect(ensurePgBossSchemaInstalled(sql)).rejects.toBe(failure);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2][0]).toContain('pg_advisory_unlock');
  });

  it('rolls back failed construction before unlocking and allows a clean retry', async () => {
    await db.exec(`CREATE SCHEMA ${PG_BOSS_SCHEMA}`);
    const trace: string[] = [];
    const sql = toPgliteLifecycleSql(db, trace);
    const install = sql.unsafe;
    // Fail after the DDL, inside the vendor plan's explicit transaction.
    sql.unsafe = (plan) => install(plan.replace('COMMIT;', 'SELECT 1/0; COMMIT;'));

    await expect(ensurePgBossSchemaInstalled(sql)).rejects.toMatchObject({ code: '22012' });
    expect(trace.slice(-2)).toEqual([
      'ROLLBACK',
      expect.stringMatching(/^SELECT pg_advisory_unlock/),
    ]);
    const locks = await db.query(
      "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()"
    );
    expect(locks.rows).toHaveLength(0);
    await expect(ensurePgBossSchemaInstalled(toPgliteLifecycleSql(db))).resolves.toMatchObject({
      status: 'installed',
    });
  });

  it('releases the advisory lock when refusing partial unversioned objects', async () => {
    await db.exec(
      `CREATE SCHEMA ${PG_BOSS_SCHEMA}; CREATE TABLE ${PG_BOSS_SCHEMA}.orphan (id int);`
    );
    const trace: string[] = [];

    await expect(ensurePgBossSchemaInstalled(toPgliteLifecycleSql(db, trace))).rejects.toThrow(
      /partial pg-boss objects/i
    );
    expect(trace[0]).toMatch(/^SELECT pg_advisory_lock\(/);
    expect(trace.at(-1)).toMatch(/^SELECT pg_advisory_unlock\(/);
  });

  it('releases the advisory lock when refusing legacy schema-26 upgrades', async () => {
    await db.exec(`
      CREATE SCHEMA ${PG_BOSS_SCHEMA};
      CREATE TABLE ${PG_BOSS_SCHEMA}.version (version int primary key);
      INSERT INTO ${PG_BOSS_SCHEMA}.version (version) VALUES (${PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION});
    `);
    const trace: string[] = [];

    await expect(ensurePgBossSchemaInstalled(toPgliteLifecycleSql(db, trace))).rejects.toThrow(
      /queue:migrate-schema/
    );
    expect(trace[0]).toMatch(/^SELECT pg_advisory_lock\(/);
    expect(trace.at(-1)).toMatch(/^SELECT pg_advisory_unlock\(/);
  });

  it('refuses unexpected schema versions', async () => {
    await db.exec(`
      CREATE SCHEMA ${PG_BOSS_SCHEMA};
      CREATE TABLE ${PG_BOSS_SCHEMA}.version (version int primary key);
      INSERT INTO ${PG_BOSS_SCHEMA}.version (version) VALUES (25);
    `);

    await expect(ensurePgBossSchemaInstalled(toPgliteLifecycleSql(db))).rejects.toThrow(
      /unexpected pgboss schema version 25/i
    );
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
