import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './integration-clients.repository';
import { authenticateKey, provisionIntegrationKey, revokeKey } from './integration-clients.service';
import { buildRawKey } from './integration-clients.test-fixtures';
import { EXTERNAL_ORG_ID_SOURCES, INTEGRATION_SCOPES } from './integration-clients.types';

const databaseState = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({
  get db() {
    return databaseState.db;
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

let client: PGlite;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function insertKeyRow(clientId: number, rawKey: string, extra = '') {
  await client.query(
    `INSERT INTO integration_client_keys (client_id, key_hash, key_prefix${extra ? ', revoked_at' : ''})
     VALUES ($1, $2, $3${extra ? ', now()' : ''})`,
    [clientId, sha256(rawKey), rawKey.slice(0, 12)]
  );
}

beforeAll(async () => {
  client = new PGlite();
  databaseState.db = drizzle(client, { schema });
  await migrate(drizzle(client), {
    migrationsFolder: fileURLToPath(new URL('../../db/migrations', import.meta.url)),
  });
}, 60000);

beforeEach(async () => {
  await client.exec(`
    TRUNCATE integration_clients, integration_client_keys, integration_client_orgs,
      organizations RESTART IDENTITY CASCADE;
    INSERT INTO organizations (id, name) VALUES (1, 'Org One'), (2, 'Org Two'), (3, 'Org Three');
    INSERT INTO integration_clients (id, slug, name, scopes)
      VALUES (1, 'progressbible', 'ProgressBible', '{completions:read}'),
             (2, 'rev79', 'Rev79', '{}');
    INSERT INTO integration_client_orgs (client_id, org_id, external_org_id)
      VALUES (1, 3, 'PB-3'), (1, 1, NULL), (2, 2, NULL);
    SELECT setval('integration_clients_id_seq', 2);
  `);
});

afterAll(async () => client.close());

describe('integration-clients repository (PGlite)', () => {
  describe('findKeyByHash', () => {
    it('returns the key with its client and only that client’s org IDs, in order', async () => {
      const rawKey = buildRawKey();
      await insertKeyRow(1, rawKey);

      const result = await repo.findKeyByHash(sha256(rawKey));

      expect(result).toEqual(
        ok({
          keyId: 1,
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: null,
          client: {
            id: 1,
            slug: 'progressbible',
            name: 'ProgressBible',
            scopes: ['completions:read'],
            externalOrgIdSource: null,
            disabledAt: null,
          },
          allowedOrgIds: [1, 3],
        })
      );
    });

    it('returns an empty org list for a client with no grants', async () => {
      await client.exec(`DELETE FROM integration_client_orgs WHERE client_id = 2`);
      const rawKey = buildRawKey();
      await insertKeyRow(2, rawKey);

      const result = await repo.findKeyByHash(sha256(rawKey));

      expect(result.ok && result.data?.allowedOrgIds).toEqual([]);
    });

    it('returns revoked keys too, so the service can decide', async () => {
      const rawKey = buildRawKey();
      await insertKeyRow(1, rawKey, 'revoked');

      const result = await repo.findKeyByHash(sha256(rawKey));

      expect(result.ok && result.data?.revokedAt).toBeInstanceOf(Date);
    });

    it('returns null for an unknown hash', async () => {
      expect(await repo.findKeyByHash(sha256('flk_unknown'))).toEqual(ok(null));
    });
  });

  describe('touchLastUsed', () => {
    it('writes only when last_used_at is null or older than the cutoff', async () => {
      const rawKey = buildRawKey();
      await insertKeyRow(1, rawKey);
      const first = new Date('2026-12-04T12:00:00.000Z');
      const second = new Date('2026-12-04T12:00:30.000Z');
      const third = new Date('2026-12-04T12:01:10.000Z');

      // Read back through Drizzle: timestamp columns hold UTC, as the app reads them.
      const lastUsedAt = async () => {
        const found = await repo.findKeyByHash(sha256(rawKey));
        return found.ok ? found.data?.lastUsedAt?.getTime() : undefined;
      };

      await repo.touchLastUsed(1, first, new Date(first.getTime() - 60_000));
      await repo.touchLastUsed(1, second, new Date(second.getTime() - 60_000));
      expect(await lastUsedAt()).toBe(first.getTime());

      await repo.touchLastUsed(1, third, new Date(third.getTime() - 60_000));
      expect(await lastUsedAt()).toBe(third.getTime());
    });
  });

  describe('upsertOrgGrants', () => {
    it('adds new grants and keeps an existing external org ID when none is given', async () => {
      const result = await repo.upsertOrgGrants(1, [
        { orgId: 3, externalOrgId: null },
        { orgId: 2, externalOrgId: 'PB-2' },
      ]);

      expect(result).toEqual(ok(undefined));
      const rows = await client.query<{ org_id: number; external_org_id: string | null }>(
        `SELECT org_id, external_org_id FROM integration_client_orgs
         WHERE client_id = 1 ORDER BY org_id`
      );
      expect(rows.rows).toEqual([
        { org_id: 1, external_org_id: null },
        { org_id: 2, external_org_id: 'PB-2' },
        { org_id: 3, external_org_id: 'PB-3' },
      ]);
    });

    it('returns INVALID_REFERENCE for an org that does not exist', async () => {
      const result = await repo.upsertOrgGrants(1, [{ orgId: 999, externalOrgId: null }]);

      expect(result).toEqual(err(ErrorCode.INVALID_REFERENCE));
    });
  });
});

describe('integration key lifecycle through the service (PGlite)', () => {
  it('issues a key that authenticates, then stops authenticating once revoked', async () => {
    const issued = await provisionIntegrationKey({
      slug: 'progressbible',
      orgGrants: [{ orgId: 2, externalOrgId: 'PB-2' }],
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(issued.data.rawKey).toMatch(/^flk_[\w-]{43}$/);
    expect(issued.data.keyPrefix).toBe(issued.data.rawKey.slice(0, 12));

    const stored = await client.query<{ key_hash: string }>(
      `SELECT key_hash FROM integration_client_keys WHERE id = $1`,
      [issued.data.keyId]
    );
    expect(stored.rows[0].key_hash).toBe(sha256(issued.data.rawKey));

    expect(await authenticateKey(issued.data.rawKey)).toEqual(
      ok({
        clientId: 1,
        slug: 'progressbible',
        keyPrefix: issued.data.keyPrefix,
        scopes: [INTEGRATION_SCOPES.COMPLETIONS_READ],
        allowedOrgIds: [1, 2, 3],
      })
    );

    expect((await revokeKey(issued.data.keyPrefix)).ok).toBe(true);
    expect(await authenticateKey(issued.data.rawKey)).toEqual(err(ErrorCode.UNAUTHORIZED));
  });

  it('creates a missing client with the given name and scopes', async () => {
    const issued = await provisionIntegrationKey({
      slug: 'newclient',
      name: 'New Client',
      scopes: [INTEGRATION_SCOPES.COMPLETIONS_READ],
    });

    expect(issued.ok && issued.data.clientId).toBe(3);
    const rows = await client.query(
      `SELECT slug, name, scopes FROM integration_clients WHERE slug = 'newclient'`
    );
    expect(rows.rows).toEqual([
      { slug: 'newclient', name: 'New Client', scopes: ['completions:read'] },
    ]);
  });

  it('rolls everything back when an org grant fails', async () => {
    const result = await provisionIntegrationKey({
      slug: 'ghost',
      orgGrants: [{ orgId: 999, externalOrgId: null }],
    });

    expect(result).toEqual(err(ErrorCode.INVALID_REFERENCE));
    const clients = await client.query(`SELECT 1 FROM integration_clients WHERE slug = 'ghost'`);
    const keys = await client.query(`SELECT 1 FROM integration_client_keys`);
    expect(clients.rows).toHaveLength(0);
    expect(keys.rows).toHaveLength(0);
  });

  it('rejects keys of a disabled client', async () => {
    const issued = await provisionIntegrationKey({ slug: 'rev79' });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    await client.exec(`UPDATE integration_clients SET disabled_at = now() WHERE slug = 'rev79'`);

    expect(await authenticateKey(issued.data.rawKey)).toEqual(err(ErrorCode.UNAUTHORIZED));
  });
});

describe('external org IDs checked against ProgressBible (PGlite)', () => {
  beforeEach(async () => {
    await client.exec(`
      TRUNCATE progressbible_orgs;
      INSERT INTO progressbible_orgs (pb_org_id, name, removed_at)
        VALUES (1234, 'Live Org', NULL), (77, 'Dropped Org', '2026-11-30');
    `);
  });

  async function storedGrant(slug: string, orgId: number) {
    const result = await client.query<{ external_org_id: string | null; source: string | null }>(
      `SELECT o.external_org_id, c.external_org_id_source AS source
         FROM integration_clients c
         LEFT JOIN integration_client_orgs o ON o.client_id = c.id AND o.org_id = $2
        WHERE c.slug = $1`,
      [slug, orgId]
    );
    return result.rows[0];
  }

  it('flags a client as using ProgressBible IDs and grants an ID that is in the list', async () => {
    const issued = await provisionIntegrationKey({
      slug: 'pb-checked',
      externalOrgIdSource: EXTERNAL_ORG_ID_SOURCES.PROGRESSBIBLE,
      orgGrants: [{ orgId: 2, externalOrgId: '1234' }],
    });

    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(issued.data.externalOrgIdSource).toBe('progressbible');
    expect(issued.data.warnings).toEqual([]);
    expect(await storedGrant('pb-checked', 2)).toEqual({
      external_org_id: '1234',
      source: 'progressbible',
    });
  });

  it('rejects an ID not in the list and rolls everything back: no client, grant or key', async () => {
    const result = await provisionIntegrationKey({
      slug: 'pb-checked',
      externalOrgIdSource: EXTERNAL_ORG_ID_SOURCES.PROGRESSBIBLE,
      orgGrants: [{ orgId: 2, externalOrgId: '555' }],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('organization list: 555');
    expect(await storedGrant('pb-checked', 2)).toBeUndefined();
    const keys = await client.query('SELECT 1 FROM integration_client_keys');
    expect(keys.rows).toHaveLength(0);
  });

  it('grants an org ProgressBible has dropped, with a warning', async () => {
    const issued = await provisionIntegrationKey({
      slug: 'pb-checked',
      externalOrgIdSource: EXTERNAL_ORG_ID_SOURCES.PROGRESSBIBLE,
      orgGrants: [{ orgId: 2, externalOrgId: '77' }],
    });

    expect(issued.ok && issued.data.warnings).toEqual([
      "ProgressBible organization 77 (Dropped Org) is no longer in ProgressBible's list (marked removed 2026-11-30); granted anyway.",
    ]);
    expect((await storedGrant('pb-checked', 2))?.external_org_id).toBe('77');
  });

  it('checks an existing client once it is flagged, and leaves the flag when not given', async () => {
    // The seeded 'progressbible' client has no source yet: any ID scheme is accepted.
    expect(
      (
        await provisionIntegrationKey({
          slug: 'progressbible',
          orgGrants: [{ orgId: 2, externalOrgId: 'PB-2' }],
        })
      ).ok
    ).toBe(true);

    const flagged = await provisionIntegrationKey({
      slug: 'progressbible',
      externalOrgIdSource: EXTERNAL_ORG_ID_SOURCES.PROGRESSBIBLE,
      orgGrants: [{ orgId: 2, externalOrgId: 'PB-2' }],
    });
    expect(flagged.ok).toBe(false); // 'PB-2' is not a ProgressBible ID

    await provisionIntegrationKey({
      slug: 'progressbible',
      externalOrgIdSource: EXTERNAL_ORG_ID_SOURCES.PROGRESSBIBLE,
    });
    const later = await provisionIntegrationKey({
      slug: 'progressbible', // no externalOrgIdSource: stays flagged
      orgGrants: [{ orgId: 1, externalOrgId: 'nope' }],
    });
    expect(later.ok).toBe(false);
    expect((await storedGrant('progressbible', 1))?.source).toBe('progressbible');
  });
});
