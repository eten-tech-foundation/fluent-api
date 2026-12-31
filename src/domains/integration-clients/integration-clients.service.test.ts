import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findProgressBibleOrgs } from '@/domains/progressbible-orgs/progressbible-orgs.service';
import { buildStoredOrg } from '@/domains/progressbible-orgs/progressbible-orgs.test-fixtures';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './integration-clients.repository';
import { authenticateKey, grantOrgs, revokeKey } from './integration-clients.service';
import {
  buildClientRecord,
  buildKeyAuthRecord,
  buildRawKey,
} from './integration-clients.test-fixtures';
import { EXTERNAL_ORG_ID_SOURCES, INTEGRATION_SCOPES } from './integration-clients.types';

vi.mock('@/domains/progressbible-orgs/progressbible-orgs.service', () => ({
  findProgressBibleOrgs: vi.fn(),
}));

vi.mock('./integration-clients.repository', () => ({
  findKeyByHash: vi.fn(),
  touchLastUsed: vi.fn(),
  findClientBySlug: vi.fn(),
  insertClient: vi.fn(),
  updateClient: vi.fn(),
  upsertOrgGrants: vi.fn(),
  insertKey: vi.fn(),
  findUnrevokedKeysByPrefix: vi.fn(),
  revokeKey: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const NOW = new Date('2026-12-04T12:00:00.000Z');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('integration-clients service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.mocked(repo.touchLastUsed).mockResolvedValue(ok(undefined));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('authenticateKey', () => {
    it('returns the client, its scopes and allowed orgs for a valid key, looked up by SHA-256 hash', async () => {
      const rawKey = buildRawKey();
      vi.mocked(repo.findKeyByHash).mockResolvedValue(ok(buildKeyAuthRecord()));

      const result = await authenticateKey(rawKey);

      expect(result).toEqual(
        ok({
          clientId: 1,
          slug: 'progressbible',
          keyPrefix: rawKey.slice(0, 12),
          scopes: [INTEGRATION_SCOPES.COMPLETIONS_READ],
          allowedOrgIds: [3, 7],
        })
      );
      expect(repo.findKeyByHash).toHaveBeenCalledWith(sha256(rawKey));
    });

    it('rejects a malformed key without a database lookup, logging the reason but none of the key', async () => {
      const malformed = 'flk_wrongwrongwrong';

      const result = await authenticateKey(malformed);

      expect(result).toEqual(err(ErrorCode.UNAUTHORIZED));
      expect(repo.findKeyByHash).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith({ reason: 'malformed' }, 'Integration key rejected');
      const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
      expect(logged).not.toContain('wrongwrong');
    });

    it('rejects an unknown key', async () => {
      vi.mocked(repo.findKeyByHash).mockResolvedValue(ok(null));

      const result = await authenticateKey(buildRawKey());

      expect(result).toEqual(err(ErrorCode.UNAUTHORIZED));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'unknown' }),
        'Integration key rejected'
      );
    });

    it('rejects a revoked key and does not record its use', async () => {
      vi.mocked(repo.findKeyByHash).mockResolvedValue(
        ok(buildKeyAuthRecord({ revokedAt: new Date('2026-12-01T00:00:00.000Z') }))
      );

      const result = await authenticateKey(buildRawKey());

      expect(result).toEqual(err(ErrorCode.UNAUTHORIZED));
      expect(repo.touchLastUsed).not.toHaveBeenCalled();
    });

    it('rejects an expired key', async () => {
      vi.mocked(repo.findKeyByHash).mockResolvedValue(
        ok(buildKeyAuthRecord({ expiresAt: new Date(NOW.getTime() - 1) }))
      );

      const result = await authenticateKey(buildRawKey());

      expect(result).toEqual(err(ErrorCode.UNAUTHORIZED));
    });

    it('accepts a key whose expiry is still in the future', async () => {
      vi.mocked(repo.findKeyByHash).mockResolvedValue(
        ok(buildKeyAuthRecord({ expiresAt: new Date(NOW.getTime() + 60_000) }))
      );

      const result = await authenticateKey(buildRawKey());

      expect(result.ok).toBe(true);
    });

    it('rejects a key whose client is disabled', async () => {
      vi.mocked(repo.findKeyByHash).mockResolvedValue(
        ok(buildKeyAuthRecord({ client: { disabledAt: new Date('2026-11-01T00:00:00.000Z') } }))
      );

      const result = await authenticateKey(buildRawKey());

      expect(result).toEqual(err(ErrorCode.UNAUTHORIZED));
    });

    it('returns the lookup error when the database fails', async () => {
      vi.mocked(repo.findKeyByHash).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

      const result = await authenticateKey(buildRawKey());

      expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
    });

    it('never logs the raw key', async () => {
      const rawKey = buildRawKey();
      vi.mocked(repo.findKeyByHash).mockResolvedValue(ok(null));

      await authenticateKey(rawKey);

      const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
      expect(logged).not.toContain(rawKey);
      expect(logged).toContain(rawKey.slice(0, 12));
    });

    it('drops stored scopes this build does not know, with a warning', async () => {
      vi.mocked(repo.findKeyByHash).mockResolvedValue(
        ok(
          buildKeyAuthRecord({
            client: { scopes: [INTEGRATION_SCOPES.COMPLETIONS_READ, 'retired:scope'] },
          })
        )
      );

      const result = await authenticateKey(buildRawKey());

      expect(result.ok && result.data.scopes).toEqual([INTEGRATION_SCOPES.COMPLETIONS_READ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'retired:scope' }),
        'Ignoring unknown integration client scope'
      );
    });

    describe('last_used_at throttle', () => {
      it('records use of a key that has never been used', async () => {
        vi.mocked(repo.findKeyByHash).mockResolvedValue(ok(buildKeyAuthRecord()));

        await authenticateKey(buildRawKey());

        expect(repo.touchLastUsed).toHaveBeenCalledWith(10, NOW, new Date(NOW.getTime() - 60_000));
      });

      it('skips the write when the key was used less than a minute ago', async () => {
        vi.mocked(repo.findKeyByHash).mockResolvedValue(
          ok(buildKeyAuthRecord({ lastUsedAt: new Date(NOW.getTime() - 59_000) }))
        );

        await authenticateKey(buildRawKey());

        expect(repo.touchLastUsed).not.toHaveBeenCalled();
      });

      it('writes again once a minute has passed', async () => {
        vi.mocked(repo.findKeyByHash).mockResolvedValue(
          ok(buildKeyAuthRecord({ lastUsedAt: new Date(NOW.getTime() - 60_000) }))
        );

        await authenticateKey(buildRawKey());

        expect(repo.touchLastUsed).toHaveBeenCalledTimes(1);
      });

      it('still authenticates when the write fails, and logs a warning', async () => {
        vi.mocked(repo.findKeyByHash).mockResolvedValue(ok(buildKeyAuthRecord()));
        vi.mocked(repo.touchLastUsed).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

        const result = await authenticateKey(buildRawKey());

        expect(result.ok).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ keyPrefix: expect.any(String) }),
          'Could not record integration key use; continuing'
        );
      });
    });
  });

  describe('grantOrgs', () => {
    const unchecked = buildClientRecord({ id: 1, externalOrgIdSource: null });
    const pbChecked = buildClientRecord({
      id: 1,
      externalOrgIdSource: EXTERNAL_ORG_ID_SOURCES.PROGRESSBIBLE,
    });

    beforeEach(() => {
      vi.mocked(repo.upsertOrgGrants).mockResolvedValue(ok(undefined));
    });

    it('upserts the grants without checking external IDs for a client with no source', async () => {
      const grants = [{ orgId: 3, externalOrgId: 'PB-1' }];

      const result = await grantOrgs(unchecked, grants);

      expect(result).toEqual(ok({ warnings: [] }));
      expect(repo.upsertOrgGrants).toHaveBeenCalledWith(1, grants, undefined);
      expect(findProgressBibleOrgs).not.toHaveBeenCalled();
    });

    it('rejects the same org listed twice, naming it', async () => {
      const result = await grantOrgs(unchecked, [
        { orgId: 3, externalOrgId: null },
        { orgId: 3, externalOrgId: 'PB-1' },
      ]);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(ErrorCode.VALIDATION_ERROR);
        expect(result.error.message).toContain('org IDs listed more than once: 3');
      }
      expect(repo.upsertOrgGrants).not.toHaveBeenCalled();
    });

    describe('for a client whose external IDs are ProgressBible IDs', () => {
      it("accepts IDs in ProgressBible's list", async () => {
        vi.mocked(findProgressBibleOrgs).mockResolvedValue(ok([buildStoredOrg(1234)]));
        const grants = [
          { orgId: 3, externalOrgId: '1234' },
          { orgId: 4, externalOrgId: null },
        ];

        const result = await grantOrgs(pbChecked, grants);

        expect(result).toEqual(ok({ warnings: [] }));
        expect(findProgressBibleOrgs).toHaveBeenCalledWith([1234], undefined);
        expect(repo.upsertOrgGrants).toHaveBeenCalledWith(1, grants, undefined);
      });

      it('rejects IDs that are not in the list, naming them, and grants nothing', async () => {
        vi.mocked(findProgressBibleOrgs).mockResolvedValue(ok([buildStoredOrg(1234)]));

        const result = await grantOrgs(pbChecked, [
          { orgId: 3, externalOrgId: '1234' },
          { orgId: 4, externalOrgId: '999999' },
        ]);

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(ErrorCode.VALIDATION_ERROR);
          expect(result.error.message).toContain(
            "not in ProgressBible's organization list: 999999"
          );
          expect(result.error.message).toContain('npm run db:sync-progressbible-orgs');
        }
        expect(repo.upsertOrgGrants).not.toHaveBeenCalled();
      });

      it.each(['PB-1', '0123', '-5', '1.5', '99999999999'])(
        'rejects %s as not a ProgressBible ID without a lookup',
        async (externalOrgId) => {
          const result = await grantOrgs(pbChecked, [{ orgId: 3, externalOrgId }]);

          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.message).toContain(`not ProgressBible organization IDs`);
            expect(result.error.message).toContain(externalOrgId);
          }
          expect(findProgressBibleOrgs).not.toHaveBeenCalled();
          expect(repo.upsertOrgGrants).not.toHaveBeenCalled();
        }
      );

      it('grants an org ProgressBible has dropped, with a warning naming it', async () => {
        vi.mocked(findProgressBibleOrgs).mockResolvedValue(
          ok([buildStoredOrg(77, { name: 'Old Mission', removedAt: new Date('2026-11-30') })])
        );

        const result = await grantOrgs(pbChecked, [{ orgId: 3, externalOrgId: '77' }]);

        expect(result).toEqual(
          ok({
            warnings: [
              "ProgressBible organization 77 (Old Mission) is no longer in ProgressBible's list (marked removed 2026-11-30); granted anyway.",
            ],
          })
        );
        expect(repo.upsertOrgGrants).toHaveBeenCalled();
      });

      it('does not look anything up when no grant carries an external ID', async () => {
        const result = await grantOrgs(pbChecked, [{ orgId: 3, externalOrgId: null }]);

        expect(result).toEqual(ok({ warnings: [] }));
        expect(findProgressBibleOrgs).not.toHaveBeenCalled();
      });

      it('returns the lookup error and grants nothing', async () => {
        vi.mocked(findProgressBibleOrgs).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

        const result = await grantOrgs(pbChecked, [{ orgId: 3, externalOrgId: '1234' }]);

        expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
        expect(repo.upsertOrgGrants).not.toHaveBeenCalled();
      });
    });

    it('ignores an unknown stored source, logging it, and checks nothing', async () => {
      const client = buildClientRecord({ externalOrgIdSource: 'someday-source' });

      const result = await grantOrgs(client, [{ orgId: 3, externalOrgId: 'X-1' }]);

      expect(result).toEqual(ok({ warnings: [] }));
      expect(findProgressBibleOrgs).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        { clientSlug: 'progressbible', externalOrgIdSource: 'someday-source' },
        'Ignoring unknown external org ID source; external org IDs are not checked'
      );
    });
  });

  describe('revokeKey', () => {
    const match = { keyId: 10, keyPrefix: 'flk_abcdefgh', clientSlug: 'rev79' };

    it('revokes the single unrevoked key with the prefix', async () => {
      vi.mocked(repo.findUnrevokedKeysByPrefix).mockResolvedValue(ok([match]));
      vi.mocked(repo.revokeKey).mockResolvedValue(ok(undefined));

      const result = await revokeKey('flk_abcdefgh');

      expect(result).toEqual(ok(match));
      expect(repo.revokeKey).toHaveBeenCalledWith(10, NOW);
    });

    it('returns NOT_FOUND when no unrevoked key has the prefix', async () => {
      vi.mocked(repo.findUnrevokedKeysByPrefix).mockResolvedValue(ok([]));

      expect(await revokeKey('flk_abcdefgh')).toEqual(err(ErrorCode.NOT_FOUND));
    });

    it('returns CONFLICT and revokes nothing when the prefix matches several keys', async () => {
      vi.mocked(repo.findUnrevokedKeysByPrefix).mockResolvedValue(
        ok([match, { ...match, keyId: 11 }])
      );

      expect(await revokeKey('flk_abcdefgh')).toEqual(err(ErrorCode.CONFLICT));
      expect(repo.revokeKey).not.toHaveBeenCalled();
    });

    it('rejects a value that is not a key prefix', async () => {
      expect(await revokeKey('abc')).toEqual(err(ErrorCode.VALIDATION_ERROR));
      expect(repo.findUnrevokedKeysByPrefix).not.toHaveBeenCalled();
    });
  });
});
