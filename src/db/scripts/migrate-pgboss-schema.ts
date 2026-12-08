import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import postgres from 'postgres';

import { PG_BOSS_RUNTIME_SCHEMA_VERSION } from '@/lib/pg-boss-schema';

const [mode, ...extra] = process.argv.slice(2);
if ((mode && mode !== '--apply') || extra.length) {
  throw new Error('Usage: npm run queue:migrate-schema [-- --apply]');
}

// Use an explicit schema-owner URL. Do not load .env or fall back to DATABASE_URL.
const connectionString = process.env.WORKER_QUEUE_MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error('WORKER_QUEUE_MIGRATION_DATABASE_URL is required');
const migrationUrl = connectionString;

const cliPath = resolve('node_modules/pg-boss/dist/cli.js');
const cliEnv = { ...process.env, PGBOSS_DATABASE_URL: connectionString, PGBOSS_SCHEMA: 'pgboss' };
const targetSchemaVersion = PG_BOSS_RUNTIME_SCHEMA_VERSION;

function runPgBossCli(args: string[]): string {
  return execFileSync(process.execPath, [cliPath, ...args], {
    env: cliEnv,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function getSchemaVersion(): number {
  const output = runPgBossCli(['version', '--schema', 'pgboss']);
  console.log(output.trim());
  const match = output.match(/Current schema version: (\d+)/);
  if (!match) {
    throw new Error('The pgboss schema is missing or its version could not be determined');
  }
  const version = Number(match[1]);
  if (version !== 26 && version !== targetSchemaVersion) {
    throw new Error(`Refusing unexpected pgboss schema version ${version}; expected 26 or 46`);
  }
  return version;
}

async function getSchemaOwnership(): Promise<{ currentRole: string; owner: string } | null> {
  const sql = postgres(migrationUrl, { max: 1 });
  try {
    const [row] = await sql<{ currentRole: string; owner: string }[]>`
      SELECT current_user AS "currentRole", pg_get_userbyid(nspowner) AS owner
      FROM pg_namespace
      WHERE nspname = 'pgboss'
    `;
    return row ?? null;
  } finally {
    await sql.end();
  }
}

try {
  const ownership = await getSchemaOwnership();
  if (!ownership) {
    throw new Error(
      'The pgboss schema does not exist. Initialize a fresh local schema with the dev Compose entrypoint; this command upgrades installed schema 26 only.'
    );
  }
  console.log(`pgboss schema owner: ${ownership.owner}; connected role: ${ownership.currentRole}`);

  const currentVersion = getSchemaVersion();
  if (mode !== '--apply') {
    if (currentVersion === targetSchemaVersion) {
      console.log('Inspect: pgboss schema is already at target version 46.');
    } else {
      console.log('Inspect: SQL plan for migrating pgboss schema 26 to 46:');
      console.log(runPgBossCli(['migrate', '--dry-run', '--schema', 'pgboss']).trim());
      console.log('No changes applied. Re-run with --apply to execute this migration.');
    }
  } else if (currentVersion === targetSchemaVersion) {
    console.log('Apply: pgboss schema is already at target version 46; no changes made.');
  } else {
    if (ownership.currentRole !== ownership.owner) {
      throw new Error(
        `Refusing schema upgrade as ${ownership.currentRole}: pgboss objects must be created by schema owner ${ownership.owner} so the runtime can maintain them.`
      );
    }
    console.log('Applying pg-boss schema migration 26 → 46.');
    console.log(runPgBossCli(['migrate', '--schema', 'pgboss']).trim());
    const migratedVersion = getSchemaVersion();
    if (migratedVersion !== targetSchemaVersion) {
      throw new Error(`Migration ended at schema version ${migratedVersion}, expected 46`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'pg-boss schema migration failed');
  process.exitCode = 1;
}
