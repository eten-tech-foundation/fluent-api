import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './integration-clients.repository';
import { authenticateKey, grantOrgs, revokeKey } from './integration-clients.service';
import { buildKeyAuthRecord, buildRawKey } from './integration-clients.test-fixtures';
import { INTEGRATION_SCOPES } from './integration-clients.types';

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

    it('rejects a malformed key without a database lookup', async () => {
      const result = await authenticateKey('not-a-key');

      expect(result).toEqual(err(ErrorCode.UNAUTHORIZED));
      expect(repo.findKeyByHash).not.toHaveBeenCalled();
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
    it('upserts the grants', async () => {
      vi.mocked(repo.upsertOrgGrants).mockResolvedValue(ok(undefined));
      const grants = [{ orgId: 3, externalOrgId: 'PB-1' }];

      const result = await grantOrgs(1, grants);

      expect(result).toEqual(ok(undefined));
      expect(repo.upsertOrgGrants).toHaveBeenCalledWith(1, grants, undefined);
    });

    it('rejects the same org listed twice', async () => {
      const result = await grantOrgs(1, [
        { orgId: 3, externalOrgId: null },
        { orgId: 3, externalOrgId: 'PB-1' },
      ]);

      expect(result).toEqual(err(ErrorCode.VALIDATION_ERROR));
      expect(repo.upsertOrgGrants).not.toHaveBeenCalled();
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
