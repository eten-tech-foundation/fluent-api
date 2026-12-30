import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import { getGrantsByUserId } from '@/domains/user-roles/user-roles.service';
import { logger } from '@/lib/logger';
import { PERMISSIONS } from '@/lib/permissions';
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

vi.mock('@/domains/chapter-assignments/chapter-assignments.service', () => ({
  getAssignmentForVerse: vi.fn(),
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

// Every user here is a Project Translator, so the turn comes from the chapter's stage and owner.
const translatorGrants = [
  { orgId: 1, projectId: 1, permissions: new Set([PERMISSIONS.CONTENT_UPDATE]) },
];

const peerCheckAssignment = {
  organizationId: 1,
  projectId: 1,
  assignedUserId: OWNER,
  peerCheckerId: null,
  status: 'peer_check',
};

// The drafter (OWNER) holds the chapter in Draft: REVIEWER has no turn.
const draftAssignment = { ...peerCheckAssignment, status: 'draft' };

// Open Peer Check: the drafter (OWNER) recorded the primary; REVIEWER has the turn. This is
// the gate's snapshot; every attempt reads the chapter again.
const peerCheckTurn: UploadTurnContext = {
  assignment: peerCheckAssignment,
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
    vi.mocked(getGrantsByUserId).mockResolvedValue(ok(translatorGrants));
    vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
      ok(peerCheckAssignment)
    );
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
    const noTurn = { ...peerCheckTurn, assignment: draftAssignment, uploaderHasTurn: false };
    vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
      ok(draftAssignment)
    );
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
    // The uploader's grants load; the primary recorder's do not.
    vi.mocked(getGrantsByUserId)
      .mockResolvedValueOnce(ok(translatorGrants))
      .mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));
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

  describe('the turn is read again', () => {
    it('reads the chapter on every attempt and decides with the latest one', async () => {
      // The gate saw the chapter in Peer Check, with the turn. After the first attempt loses its
      // CAS the PM sends the chapter back to Draft, and the reviewer no longer has the turn.
      vi.mocked(chapterAssignmentService.getAssignmentForVerse)
        .mockResolvedValueOnce(ok(peerCheckAssignment))
        .mockResolvedValueOnce(ok(draftAssignment));
      vi.mocked(repo.get).mockResolvedValueOnce(unitAt(2)).mockResolvedValueOnce(unitAt(3));
      vi.mocked(repo.findTakeByContentHash)
        .mockResolvedValueOnce(ok(null))
        .mockResolvedValueOnce(ok({ ...take, id: NEW_TAKE_ID, uploadedBy: REVIEWER }));
      vi.mocked(repo.updateRecordingStateIfVersion).mockResolvedValueOnce(
        ok({ applied: false, record: null })
      );
      vi.mocked(repo.flagConflictKeepingActive).mockResolvedValue(ok({ applied: true }));

      const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

      expect(result.ok).toBe(true);
      expect(chapterAssignmentService.getAssignmentForVerse).toHaveBeenCalledTimes(2);
      expect(chapterAssignmentService.getAssignmentForVerse).toHaveBeenCalledWith(
        reviewerUpload.projectUnitId,
        reviewerUpload.bibleTextId
      );
      expect(repo.updateRecordingStateIfVersion).toHaveBeenCalledTimes(1);
      expect(repo.flagConflictKeepingActive).toHaveBeenCalledWith(record.id, {
        expectedVersionToken: 3,
      });
    });

    it('does not trust the gate when the chapter has moved on since', async () => {
      vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
        ok(draftAssignment)
      );
      vi.mocked(repo.get).mockResolvedValue(unitAt(2));
      vi.mocked(repo.flagConflictKeepingActive).mockResolvedValue(ok({ applied: true }));

      const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

      expect(result.ok).toBe(true);
      expect(repo.updateRecordingStateIfVersion).not.toHaveBeenCalled();
      expect(repo.flagConflictKeepingActive).toHaveBeenCalledTimes(1);
    });

    it('ends the upload with the error when the chapter is gone', async () => {
      vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
        err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND)
      );

      const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

      expect(result).toEqual(err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND));
      expect(storeTakeBytes).not.toHaveBeenCalled();
      expect(repo.insertTake).not.toHaveBeenCalled();
    });

    it("ends the upload with the error when the uploader's grants can't be read", async () => {
      vi.mocked(getGrantsByUserId).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

      const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

      expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
      expect(repo.insertTake).not.toHaveBeenCalled();
    });

    it('does not read the chapter for a take that is not selected', async () => {
      vi.mocked(repo.get).mockResolvedValue(unitAt(2));

      await uploadByTurn({ ...reviewerUpload, activate: false }, peerCheckTurn);

      expect(chapterAssignmentService.getAssignmentForVerse).not.toHaveBeenCalled();
    });
  });

  describe('first upload that loses the create race', () => {
    const winnersUnit = () => unitAt(2, { uploadedBy: OWNER });
    const ourTake = { ...take, id: NEW_TAKE_ID, uploadedBy: REVIEWER };

    beforeEach(() => {
      // The first read finds nothing; our create lands in the winner's unit and the next read
      // finds it, with our take stored under the same bytes.
      vi.mocked(repo.get)
        .mockResolvedValueOnce(err(ErrorCode.VERSE_AUDIO_NOT_FOUND))
        .mockResolvedValue(winnersUnit());
      vi.mocked(repo.createFirstRecordingWithTake).mockResolvedValue(
        ok({ outcome: 'concurrent', record: { ...record, activeTakeId: take.id }, take: ourTake })
      );
      vi.mocked(repo.findTakeByContentHash).mockResolvedValue(ok(ourTake));
    });

    it('decides against the winner and promotes the uploader who has the turn', async () => {
      vi.mocked(repo.updateRecordingStateIfVersion).mockResolvedValue(
        ok({ applied: true, record: null })
      );

      const result = await uploadByTurn(reviewerUpload, peerCheckTurn);

      expect(result.ok).toBe(true);
      expect(repo.createFirstRecordingWithTake).toHaveBeenCalledTimes(1);
      expect(repo.get).toHaveBeenCalledTimes(2);
      expect(repo.updateRecordingStateIfVersion).toHaveBeenCalledWith(
        record.id,
        2,
        expect.objectContaining({ activeTakeId: NEW_TAKE_ID, versionToken: 3 })
      );
      expect(repo.flagConflictKeepingActive).not.toHaveBeenCalled();
    });

    it('decides against the winner and keeps the primary, with a conflict, for an uploader without the turn', async () => {
      vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
        ok(draftAssignment)
      );
      vi.mocked(repo.flagConflictKeepingActive).mockResolvedValue(ok({ applied: true }));

      const result = await uploadByTurn(reviewerUpload, {
        ...peerCheckTurn,
        assignment: draftAssignment,
        uploaderHasTurn: false,
      });

      expect(result.ok).toBe(true);
      expect(repo.createFirstRecordingWithTake).toHaveBeenCalledTimes(1);
      expect(repo.updateRecordingStateIfVersion).not.toHaveBeenCalled();
      expect(repo.flagConflictKeepingActive).toHaveBeenCalledWith(record.id, {
        expectedVersionToken: 2,
      });
    });
  });

  it('warns when the same bytes of an alternate arrive with other bounds', async () => {
    vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
      ok(draftAssignment)
    );
    vi.mocked(repo.get).mockResolvedValue(unitAt(2));
    vi.mocked(repo.findTakeByContentHash).mockResolvedValue(
      ok({ ...take, id: NEW_TAKE_ID, uploadedBy: REVIEWER })
    );
    vi.mocked(repo.flagConflictKeepingActive).mockResolvedValue(ok({ applied: true }));

    await uploadByTurn(
      {
        ...reviewerUpload,
        // Same type as the primary, so the take is an alternate, but with bounds it wasn't stored with.
        shape: {
          granularity: 'verse',
          startChapter: 1,
          startVerse: 3,
          endChapter: 1,
          endVerse: 4,
        },
      },
      peerCheckTurn
    );

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Upload of an alternate take with different bounds; the bounds were not changed',
      })
    );
  });
});
