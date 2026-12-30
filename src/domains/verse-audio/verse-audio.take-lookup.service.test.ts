import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PERMISSIONS } from '@/lib/permissions';
import { err, ErrorCode, ok } from '@/lib/types';

import * as takesRepo from './verse-audio-takes.repository';
import * as repo from './verse-audio.repository';
import { deleteTake, getCurrentVersionToken, resolveConflict } from './verse-audio.service';
import { record, take } from './verse-audio.test-fixtures';

// #554: a take's own type picks the recording when the verse has both a verse and a pericope.
// A database error reading the take must not turn into "no type": the lookup would then fall
// back to the verse recording and answer with the wrong row.
vi.mock('@/db/transaction', () => ({
  runInTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work({}),
}));

vi.mock('./verse-audio.repository', () => ({ get: vi.fn() }));

vi.mock('./verse-audio-takes.repository', () => ({ getTakeById: vi.fn() }));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const verseRecord = { ...record, id: 1, granularity: 'verse' as const, versionToken: 4 };
const pericopeRecord = { ...record, id: 2, granularity: 'pericope' as const, versionToken: 9 };
const pericopeTake = { ...take, id: 20, recordingId: 2, granularity: 'pericope' as const };

const takeReadFailed = err(ErrorCode.INTERNAL_ERROR);
const takeMissing = err(ErrorCode.VERSE_AUDIO_TAKE_NOT_FOUND);

function recordingByType() {
  vi.mocked(repo.get).mockImplementation(async (_unit, _text, granularity) =>
    granularity === 'pericope' ? ok(pericopeRecord) : ok(verseRecord)
  );
}

describe('take lookup of a recording that shares its verse with another type', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recordingByType();
  });

  describe('getCurrentVersionToken', () => {
    it("returns the token of the take's own recording", async () => {
      vi.mocked(takesRepo.getTakeById).mockResolvedValue(ok(pericopeTake));

      const result = await getCurrentVersionToken(12, 3401, undefined, 20);

      expect(result).toEqual(ok(9));
      expect(repo.get).toHaveBeenCalledWith(12, 3401, 'pericope');
    });

    it('returns the error, and no token, when the take cannot be read', async () => {
      vi.mocked(takesRepo.getTakeById).mockResolvedValue(takeReadFailed);

      const result = await getCurrentVersionToken(12, 3401, undefined, 20);

      expect(result).toEqual(takeReadFailed);
      // The verse recording's token (4) must not stand in for the pericope's (9).
      expect(repo.get).not.toHaveBeenCalled();
    });

    it('falls back to the verse when the take does not exist', async () => {
      vi.mocked(takesRepo.getTakeById).mockResolvedValue(takeMissing);

      const result = await getCurrentVersionToken(12, 3401, undefined, 99);

      expect(result).toEqual(ok(4));
      expect(repo.get).toHaveBeenCalledWith(12, 3401, 'verse');
    });
  });

  describe('resolveConflict', () => {
    const input = { projectUnitId: 12, bibleTextId: 3401, takeId: 20 };

    it('returns the take read error, not a not-found', async () => {
      vi.mocked(takesRepo.getTakeById).mockResolvedValue(takeReadFailed);

      const result = await resolveConflict(input);

      expect(result).toEqual(takeReadFailed);
      expect(repo.get).not.toHaveBeenCalled();
    });

    it('still answers take-not-found when the take does not exist but the verse does', async () => {
      vi.mocked(takesRepo.getTakeById).mockResolvedValue(takeMissing);

      const result = await resolveConflict(input);

      expect(result).toEqual(takeMissing);
    });
  });

  describe('deleteTake', () => {
    const input = {
      projectUnitId: 12,
      bibleTextId: 3401,
      takeId: 20,
      actor: {
        id: 8,
        grants: [{ orgId: 1, projectId: 1, permissions: new Set([PERMISSIONS.CONTENT_UPDATE]) }],
      },
      scope: { orgId: 1, projectId: 1 },
    };

    it('returns the take read error, not a not-found', async () => {
      vi.mocked(takesRepo.getTakeById).mockResolvedValue(takeReadFailed);

      const result = await deleteTake(input);

      expect(result).toEqual(takeReadFailed);
      expect(repo.get).not.toHaveBeenCalled();
    });

    it('answers recording-not-found before take-not-found when neither exists', async () => {
      vi.mocked(takesRepo.getTakeById).mockResolvedValue(takeMissing);
      vi.mocked(repo.get).mockResolvedValue(err(ErrorCode.VERSE_AUDIO_NOT_FOUND));

      const result = await deleteTake(input);

      expect(result).toEqual(err(ErrorCode.VERSE_AUDIO_NOT_FOUND));
    });
  });
});
