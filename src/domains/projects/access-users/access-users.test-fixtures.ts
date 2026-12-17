import type { PGlite } from '@electric-sql/pglite';

/**
 * Runs `work` while the access_links table is renamed away, so every query on it fails
 * as it would if the database broke in the middle of a request. The table comes back
 * afterwards, even when `work` throws.
 */
export async function withoutAccessLinksTable<T>(
  client: PGlite,
  work: () => Promise<T>
): Promise<T> {
  await client.exec('ALTER TABLE access_links RENAME TO access_links_hidden');
  try {
    return await work();
  } finally {
    await client.exec('ALTER TABLE access_links_hidden RENAME TO access_links');
  }
}
