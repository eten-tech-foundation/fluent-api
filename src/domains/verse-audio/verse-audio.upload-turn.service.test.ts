import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getGrantsByUserId } from '@/domains/user-roles/user-roles.service';
import { err, ErrorCode, ok } from '@/lib/types';

import type { UploadTurnContext, VerseAudioRecord } from './verse-audio.types';

import * as repo from './verse-audio.repository';
import { record, recordWithUrl, take, uploadInput } from './verse-audio.test-fixtures';
import { VERSE_AUDIO_CONFLICT_STATUS } from './verse-audio.types';
import { finishUploadResponse, storeTakeBytes } from './verse-audio.upload-shared';
import { uploadByTurn } from './verse-audio.upload-turn.service';

vi.mock('./verse-audio.repository', () => ({
  createFirstRecordingWithTake: vi.fn(),
  findTakeByContentHash: vi.fn(),
  flagConflictKeepingActive: vi.fn(),
  get: vi.fn(),
  insertTake: vi.fn(),
  updateRecordingStateIfVersion: vi.fn(),
  updateTakeCoverageAndRecordingIfVersion: vi.fn(),
}));

vi.mock('./verse-audio.upload-shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./verse-audio.upload-shared')>()),
  finishUploadResponse: vi.fn(),
  storeInactiveTake: vi.fn(),
  storeTakeBytes: vi.fn(),
}));

vi.mock('@/domains/user-roles/user-roles.service', () => ({ getGrantsByUserId: vi.fn() }));
vi.mock('@/domains/projects/users/project-users.service', () => ({
  resolveIsProjectMember: vi.fn(async () => true),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const OWNER = record.uploadedBy;
const REVIEWER = 8;
const NEW_TAKE_ID = 20;

// Open Peer Check: the drafter (OWNER) recorded the primary; REVIEWER has the turn.
const peerCheckTurn: UploadTurnContext = {
  assignment: {
    organizationId: 1,
    projectId: 1,
    assignedUserId: OWNER,
    peerCheckerId: null,
    status: 'peer_check',
  },
  stages: [{ defaultName: 'draft' }, { defaultName: 'peer_check' }],
  uploaderHasTurn: true,
};

function unitAt(versionToken: number, overrides: Partial<VerseAudioRecord> = {}) {
  return ok({ ...record, activeTakeId: take.id, versionToken, ...overrides });
}

const reviewerUpload = { ...uploadInput, uploadedBy: REVIEWER, data: Buffer.from('review') };

describe('uploadByTurn races', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storeTakeBytes).mockResolvedValue(ok({ storageObjectId: 56, key: 'k' }));
    vi.mocked(repo.findTakeByContentHash).mockResolvedValue(ok(null));
    vi.mocked(repo.insertTake).mockResolvedValue(
      ok({ ...take, id: NEW_TAKE_ID, uploadedBy: REVIEWER })
    );
    vi.mocked(finishUploadResponse).mockResolvedValue(ok(recordWithUrl));
    vi.mocked(getGrantsByUserId).mockResolvedValue(ok([]));
  });

  it('reads again and decides again when the promote CAS loses', async () => {
    vi.mocked(repo.get).mockResolvedValueOnce(unitAt(2)).mockResolvedValueOnce(unitAt(3));
    vi.mocked(repo.findTakeByContentHash)
      .mockResolvedValueOnce(ok(null))
      .mockResolvedValueOnce(ok({ ...take, id: NEW_TAKE_ID, uploadedBy: REVIEWER }));
    vi.mocked(repo.updateRecordingStateIfVersion)
      .mockResolvedValueOnce(ok({ applied: false, record: null }))
      .mockResolvedValueOnce(ok({ applied: true, record: null }));

    const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

    expect(result.ok).toBe(true);
    expect(repo.insertTake).toHaveBeenCalledTimes(1);
    expect(repo.updateRecordingStateIfVersion).toHaveBeenLastCalledWith(
      record.id,
      3,
      expect.objectContaining({ activeTakeId: NEW_TAKE_ID, versionToken: 4 })
    );
    expect(repo.flagConflictKeepingActive).not.toHaveBeenCalled();
  });

  it('keeps the take as an alternate with a conflict after every attempt loses', async () => {
    vi.mocked(repo.get).mockResolvedValue(unitAt(2));
    vi.mocked(repo.findTakeByContentHash)
      .mockResolvedValueOnce(ok(null))
      .mockResolvedValue(ok({ ...take, id: NEW_TAKE_ID, uploadedBy: REVIEWER }));
    vi.mocked(repo.updateRecordingStateIfVersion).mockResolvedValue(
      ok({ applied: false, record: null })
    );
    vi.mocked(repo.flagConflictKeepingActive).mockResolvedValue(ok({ applied: true }));

    const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

    expect(result.ok).toBe(true);
    expect(repo.updateRecordingStateIfVersion).toHaveBeenCalledTimes(3);
    expect(repo.flagConflictKeepingActive).toHaveBeenCalledWith(record.id, {
      expectedVersionToken: 2,
    });
    expect(finishUploadResponse).toHaveBeenCalledWith(
      reviewerUpload.projectUnitId,
      reviewerUpload.bibleTextId,
      expect.anything(),
      { scanCoverageConflicts: true, takeId: NEW_TAKE_ID }
    );
  });

  describe('after every attempt loses', () => {
    beforeEach(() => {
      vi.mocked(repo.updateRecordingStateIfVersion).mockResolvedValue(
        ok({ applied: false, record: null })
      );
      vi.mocked(repo.findTakeByContentHash)
        .mockResolvedValueOnce(ok(null))
        .mockResolvedValue(ok({ ...take, id: NEW_TAKE_ID, uploadedBy: REVIEWER }));
    });

    it('asks the client to send it again when the recording changed after the read', async () => {
      vi.mocked(repo.get).mockResolvedValue(unitAt(2));
      vi.mocked(repo.flagConflictKeepingActive).mockResolvedValue(ok({ applied: false }));

      const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

      expect(result).toEqual(err(ErrorCode.VERSE_AUDIO_VERSION_CONFLICT));
      expect(finishUploadResponse).not.toHaveBeenCalled();
    });

    it('stores the take as an alternate without flagging a passage the PM resolved', async () => {
      vi.mocked(repo.get).mockResolvedValue(
        unitAt(2, { conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.RESOLVED })
      );

      const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

      expect(result.ok).toBe(true);
      expect(repo.flagConflictKeepingActive).not.toHaveBeenCalled();
    });
  });

  it('does not flag a conflict when the PM resolved between the read and the flag', async () => {
    const noTurn = { ...peerCheckTurn, uploaderHasTurn: false };
    vi.mocked(repo.get)
      .mockResolvedValueOnce(unitAt(2))
      .mockResolvedValueOnce(unitAt(3, { conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.RESOLVED }));
    vi.mocked(repo.flagConflictKeepingActive).mockResolvedValueOnce(ok({ applied: false }));

    const result = await uploadByTurn(reviewerUpload, noTurn);

    expect(result.ok).toBe(true);
    expect(repo.flagConflictKeepingActive).toHaveBeenCalledTimes(1);
    expect(repo.flagConflictKeepingActive).toHaveBeenCalledWith(record.id, {
      expectedVersionToken: 2,
    });
  });

  it("flags a conflict instead of replacing the primary when its recorder's grants can't be read", async () => {
    vi.mocked(repo.get).mockResolvedValue(unitAt(2, { uploadedBy: 9 }));
    vi.mocked(getGrantsByUserId).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));
    vi.mocked(repo.flagConflictKeepingActive).mockResolvedValue(ok({ applied: true }));

    const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

    expect(result.ok).toBe(true);
    expect(repo.updateRecordingStateIfVersion).not.toHaveBeenCalled();
    expect(repo.flagConflictKeepingActive).toHaveBeenCalledWith(record.id, {
      expectedVersionToken: 2,
    });
  });

  it('returns a lookup error without storing anything', async () => {
    vi.mocked(repo.get).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

    expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
    expect(storeTakeBytes).not.toHaveBeenCalled();
  });
});
