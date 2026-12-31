/**
 * Runs one ProgressBible organization sync now and prints what changed.
 *
 *   npm run db:sync-progressbible-orgs
 *
 * The API also runs this sync in the background (at startup, then every
 * PROGRESSBIBLE_ORG_SYNC_INTERVAL_MS). Use this script to load the list into a database
 * without starting the API, or to refresh it on demand. Needs PROGRESSBIBLE_API_KEY and
 * DATABASE_URL.
 */
import { syncProgressBibleOrgs } from '@/domains/progressbible-orgs/progressbible-orgs.service';
import { isProgressBibleConfigured } from '@/lib/services/progressbible/progressbible.client';

async function main() {
  if (!isProgressBibleConfigured()) {
    console.error('PROGRESSBIBLE_API_KEY is not set; nothing to sync.');
    process.exit(1);
  }

  const result = await syncProgressBibleOrgs();
  if (!result.ok) {
    console.error(`ProgressBible organization sync failed: ${result.error.message}`);
    console.error('The stored list was not changed.');
    process.exit(1);
  }

  const summary = result.data;
  console.log(`Received:  ${summary.received} organizations`);
  console.log(`Added:     ${summary.added}`);
  console.log(`Renamed:   ${summary.renamed}`);
  console.log(`Restored:  ${summary.restored}`);
  console.log(`Removed:   ${summary.removed} (marked removed, not deleted)`);
  console.log(`Skipped:   ${summary.skipped} invalid or duplicate rows (see warnings above)`);
  process.exit(0);
}

main().catch((error) => {
  console.error('ProgressBible organization sync failed:', error);
  process.exit(1);
});
