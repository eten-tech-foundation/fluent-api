import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import postgres from 'postgres';

import {
  assertPgBossDoctorHealthy,
  formatPgBossCliFailure,
  fromPostgresSql,
  readPgBossSchemaOwnership,
} from '@/lib/pg-boss-lifecycle';
import {
  PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION,
  PG_BOSS_RUNTIME_SCHEMA_VERSION,
} from '@/lib/pg-boss-schema';

const [mode, ...extra] = process.argv.slice(2);
if ((mode && mode !== '--apply') || extra.length) {
  throw new Error('Usage: npm run queue:migrate-schema [-- --apply]');
}

// Use an explicit schema-owner URL. Do not fall back to DATABASE_URL or ambient config.
const connectionString = process.env.WORKER_QUEUE_MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error('WORKER_QUEUE_MIGRATION_DATABASE_URL is required');

const cliPath = resolve('node_modules/pg-boss/dist/cli.js');
const cliEnv = { ...process.env, PGBOSS_DATABASE_URL: connectionString, PGBOSS_SCHEMA: 'pgboss' };
const targetSchemaVersion = PG_BOSS_RUNTIME_SCHEMA_VERSION;
const sourceSchemaVersion = PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION;

function runPgBossCli(action: string, args: string[]): string {
  try {
    return execFileSync(process.execPath, [cliPath, ...args], {
      env: cliEnv,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(formatPgBossCliFailure(action, error));
  }
}

function getSchemaVersion(): number {
  const output = runPgBossCli('pg-boss version', ['version', '--schema', 'pgboss']);
  console.log(output.trim());
  const match = output.match(/Current schema version: (\d+)/);
  if (!match) {
    throw new Error('The pgboss schema is missing or its version could not be determined');
  }
  const version = Number(match[1]);
  if (version !== sourceSchemaVersion && version !== targetSchemaVersion) {
    throw new Error(
      `Refusing unexpected pgboss schema version ${version}; expected ${sourceSchemaVersion} or ${targetSchemaVersion}`
    );
  }
  return version;
}

function verifySchemaWithDoctor(): void {
  const output = runPgBossCli('pg-boss doctor', ['doctor', '--schema', 'pgboss']);
  console.log(output.trim());
  assertPgBossDoctorHealthy(output);
}

async function getSchemaOwnership(url: string) {
  const sql = postgres(url, { max: 1 });
  try {
    return await readPgBossSchemaOwnership(fromPostgresSql(sql));
  } finally {
    await sql.end();
  }
}

try {
  const ownership = await getSchemaOwnership(connectionString);
  if (!ownership) {
    throw new Error(
      'The pgboss schema does not exist. Initialize a new database with npm run db:setup (or db:setup:<env>); this command upgrades installed schema 26 only.'
    );
  }
  console.log(`pgboss schema owner: ${ownership.owner}; connected role: ${ownership.currentRole}`);

  if (mode === '--apply' && ownership.currentRole !== ownership.owner) {
    throw new Error(
      `Refusing schema upgrade as ${ownership.currentRole}: pgboss objects must be created by schema owner ${ownership.owner} so the runtime can maintain them.`
    );
  }

  const currentVersion = getSchemaVersion();
  if (currentVersion === targetSchemaVersion) {
    verifySchemaWithDoctor();
    console.log(
      mode === '--apply'
        ? `Apply: pgboss schema is already at target version ${targetSchemaVersion} with no drift; no changes made.`
        : `Inspect: pgboss schema is at target version ${targetSchemaVersion} with no drift.`
    );
  } else if (mode !== '--apply') {
    console.log(
      `Inspect: SQL plan for migrating pgboss schema ${sourceSchemaVersion} to ${targetSchemaVersion}:`
    );
    console.log(
      runPgBossCli('pg-boss migrate --dry-run', [
        'migrate',
        '--dry-run',
        '--schema',
        'pgboss',
      ]).trim()
    );
    console.log('No changes applied. Re-run with --apply to execute this migration.');
  } else {
    console.log(
      `Applying pg-boss schema migration ${sourceSchemaVersion} → ${targetSchemaVersion}.`
    );
    console.log(runPgBossCli('pg-boss migrate', ['migrate', '--schema', 'pgboss']).trim());
    const migratedVersion = getSchemaVersion();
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
}
