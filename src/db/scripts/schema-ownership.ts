import type postgres from 'postgres';

/** Returns a server-side-quoted identifier (safe against injection). */
export async function ident(sql: postgres.Sql, name: string): Promise<string> {
  const [row] = await sql`SELECT quote_ident(${name}) AS q`;
  return row.q as string;
}

// ALTER SCHEMA changes only the namespace owner. Skip objects already owned by
// the target role so repeated local bootstrap avoids unnecessary DDL locks.
// Tables precede their dependent sequences and views.
export async function reassignSchemaObjects(sql: postgres.Sql, schema: string, newOwner: string) {
  const s = await ident(sql, schema);
  const ownerIdent = await ident(sql, newOwner);

  const tables =
    await sql`SELECT tablename FROM pg_tables WHERE schemaname = ${schema} AND tableowner <> ${newOwner}`;
  for (const { tablename } of tables) {
    const t = await ident(sql, tablename as string);
    await sql.unsafe(`ALTER TABLE ${s}.${t} OWNER TO ${ownerIdent}`);
  }

  const sequences =
    await sql`SELECT sequencename FROM pg_sequences WHERE schemaname = ${schema} AND sequenceowner <> ${newOwner}`;
  for (const { sequencename } of sequences) {
    const seq = await ident(sql, sequencename as string);
    await sql.unsafe(`ALTER SEQUENCE ${s}.${seq} OWNER TO ${ownerIdent}`);
  }

  const views =
    await sql`SELECT viewname FROM pg_views WHERE schemaname = ${schema} AND viewowner <> ${newOwner}`;
  for (const { viewname } of views) {
    const v = await ident(sql, viewname as string);
    await sql.unsafe(`ALTER VIEW ${s}.${v} OWNER TO ${ownerIdent}`);
  }

  // pg_views excludes materialized views — handle them separately.
  const matviews =
    await sql`SELECT matviewname FROM pg_matviews WHERE schemaname = ${schema} AND matviewowner <> ${newOwner}`;
  for (const { matviewname } of matviews) {
    const mv = await ident(sql, matviewname as string);
    await sql.unsafe(`ALTER MATERIALIZED VIEW ${s}.${mv} OWNER TO ${ownerIdent}`);
  }

  const types = await sql`
    SELECT t.typname
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = ${schema} AND t.typtype = 'e' AND t.typowner <> to_regrole(quote_ident(${newOwner}))
  `;
  for (const { typname } of types) {
    const ty = await ident(sql, typname as string);
    await sql.unsafe(`ALTER TYPE ${s}.${ty} OWNER TO ${ownerIdent}`);
  }

  // pg_class/pg_tables/pg_views cover tables/sequences/views/matviews,
  // but functions and procedures live in pg_proc and are missed by all
  // of the above — e.g. pg-boss's own create_queue/delete_queue
  // functions, still owned by the legacy web_user. `oid::regprocedure`
  // renders each routine's fully schema- and argument-qualified
  // signature (from the catalog, not user input), which ALTER
  // FUNCTION/PROCEDURE needs to disambiguate overloads.
  const routines = await sql`
    SELECT p.oid::regprocedure::text AS signature, p.prokind
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ${schema} AND p.proowner <> to_regrole(quote_ident(${newOwner}))
  `;
  for (const { signature, prokind } of routines) {
    const kind = prokind === 'p' ? 'PROCEDURE' : 'FUNCTION';
    await sql.unsafe(`ALTER ${kind} ${signature} OWNER TO ${ownerIdent}`);
  }
}
