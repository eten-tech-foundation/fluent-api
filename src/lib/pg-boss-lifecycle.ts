import type postgres from 'postgres';

import { getConstructionPlans } from 'pg-boss';

import {
  PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION,
  PG_BOSS_RUNTIME_SCHEMA_VERSION,
  PG_BOSS_SCHEMA,
} from '@/lib/pg-boss-schema';

interface PgBossSchemaOwnership {
  currentRole: string;
  owner: string;
}

interface PgBossSchemaInstallResult {
  status: 'already-installed' | 'installed';
  version: number;
  owner: string;
}

// Fixed 2-int32 advisory lock key distinct from pg-boss's single bigint xact lock.
const PG_BOSS_INSTALL_LOCK_ARGS = '1718384997, 1885823599';

interface PgBossLifecycleSql {
  query: <Row extends object>(text: string) => Promise<Row[]>;
  unsafe: (planSql: string) => Promise<void>;
  withSession?: <T>(run: (session: PgBossLifecycleSql) => Promise<T>) => Promise<T>;
}

function toLifecycleSql(sql: postgres.Sql): PgBossLifecycleSql {
  return {
    query: async <Row extends object>(text: string) => sql.unsafe<Row[]>(text),
    unsafe: async (planSql: string) => {
      await sql.unsafe(planSql);
    },
  };
}

export function fromPostgresSql(sql: postgres.Sql): PgBossLifecycleSql {
  return {
    ...toLifecycleSql(sql),
    withSession: async <T>(run: (session: PgBossLifecycleSql) => Promise<T>) => {
      const reserved = await sql.reserve();
      try {
        return await run(toLifecycleSql(reserved));
      } finally {
        reserved.release();
      }
    },
  };
}

async function withInstallAdvisoryLock<T>(
  sql: PgBossLifecycleSql,
  run: (session: PgBossLifecycleSql) => Promise<T>
): Promise<T> {
  const execute = async (session: PgBossLifecycleSql): Promise<T> => {
    await session.query(`SELECT pg_advisory_lock(${PG_BOSS_INSTALL_LOCK_ARGS})`);
    let completed = false;
    try {
      const result = await run(session);
      completed = true;
      return result;
    } finally {
      await session
        .query(`SELECT pg_advisory_unlock(${PG_BOSS_INSTALL_LOCK_ARGS})`)
        .catch((error) => {
          // Preserve the original setup error if cleanup also fails.
          if (completed) throw error;
        });
    }
  };

  return sql.withSession ? sql.withSession(execute) : execute(sql);
}

export async function readPgBossSchemaOwnership(
  sql: PgBossLifecycleSql
): Promise<PgBossSchemaOwnership | null> {
  const [row] = await sql.query<PgBossSchemaOwnership>(`
    SELECT current_user AS "currentRole", pg_get_userbyid(nspowner) AS owner
    FROM pg_namespace
    WHERE nspname = '${PG_BOSS_SCHEMA}'
  `);
  return row ?? null;
}

export function assertPgBossSchemaOwner(
  ownership: PgBossSchemaOwnership,
  action: 'setup' | 'upgrade'
): void {
  if (ownership.currentRole !== ownership.owner) {
    throw new Error(
      `Refusing pg-boss schema ${action} as ${ownership.currentRole}: ${PG_BOSS_SCHEMA} objects must be created by schema owner ${ownership.owner} so the runtime can maintain them.`
    );
  }
}

export async function readPgBossSchemaVersion(sql: PgBossLifecycleSql): Promise<number | null> {
  try {
    const [row] = await sql.query<{ version: number }>(`
      SELECT version::int AS version
      FROM ${PG_BOSS_SCHEMA}.version
    `);
    return row?.version ?? null;
  } catch (error) {
    if ((error as { code?: string })?.code === '42P01') return null;
    throw error;
  }
}

async function countPartialPgBossObjects(sql: PgBossLifecycleSql): Promise<number> {
  const [row] = await sql.query<{ count: number }>(`
    SELECT (
      (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = '${PG_BOSS_SCHEMA}') +
      (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = '${PG_BOSS_SCHEMA}' AND t.typtype IN ('e', 'd')) +
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = '${PG_BOSS_SCHEMA}')
    )::int AS count
  `);
  return row?.count ?? 0;
}

/** Install only in an empty namespace. Leave upgrades to queue:migrate-schema. */
export async function ensurePgBossSchemaInstalled(
  sql: PgBossLifecycleSql
): Promise<PgBossSchemaInstallResult> {
  return withInstallAdvisoryLock(sql, async (lockedSql) => {
    const ownership = await readPgBossSchemaOwnership(lockedSql);
    if (!ownership) {
      throw new Error(
        `The ${PG_BOSS_SCHEMA} schema does not exist. Provision the database first (npm run db:bootstrap locally, or npm run db:provision:<env> for dev/qa).`
      );
    }
    assertPgBossSchemaOwner(ownership, 'setup');

    const existingVersion = await readPgBossSchemaVersion(lockedSql);
    if (existingVersion !== null) {
      if (existingVersion === PG_BOSS_RUNTIME_SCHEMA_VERSION) {
        return {
          status: 'already-installed',
          version: existingVersion,
          owner: ownership.owner,
        };
      }
      if (existingVersion === PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION) {
        throw new Error(
          `${PG_BOSS_SCHEMA} schema is at version ${PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION}; run npm run queue:migrate-schema -- --apply as ${ownership.owner} before starting the app.`
        );
      }
      throw new Error(
        `Refusing unexpected ${PG_BOSS_SCHEMA} schema version ${existingVersion}; expected ${PG_BOSS_RUNTIME_SCHEMA_VERSION}.`
      );
    }

    const partialObjects = await countPartialPgBossObjects(lockedSql);
    if (partialObjects > 0) {
      throw new Error(
        `The ${PG_BOSS_SCHEMA} schema contains partial pg-boss objects but no version row; refusing to overwrite it.`
      );
    }

    const plan = getConstructionPlans(PG_BOSS_SCHEMA, { createSchema: false });
    try {
      await lockedSql.unsafe(plan);
    } catch (error) {
      // The plan starts a transaction. An aborted transaction rejects the
      // session-level unlock in finally until we roll it back on this connection.
      await lockedSql.query('ROLLBACK').catch(() => {
        // Preserve the construction error if the connection was lost.
      });
      throw error;
    }

    const createdVersion = await readPgBossSchemaVersion(lockedSql);
    if (createdVersion !== PG_BOSS_RUNTIME_SCHEMA_VERSION) {
      throw new Error(
        `pg-boss schema installation ended at version ${createdVersion ?? 'unknown'}, expected ${PG_BOSS_RUNTIME_SCHEMA_VERSION}.`
      );
    }

    return {
      status: 'installed',
      version: createdVersion,
      owner: ownership.owner,
    };
  });
}

function decodeCliStream(stream: unknown): string {
  if (typeof stream === 'string') return stream.trim();
  if (stream instanceof Uint8Array) return new TextDecoder().decode(stream).trim();
  return '';
}

/** Preserve stdout/stderr guidance (e.g. invalid index rebuild SQL) when pg-boss CLI exits nonzero. */
export function formatPgBossCliFailure(action: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!error || typeof error !== 'object') return `${action} failed: ${message}`;

  const stdout = 'stdout' in error ? decodeCliStream(error.stdout) : '';
  const stderr = 'stderr' in error ? decodeCliStream(error.stderr) : '';
  const details = [stdout, stderr].filter(Boolean).join('\n');
  return details ? `${action} failed:\n${details}` : `${action} failed: ${message}`;
}

/** Doctor can exit successfully while an index is still building. */
export function assertPgBossDoctorHealthy(doctorOutput: string): void {
  if (/Building \(async index build in progress/i.test(doctorOutput)) {
    throw new Error(
      `pg-boss schema ${PG_BOSS_RUNTIME_SCHEMA_VERSION} still has incomplete async index builds in ${PG_BOSS_SCHEMA}.bam; runtime sets migrate: false so they will not finish automatically.\n${doctorOutput.trim()}`
    );
  }
}
