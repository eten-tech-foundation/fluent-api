import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import postgres from 'postgres';

import {
  assertPgBossDoctorHealthy,
  assertPgBossSchemaOwner,
  formatPgBossCliFailure,
  fromPostgresSql,
  readPgBossSchemaOwnership,
  readPgBossSchemaVersion,
} from '@/lib/pg-boss-lifecycle';
import {
  PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION,
  PG_BOSS_RUNTIME_SCHEMA_VERSION,
  PG_BOSS_SCHEMA,
} from '@/lib/pg-boss-schema';

const [mode, ...extra] = process.argv.slice(2);
if ((mode && mode !== '--apply') || extra.length) {
  throw new Error('Usage: npm run queue:migrate-schema [-- --apply]');
}

// Use an explicit schema-owner URL. Do not fall back to DATABASE_URL or ambient config.
const connectionString = process.env.WORKER_QUEUE_MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error('WORKER_QUEUE_MIGRATION_DATABASE_URL is required');

const cliPath = resolve('node_modules/pg-boss/dist/cli.js');
const cliEnv = {
  ...process.env,
  PGBOSS_DATABASE_URL: connectionString,
  PGBOSS_SCHEMA: PG_BOSS_SCHEMA,
};
const sql = postgres(connectionString, { max: 1 });
const lifecycle = fromPostgresSql(sql);
const targetSchemaVersion = PG_BOSS_RUNTIME_SCHEMA_VERSION;
const sourceSchemaVersion = PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION;

function runPgBossCli(action: string, args: string[]): string {
  try {
    return execFileSync(process.execPath, [cliPath, ...args, '--schema', PG_BOSS_SCHEMA], {
      env: cliEnv,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(formatPgBossCliFailure(action, error));
  }
}

async function getSchemaVersion(): Promise<number> {
  const version = await readPgBossSchemaVersion(lifecycle);
  if (version === null) {
    throw new Error(
      `The ${PG_BOSS_SCHEMA} schema is missing or its version could not be determined`
    );
  }
  console.log(`Current schema version: ${version}`);
  if (version !== sourceSchemaVersion && version !== targetSchemaVersion) {
    throw new Error(
      `Refusing unexpected ${PG_BOSS_SCHEMA} schema version ${version}; expected ${sourceSchemaVersion} or ${targetSchemaVersion}`
    );
  }
  return version;
}

function verifySchemaWithDoctor(): void {
  const output = runPgBossCli('pg-boss doctor', ['doctor']);
  console.log(output.trim());
  assertPgBossDoctorHealthy(output);
}

try {
  const ownership = await readPgBossSchemaOwnership(lifecycle);
  if (!ownership) {
    throw new Error(
      `The ${PG_BOSS_SCHEMA} schema does not exist. Initialize a new database with npm run db:setup (or db:setup:<env>). This command upgrades installed schema ${sourceSchemaVersion} only.`
    );
  }
  console.log(
    `${PG_BOSS_SCHEMA} schema owner: ${ownership.owner}; connected role: ${ownership.currentRole}`
  );

  if (mode === '--apply') assertPgBossSchemaOwner(ownership, 'upgrade');

  const currentVersion = await getSchemaVersion();
  if (currentVersion === targetSchemaVersion) {
    verifySchemaWithDoctor();
    console.log(
      mode === '--apply'
        ? `Apply: ${PG_BOSS_SCHEMA} schema is already at target version ${targetSchemaVersion} with no drift; no changes made.`
        : `Inspect: ${PG_BOSS_SCHEMA} schema is at target version ${targetSchemaVersion} with no drift.`
    );
  } else if (mode !== '--apply') {
    console.log(
      `Inspect: SQL plan for migrating ${PG_BOSS_SCHEMA} schema ${sourceSchemaVersion} to ${targetSchemaVersion}:`
    );
    console.log(runPgBossCli('pg-boss migrate --dry-run', ['migrate', '--dry-run']).trim());
    console.log('No changes applied. Re-run with --apply to execute this migration.');
  } else {
    console.log(
      `Applying pg-boss schema migration ${sourceSchemaVersion} → ${targetSchemaVersion}.`
    );
    console.log(runPgBossCli('pg-boss migrate', ['migrate']).trim());
    const migratedVersion = await getSchemaVersion();
    if (migratedVersion !== targetSchemaVersion) {
      throw new Error(
        `Migration ended at schema version ${migratedVersion}, expected ${targetSchemaVersion}`
      );
    }
    verifySchemaWithDoctor();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'pg-boss schema migration failed');
  process.exitCode = 1;
} finally {
  await sql.end();
}
