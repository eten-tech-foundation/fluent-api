import { getConstructionPlans } from 'pg-boss';
import postgres from 'postgres';

import { PG_BOSS_RUNTIME_SCHEMA_VERSION } from '@/lib/pg-boss-schema';

if (process.env.NODE_ENV !== 'development' || process.env.LOCAL_QUEUE_SCHEMA_INIT !== '1') {
  throw new Error(
    'Local pg-boss initialization requires NODE_ENV=development and LOCAL_QUEUE_SCHEMA_INIT=1'
  );
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required for local pg-boss initialization');

const sql = postgres(connectionString, { max: 1 });

try {
  const [schema] = await sql`
    SELECT nspname
    FROM pg_namespace
    WHERE nspname = 'pgboss'
  `;
  if (!schema) throw new Error('Expected pgboss schema from bootstrap; refusing to create it here');

  const [existing] = await sql`
    SELECT version::int AS version
    FROM pgboss.version
  `.catch((error: { code?: string }) => {
    if (error.code === '42P01') return [];
    throw error;
  });

  if (existing) {
    if (existing.version === PG_BOSS_RUNTIME_SCHEMA_VERSION) {
      console.log(`Local pg-boss schema is already at version ${PG_BOSS_RUNTIME_SCHEMA_VERSION}.`);
    } else {
      console.log(
        `Local pg-boss schema is at version ${existing.version}; leaving it unchanged. ` +
          'Use queue:migrate-schema explicitly to upgrade schema 26.'
      );
    }
  } else {
    const [objects] = await sql`
      SELECT (
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'pgboss') +
        (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
         WHERE n.nspname = 'pgboss' AND t.typtype IN ('e', 'd')) +
        (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'pgboss')
      )::int AS count
    `;
    if (objects.count > 0) {
      throw new Error(
        'The pgboss schema contains partial pg-boss objects but no version row; refusing to overwrite it'
      );
    }

    await sql.unsafe(getConstructionPlans('pgboss', { createSchema: false }));
    const [created] = await sql`SELECT version::int AS version FROM pgboss.version`;
    if (created?.version !== PG_BOSS_RUNTIME_SCHEMA_VERSION) {
      throw new Error(
        `Local pg-boss initialization ended at schema ${created?.version ?? 'unknown'}, expected ${PG_BOSS_RUNTIME_SCHEMA_VERSION}`
      );
    }
    console.log(`Initialized local pg-boss schema at version ${created.version}.`);
  }
} finally {
  await sql.end();
}
