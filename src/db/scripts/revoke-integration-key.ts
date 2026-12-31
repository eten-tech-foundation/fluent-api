/**
 * Revokes one integration API key by its key prefix (the first 12 characters, printed
 * when the key was issued and shown in logs).
 *
 *   npm run db:revoke-integration-key -- --prefix <key_prefix>
 *
 * To rotate a key: issue a new one with db:create-integration-key, switch the client
 * over, then revoke the old one here.
 */
import { parseArgs } from 'node:util';

import { revokeKey } from '@/domains/integration-clients/integration-clients.service';
import { ErrorCode } from '@/lib/types';

const USAGE = 'Usage: npm run db:revoke-integration-key -- --prefix <key_prefix>';

async function main() {
  let prefix: string | undefined;
  try {
    ({
      values: { prefix },
    } = parseArgs({ options: { prefix: { type: 'string' } }, strict: true }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exit(1);
  }

  if (!prefix) {
    console.error('--prefix is required');
    console.error(USAGE);
    process.exit(1);
  }

  const result = await revokeKey(prefix);
  if (!result.ok) {
    const reasons: Partial<Record<ErrorCode, string>> = {
      [ErrorCode.NOT_FOUND]: `No unrevoked key has prefix ${prefix}.`,
      [ErrorCode.CONFLICT]: `More than one unrevoked key has prefix ${prefix}; revoke it in the database by id.`,
      [ErrorCode.VALIDATION_ERROR]: `${prefix} is not a key prefix (expected flk_ followed by 8 characters).`,
    };
    const reason = reasons[result.error.code] ?? `${result.error.code} (${result.error.message})`;
    console.error(`Failed to revoke integration key: ${reason}`);
    process.exit(1);
  }

  console.log(
    `Revoked key ${result.data.keyPrefix} (id ${result.data.keyId}) for client ${result.data.clientSlug}.`
  );
  process.exit(0);
}

main().catch((error) => {
  console.error('Failed to revoke integration key:', error);
  process.exit(1);
});
