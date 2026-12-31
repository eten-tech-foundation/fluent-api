/**
 * Issues an API key for an integration client (ProgressBible, Rev79, …).
 *
 *   npm run db:create-integration-key -- --client <slug> [--name <name>] [--scopes a,b]
 *     [--external-org-ids progressbible|none] [--orgs 1,2] [--external-org-id <orgId>=<id>]...
 *
 * Creates the client if it doesn't exist. --name and --scopes, when given, replace an
 * existing client's name and scopes; when omitted they are left as they are. --orgs grants
 * the client read access to those organizations. --external-org-id records the client's
 * own ID for one of those orgs and may be repeated. --external-org-ids progressbible says the
 * client's external org IDs are ProgressBible organization IDs: from then on each one is
 * checked against the synced ProgressBible list (unknown IDs are refused; IDs ProgressBible
 * has dropped are accepted with a warning). "none" clears it; omitted leaves it as it is.
 * The key is printed once and cannot be shown again: only its SHA-256 hash is stored.
 */
import { parseArgs } from 'node:util';

import type { OrgGrantInput } from '@/domains/integration-clients/integration-clients.types';

import { provisionIntegrationKey } from '@/domains/integration-clients/integration-clients.service';
import {
  EXTERNAL_ORG_ID_SOURCES,
  externalOrgIdSourceSchema,
  INTEGRATION_SCOPES,
  integrationScopeSchema,
} from '@/domains/integration-clients/integration-clients.types';

const USAGE = `Usage: npm run db:create-integration-key -- --client <slug> [--name <name>] [--scopes a,b] [--external-org-ids progressbible|none] [--orgs 1,2] [--external-org-id <orgId>=<id>]...
Example: npm run db:create-integration-key -- --client progressbible --name ProgressBible --scopes completions:read --external-org-ids progressbible --orgs 3 --external-org-id 3=1234
Valid scopes: ${Object.values(INTEGRATION_SCOPES).join(', ')}
Valid --external-org-ids: ${Object.values(EXTERNAL_ORG_ID_SOURCES).join(', ')}, none`;

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(1);
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOrgGrants(orgsArg: string | undefined, externalArgs: string[]): OrgGrantInput[] {
  const orgIds = splitList(orgsArg).map((raw) => {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) fail(`Invalid org ID: ${raw}`);
    return id;
  });

  const externalIds = new Map<number, string>();
  for (const pair of externalArgs) {
    const separator = pair.indexOf('=');
    const orgId = Number(pair.slice(0, separator));
    const externalId = pair.slice(separator + 1).trim();
    if (separator < 1 || !Number.isInteger(orgId) || !externalId) {
      fail(`Invalid --external-org-id "${pair}"; expected <orgId>=<id>`);
    }
    if (!orgIds.includes(orgId)) fail(`--external-org-id ${orgId} is not in --orgs`);
    externalIds.set(orgId, externalId);
  }

  return orgIds.map((orgId) => ({ orgId, externalOrgId: externalIds.get(orgId) ?? null }));
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        client: { type: 'string' },
        name: { type: 'string' },
        scopes: { type: 'string' },
        'external-org-ids': { type: 'string' },
        orgs: { type: 'string' },
        'external-org-id': { type: 'string', multiple: true },
      },
      strict: true,
    }));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (!values.client) fail('--client is required');

  const scopes =
    values.scopes === undefined
      ? undefined
      : splitList(values.scopes).map((scope) => {
          const parsed = integrationScopeSchema.safeParse(scope);
          if (!parsed.success) fail(`Unknown scope: ${scope}`);
          return parsed.data;
        });

  const sourceArg = values['external-org-ids'];
  let externalOrgIdSource;
  if (sourceArg === 'none') {
    externalOrgIdSource = null;
  } else if (sourceArg !== undefined) {
    const parsed = externalOrgIdSourceSchema.safeParse(sourceArg);
    if (!parsed.success) fail(`Unknown --external-org-ids: ${sourceArg}`);
    externalOrgIdSource = parsed.data;
  }

  const orgGrants = parseOrgGrants(values.orgs, values['external-org-id'] ?? []);

  const result = await provisionIntegrationKey({
    slug: values.client,
    name: values.name,
    scopes,
    externalOrgIdSource,
    orgGrants,
  });

  if (!result.ok) {
    console.error(
      `Failed to issue integration key: ${result.error.code} (${result.error.message})`
    );
    process.exit(1);
  }

  const issued = result.data;
  console.log(`Client:      ${issued.slug} (id ${issued.clientId})`);
  console.log(`Scopes:      ${issued.scopes.join(', ') || '(none)'}`);
  console.log(`Ext org IDs: ${issued.externalOrgIdSource ?? 'any (not checked)'}`);
  console.log(`Orgs added:  ${issued.grantedOrgIds.join(', ') || '(none)'}`);
  for (const warning of issued.warnings) console.warn(`WARNING: ${warning}`);
  console.log(`Key prefix:  ${issued.keyPrefix} (use this to revoke the key)`);
  console.log('');
  console.log(`API key:     ${issued.rawKey}`);
  console.log('');
  console.log('WARNING: Copy this key now. It is not stored and cannot be shown again.');
  process.exit(0);
}

main().catch((error) => {
  console.error('Failed to issue integration key:', error);
  process.exit(1);
});
