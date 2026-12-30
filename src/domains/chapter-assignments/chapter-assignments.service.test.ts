import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/db';
import * as aiSuggestionsService from '@/domains/ai-suggestions/ai-suggestions.service';
import * as projectsService from '@/domains/projects/projects.service';
import { err, ErrorCode, ok } from '@/lib/types';

import type { ChapterAssignmentRecord } from './chapter-assignments.types';

import * as repo from './chapter-assignments.repository';
import {
  claimChapterAssignment,
  submitChapterAssignment,
  toChapterAssignmentResponse,
  updateChapterAssignment,
  updateChapterAssignmentAiStatus,
} from './chapter-assignments.service';
import { CHAPTER_ASSIGNMENT_STATUS } from './chapter-assignments.types';
import * as conflictService from './conflict/chapter-assignments-conflict.service';

const mockTx = {
  _isMockTx: true,
  select: vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        orderBy: vi.fn(() => ({
          then: (resolve: any) =>
            resolve([
              { defaultName: 'not_started', position: 0 },
              { defaultName: 'draft', position: 1 },
              { defaultName: 'peer_check', position: 2 },
              { defaultName: 'community_review', position: 3 },
              { defaultName: 'complete', position: 4 },
            ]),
        })),
        for: vi.fn(() => ({
          then: (resolve: any) => resolve([{ id: 1, projectId: 1 }]),
        })),
        then: (resolve: any) => resolve([{ projectId: 1 }]),
      })),
    })),
  })),
} as any;

vi.mock('@/db', () => ({
  db: {
    transaction: vi.fn(),
  },
}));

vi.mock('./chapter-assignments.repository', () => ({
  findById: vi.fn(),
  findProjectIdByUnitId: vi.fn().mockResolvedValue(1),
  claimIfUnassigned: vi.fn(),
  flagClaimConflict: vi.fn(),
  insertStatusHistory: vi.fn(),
  insertUserAssignmentHistory: vi.fn(),
  findStatusHistoryByAssignmentIds: vi.fn().mockResolvedValue(new Map()),
  update: vi.fn(),
  getContent: vi.fn(),
  insertSnapshot: vi.fn(),
  submitPeerCheckIfEligible: vi.fn(),
}));

vi.mock('./conflict/chapter-assignments-conflict.service', () => ({
  assertNoOpenVerseConflict: vi.fn(),
  clearClaimConflictWhenResolved: vi.fn(),
}));

vi.mock('@/domains/projects/projects.service', () => ({
  touchProjectActivity: vi.fn().mockResolvedValue({ ok: true, data: undefined }),
  recordProjectAssignmentActivity: vi.fn().mockResolvedValue({ ok: true, data: undefined }),
}));

vi.mock('@/domains/ai-suggestions/ai-suggestions.service', () => ({
  handleChapterAssigned: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

/**
 * A stand-in transaction that records whether the work let it commit. Work that fails has to
 * throw out of the callback, which is what makes a real driver roll back.
 */
function trackCommit() {
  const transaction = { committed: false };
  vi.mocked(db.transaction).mockImplementation(async (cb) => {
    const result = await cb(mockTx);
    transaction.committed = true;
    return result;
  });
  return transaction;
}

const baseRecord: ChapterAssignmentRecord = {
  id: 1,
  projectUnitId: 10,
  bibleId: 1,
  bookId: 1,
  chapterNumber: 1,
  assignedUserId: null as number | null,
  peerCheckerId: null,
  status: CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED,
  submittedTime: null,
  isAiEnabled: false,
  hasClaimConflict: false,
  claimConflictUserId: null,
  createdAt: new Date('2024-01-01'),
  updatedAt: new Date('2024-01-01'),
};

describe('claimChapterAssignment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.transaction).mockImplementation(async (cb) => cb(mockTx));
  });

  it('claims an unassigned chapter, records history, and returns draft without conflict', async () => {
    const claimedRecord = {
      ...baseRecord,
      assignedUserId: 5,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: true, record: claimedRecord });

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.assignedUserId).toBe(5);
      expect(result.data.status).toBe(CHAPTER_ASSIGNMENT_STATUS.DRAFT);
      expect(result.data.hasClaimConflict).toBe(false);
    }
    expect(repo.insertStatusHistory).toHaveBeenCalledWith(
      mockTx,
      1,
      CHAPTER_ASSIGNMENT_STATUS.DRAFT
    );
    expect(repo.insertUserAssignmentHistory).toHaveBeenCalledWith(
      mockTx,
      1,
      5,
      'drafter',
      CHAPTER_ASSIGNMENT_STATUS.DRAFT
    );
    expect(repo.flagClaimConflict).not.toHaveBeenCalled();
    expect(aiSuggestionsService.handleChapterAssigned).toHaveBeenCalledWith(10, 1, 1, 1);
    expect(projectsService.recordProjectAssignmentActivity).toHaveBeenCalledWith(10, mockTx);
  });

  it('rolls the claim back and queues no AI when the project activity cannot be recorded', async () => {
    const transaction = trackCommit();
    const claimedRecord = {
      ...baseRecord,
      assignedUserId: 5,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: true, record: claimedRecord });
    vi.mocked(projectsService.recordProjectAssignmentActivity).mockResolvedValueOnce(
      err(ErrorCode.INTERNAL_ERROR)
    );

    const result = await claimChapterAssignment(1, 5);

    expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
    expect(transaction.committed).toBe(false);
    expect(aiSuggestionsService.handleChapterAssigned).not.toHaveBeenCalled();
  });

  it('is idempotent when the same user claims again', async () => {
    const ownedRecord = {
      ...baseRecord,
      assignedUserId: 5,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(ownedRecord);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.assignedUserId).toBe(5);
      expect(result.data.hasClaimConflict).toBe(false);
    }
    expect(repo.insertStatusHistory).not.toHaveBeenCalled();
    expect(repo.insertUserAssignmentHistory).not.toHaveBeenCalled();
    expect(repo.flagClaimConflict).not.toHaveBeenCalled();
    expect(aiSuggestionsService.handleChapterAssigned).not.toHaveBeenCalled();
    expect(projectsService.recordProjectAssignmentActivity).not.toHaveBeenCalled();
  });

  it('flags conflict instead of error when another user already claimed', async () => {
    const winnerRecord = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    const conflictRecord = { ...winnerRecord, hasClaimConflict: true, claimConflictUserId: 5 };

    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(winnerRecord);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(conflictRecord);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.hasClaimConflict).toBe(true);
      expect(result.data.claimConflictUserId).toBe(5);
      expect(result.data.assignedUserId).toBe(7);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledWith(1, 5, mockTx);
    expect(aiSuggestionsService.handleChapterAssigned).not.toHaveBeenCalled();
    expect(projectsService.recordProjectAssignmentActivity).not.toHaveBeenCalled();
  });

  it('persists durable conflict for late reconnect without changing assignee', async () => {
    const staleWinner = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
      updatedAt: new Date(Date.now() - 6 * 60 * 1000),
    };
    const conflictRecord = { ...staleWinner, hasClaimConflict: true, claimConflictUserId: 5 };

    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(staleWinner);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(conflictRecord);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.hasClaimConflict).toBe(true);
      expect(result.data.claimConflictUserId).toBe(5);
      expect(result.data.assignedUserId).toBe(7);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledWith(1, 5, mockTx);
  });

  it('persists durable conflict when PM assigned with peer checker; assignee preserved', async () => {
    const pmAssigned = {
      ...baseRecord,
      assignedUserId: 7,
      peerCheckerId: 88,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    const conflictRecord = { ...pmAssigned, hasClaimConflict: true, claimConflictUserId: 5 };

    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(pmAssigned);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(conflictRecord);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.hasClaimConflict).toBe(true);
      expect(result.data.claimConflictUserId).toBe(5);
      expect(result.data.assignedUserId).toBe(7);
      expect(result.data.peerCheckerId).toBe(88);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledWith(1, 5, mockTx);
    expect(repo.claimIfUnassigned).toHaveBeenCalled();
  });

  it('flags a rival claim on an assigned chapter that is still Not started', async () => {
    const assigned = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED,
    };
    const conflictRecord = { ...assigned, hasClaimConflict: true, claimConflictUserId: 5 };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(assigned);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(conflictRecord);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.hasClaimConflict).toBe(true);
      expect(result.data.claimConflictUserId).toBe(5);
      expect(result.data.assignedUserId).toBe(7);
      expect(result.data.status).toBe(CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledWith(1, 5, mockTx);
  });

  it('answers 200 with the current stage and owner, without a conflict, once the chapter left Draft (S6)', async () => {
    const reviewed = {
      ...baseRecord,
      assignedUserId: 7,
      peerCheckerId: 88,
      status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(reviewed);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe(CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK);
      expect(result.data.assignedUserId).toBe(7);
      expect(result.data.hasClaimConflict).toBe(false);
    }
    expect(repo.flagClaimConflict).not.toHaveBeenCalled();
    expect(repo.insertStatusHistory).not.toHaveBeenCalled();
  });

  it('answers 200 without a conflict when the chapter leaves Draft during the claim (S6)', async () => {
    const draft = { ...baseRecord, assignedUserId: 7, status: CHAPTER_ASSIGNMENT_STATUS.DRAFT };
    const advanced = { ...draft, status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValueOnce(draft).mockResolvedValueOnce(advanced);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(null);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe(CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK);
      expect(result.data.hasClaimConflict).toBe(false);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledTimes(1);
  });

  it('returns not found when the assignment does not exist after losing the race', async () => {
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(null);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
    }
  });

  it('does not return conflict-shaped success when flag CAS misses after delete', async () => {
    const stale = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValueOnce(stale).mockResolvedValueOnce(null);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(null);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
    }
  });

  it('treats PM reassignment to the claimant as idempotent when flag CAS misses and status stays DRAFT', async () => {
    const priorRival = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    const nowMineDraft = {
      ...priorRival,
      assignedUserId: 5,
      peerCheckerId: 88,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValueOnce(priorRival).mockResolvedValueOnce(nowMineDraft);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(null);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.assignedUserId).toBe(5);
      expect(result.data.peerCheckerId).toBe(88);
      expect(result.data.status).toBe(CHAPTER_ASSIGNMENT_STATUS.DRAFT);
      expect(result.data.hasClaimConflict).toBe(false);
    }
  });

  it('returns 404 when early read shows caller owns non-DRAFT (not same-user idempotent)', async () => {
    const mineAdvanced = {
      ...baseRecord,
      assignedUserId: 5,
      peerCheckerId: 88,
      status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValue(mineAdvanced);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
    }
    expect(repo.flagClaimConflict).not.toHaveBeenCalled();
  });

  it('retries flagClaimConflict after a CAS miss when a rival assignee is still visible', async () => {
    const priorRival = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    // Still a Draft rival: a PM set the peer checker between the two reads.
    const stillRival = { ...priorRival, peerCheckerId: 88 };
    const conflictRecord = {
      ...stillRival,
      hasClaimConflict: true,
      claimConflictUserId: 5,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValueOnce(priorRival).mockResolvedValueOnce(stillRival);
    vi.mocked(repo.flagClaimConflict)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(conflictRecord);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.hasClaimConflict).toBe(true);
      expect(result.data.claimConflictUserId).toBe(5);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledTimes(2);
  });

  it('returns 404 when flagClaimConflict still misses after retry', async () => {
    const priorRival = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    const stillRival = { ...priorRival, peerCheckerId: 88 };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValueOnce(priorRival).mockResolvedValueOnce(stillRival);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(null);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledTimes(2);
  });

  it('returns 404 when CAS miss reveals PM assigned caller and advanced past DRAFT', async () => {
    const priorRival = {
      ...baseRecord,
      assignedUserId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };
    const mineAdvanced = {
      ...priorRival,
      assignedUserId: 5,
      peerCheckerId: 88,
      status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK,
    };
    vi.mocked(repo.claimIfUnassigned).mockResolvedValue({ claimed: false, record: null });
    vi.mocked(repo.findById).mockResolvedValueOnce(priorRival).mockResolvedValueOnce(mineAdvanced);
    vi.mocked(repo.flagClaimConflict).mockResolvedValue(null);

    const result = await claimChapterAssignment(1, 5);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
    }
  });

  it('handles two overlapping claim transactions with one winner and one conflict', async () => {
    let row: ChapterAssignmentRecord = { ...baseRecord };

    vi.mocked(repo.claimIfUnassigned).mockImplementation(async (_id, userId) => {
      await new Promise((resolve) => setImmediate(resolve));
      if (row.assignedUserId === null && row.status === CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED) {
        row = {
          ...row,
          assignedUserId: userId,
          status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
        };
        return { claimed: true, record: row };
      }
      return { claimed: false, record: null };
    });

    vi.mocked(repo.findById).mockImplementation(async () => ({ ...row }));
    vi.mocked(repo.flagClaimConflict).mockImplementation(async (_id, claimConflictUserId) => {
      row = {
        ...row,
        hasClaimConflict: true,
        claimConflictUserId: row.claimConflictUserId ?? claimConflictUserId,
      };
      return row;
    });
    vi.mocked(repo.insertStatusHistory).mockResolvedValue(undefined);
    vi.mocked(repo.insertUserAssignmentHistory).mockResolvedValue(undefined);

    const [resultA, resultB] = await Promise.all([
      claimChapterAssignment(1, 10),
      claimChapterAssignment(1, 20),
    ]);

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);

    const winners = [resultA, resultB].filter((r) => r.ok && r.data.hasClaimConflict !== true);
    const losers = [resultA, resultB].filter((r) => r.ok && r.data.hasClaimConflict === true);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(row.hasClaimConflict).toBe(true);
    expect([10, 20]).toContain(row.assignedUserId);
  });

  it('sequential losing claimants latch first claimConflictUserId; assignee preserved; same-assignee no-op; PM clears', async () => {
    const assigneeId = 7;
    let row: ChapterAssignmentRecord = {
      ...baseRecord,
      assignedUserId: assigneeId,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    };

    // Mirror repository contract: claimIfUnassigned never steals an owner;
    // flagClaimConflict latches the first conflict user (COALESCE).
    vi.mocked(repo.claimIfUnassigned).mockImplementation(async () => ({
      claimed: false,
      record: null,
    }));
    vi.mocked(repo.findById).mockImplementation(async () => ({ ...row }));
    vi.mocked(repo.flagClaimConflict).mockImplementation(async (_id, claimConflictUserId) => {
      row = {
        ...row,
        hasClaimConflict: true,
        claimConflictUserId: row.claimConflictUserId ?? claimConflictUserId,
      };
      return { ...row };
    });
    vi.mocked(repo.update).mockImplementation(async (_id, data) => {
      row = {
        ...row,
        ...data,
        assignedUserId:
          data.assignedUserId !== undefined ? data.assignedUserId : row.assignedUserId,
        hasClaimConflict:
          data.hasClaimConflict !== undefined ? data.hasClaimConflict : row.hasClaimConflict,
        claimConflictUserId:
          data.claimConflictUserId !== undefined
            ? data.claimConflictUserId
            : row.claimConflictUserId,
      } as ChapterAssignmentRecord;
      return { ...row };
    });

    const firstLoser = await claimChapterAssignment(1, 5);
    expect(firstLoser.ok).toBe(true);
    if (firstLoser.ok) {
      expect(firstLoser.data.assignedUserId).toBe(assigneeId);
      expect(firstLoser.data.hasClaimConflict).toBe(true);
      expect(firstLoser.data.claimConflictUserId).toBe(5);
    }
    expect(row.assignedUserId).toBe(assigneeId);
    expect(row.claimConflictUserId).toBe(5);

    const secondLoser = await claimChapterAssignment(1, 11);
    expect(secondLoser.ok).toBe(true);
    if (secondLoser.ok) {
      expect(secondLoser.data.assignedUserId).toBe(assigneeId);
      expect(secondLoser.data.hasClaimConflict).toBe(true);
      expect(secondLoser.data.claimConflictUserId).toBe(5);
    }
    expect(row.assignedUserId).toBe(assigneeId);
    expect(row.claimConflictUserId).toBe(5);
    expect(repo.flagClaimConflict).toHaveBeenNthCalledWith(1, 1, 5, mockTx);
    expect(repo.flagClaimConflict).toHaveBeenNthCalledWith(2, 1, 11, mockTx);

    const assigneeRetry = await claimChapterAssignment(1, assigneeId);
    expect(assigneeRetry.ok).toBe(true);
    if (assigneeRetry.ok) {
      expect(assigneeRetry.data.assignedUserId).toBe(assigneeId);
      expect(assigneeRetry.data.claimConflictUserId).toBe(5);
    }
    expect(repo.flagClaimConflict).toHaveBeenCalledTimes(2);

    const pmResolve = await updateChapterAssignment(1, { assignedUserId: 9 });
    expect(pmResolve.ok).toBe(true);
    expect(repo.update).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        assignedUserId: 9,
        hasClaimConflict: false,
        claimConflictUserId: null,
      }),
      mockTx
    );
    expect(row.hasClaimConflict).toBe(false);
    expect(row.claimConflictUserId).toBeNull();
    expect(row.assignedUserId).toBe(9);
  });
});

describe('updateChapterAssignment conflict resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.transaction).mockImplementation(async (cb) => cb(mockTx));
  });

  it('clears hasClaimConflict when a PM sets assignedUserId', async () => {
    const current = {
      ...baseRecord,
      assignedUserId: 7,
      hasClaimConflict: true,
      claimConflictUserId: 5,
    };
    const updated = {
      ...current,
      assignedUserId: 9,
      hasClaimConflict: false,
      claimConflictUserId: null,
    };

    vi.mocked(repo.findById).mockResolvedValue(current);
    vi.mocked(repo.update).mockResolvedValue(updated);

    const result = await updateChapterAssignment(1, { assignedUserId: 9 });

    expect(result.ok).toBe(true);
    expect(repo.update).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        assignedUserId: 9,
        hasClaimConflict: false,
        claimConflictUserId: null,
      }),
      mockTx
    );
    if (result.ok) {
      expect(result.data.hasClaimConflict).toBe(false);
    }
  });
});

describe('toChapterAssignmentResponse', () => {
  it('includes claim conflict fields and stageEnteredAt in the response payload', () => {
    const response = toChapterAssignmentResponse(
      {
        ...baseRecord,
        hasClaimConflict: true,
        claimConflictUserId: 5,
      },
      '2026-01-02T00:00:00.000Z'
    );
    expect(response.hasClaimConflict).toBe(true);
    expect(response.claimConflictUserId).toBe(5);
    expect(response.stageEnteredAt).toBe('2026-01-02T00:00:00.000Z');
  });
});

describe('submitChapterAssignment open Peer Check', () => {
  const peerCheckRecord: ChapterAssignmentRecord = {
    ...baseRecord,
    assignedUserId: 42,
    peerCheckerId: null,
    status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.transaction).mockImplementation(async (cb) => cb(mockTx));
    vi.mocked(repo.findProjectIdByUnitId).mockResolvedValue(1);
    vi.mocked(repo.getContent).mockResolvedValue({
      ok: true,
      data: { type: 'USJ', version: '0.0.1', content: [] },
    } as any);
    vi.mocked(repo.insertSnapshot).mockResolvedValue(undefined);
    vi.mocked(repo.insertStatusHistory).mockResolvedValue(undefined);
    vi.mocked(repo.insertUserAssignmentHistory).mockResolvedValue(undefined);
    vi.mocked(conflictService.assertNoOpenVerseConflict).mockResolvedValue(ok(undefined));
  });

  it('assigns peerCheckerId to the submitter when Peer Check is open', async () => {
    const submitted = {
      ...peerCheckRecord,
      peerCheckerId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW,
      submittedTime: new Date('2026-01-02'),
    };
    vi.mocked(repo.findById).mockResolvedValue(peerCheckRecord);
    vi.mocked(repo.submitPeerCheckIfEligible).mockResolvedValue(submitted);

    const result = await submitChapterAssignment(1, 7);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.peerCheckerId).toBe(7);
      expect(result.data.status).toBe(CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW);
    }
    expect(repo.submitPeerCheckIfEligible).toHaveBeenCalledWith(
      1,
      7,
      'community_review',
      expect.any(Date),
      mockTx
    );
    expect(repo.insertUserAssignmentHistory).toHaveBeenCalledWith(
      mockTx,
      1,
      7,
      'peer_checker',
      CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW
    );
  });

  it('rolls the submission back when the project activity cannot be stamped', async () => {
    const transaction = trackCommit();
    const submitted = {
      ...peerCheckRecord,
      peerCheckerId: 7,
      status: CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW,
      submittedTime: new Date('2026-01-02'),
    };
    vi.mocked(repo.findById).mockResolvedValue(peerCheckRecord);
    vi.mocked(repo.submitPeerCheckIfEligible).mockResolvedValue(submitted);
    vi.mocked(projectsService.touchProjectActivity).mockResolvedValueOnce(
      err(ErrorCode.INTERNAL_ERROR)
    );

    const result = await submitChapterAssignment(1, 7);

    expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
    expect(transaction.committed).toBe(false);
  });

  it('rolls the snapshot back when the chapter is gone by the time it is moved on', async () => {
    const transaction = trackCommit();
    const draft = { ...baseRecord, assignedUserId: 7, status: CHAPTER_ASSIGNMENT_STATUS.DRAFT };
    vi.mocked(repo.findById).mockResolvedValue(draft);
    vi.mocked(repo.update).mockResolvedValue(null);

    const result = await submitChapterAssignment(1, 7);

    expect(result).toEqual(err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND));
    expect(repo.insertSnapshot).toHaveBeenCalledOnce();
    expect(transaction.committed).toBe(false);
  });

  it('keeps an existing peerCheckerId when the assigned checker submits', async () => {
    const assigned = { ...peerCheckRecord, peerCheckerId: 88 };
    const submitted = {
      ...assigned,
      status: CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW,
      submittedTime: new Date('2026-01-02'),
    };
    vi.mocked(repo.findById).mockResolvedValue(assigned);
    vi.mocked(repo.submitPeerCheckIfEligible).mockResolvedValue(submitted);

    const result = await submitChapterAssignment(1, 88);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.peerCheckerId).toBe(88);
    }
    expect(repo.insertUserAssignmentHistory).not.toHaveBeenCalled();
  });

  it('no-ops with the current assignment when a concurrent submit already won', async () => {
    const currentAfterRace = {
      ...peerCheckRecord,
      peerCheckerId: 9,
      status: CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW,
    };
    vi.mocked(repo.findById)
      .mockResolvedValueOnce(peerCheckRecord)
      .mockResolvedValueOnce(peerCheckRecord)
      .mockResolvedValueOnce(currentAfterRace);
    vi.mocked(repo.submitPeerCheckIfEligible).mockResolvedValue(null);

    const result = await submitChapterAssignment(1, 7);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.peerCheckerId).toBe(9);
      expect(result.data.status).toBe(CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW);
    }
    expect(repo.insertSnapshot).not.toHaveBeenCalled();
  });

  it('lets the first concurrent submitter win and the second keep the winner assignment', async () => {
    let row: ChapterAssignmentRecord = { ...peerCheckRecord };

    vi.mocked(repo.findById).mockImplementation(async () => ({ ...row }));
    vi.mocked(repo.submitPeerCheckIfEligible).mockImplementation(async (_id, userId) => {
      await new Promise((resolve) => setImmediate(resolve));
      if (
        row.status === CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK &&
        row.assignedUserId !== userId &&
        (row.peerCheckerId === null || row.peerCheckerId === userId)
      ) {
        row = {
          ...row,
          peerCheckerId: userId,
          status: CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW,
        };
        return row;
      }
      return null;
    });

    const [resultA, resultB] = await Promise.all([
      submitChapterAssignment(1, 7),
      submitChapterAssignment(1, 8),
    ]);

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);
    const peerIds = [resultA, resultB]
      .filter((r) => r.ok)
      .map((r) => (r.ok ? r.data.peerCheckerId : null));
    expect(new Set(peerIds)).toEqual(new Set([row.peerCheckerId]));
    expect([7, 8]).toContain(row.peerCheckerId);
  });
});

describe('submitChapterAssignment conflict lock (#553)', () => {
  const draftRecord: ChapterAssignmentRecord = {
    ...baseRecord,
    assignedUserId: 42,
    status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.transaction).mockImplementation(async (cb) => cb(mockTx));
    vi.mocked(repo.findProjectIdByUnitId).mockResolvedValue(1);
    vi.mocked(conflictService.assertNoOpenVerseConflict).mockResolvedValue(
      err(ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT)
    );
  });

  it.each([
    ['Draft', draftRecord],
    ['Peer Check', { ...draftRecord, status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK }],
  ])(
    'refuses to advance a chapter in %s while a passage is in conflict',
    async (_stage, record) => {
      vi.mocked(repo.findById).mockResolvedValue(record);

      const result = await submitChapterAssignment(1, 42);

      expect(result).toEqual(err(ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT));
      expect(conflictService.assertNoOpenVerseConflict).toHaveBeenCalledWith(1, mockTx);
      expect(repo.insertSnapshot).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
      expect(repo.submitPeerCheckIfEligible).not.toHaveBeenCalled();
    }
  );

  it('answers a chapter already at the last stage with the transition error, not the conflict', async () => {
    vi.mocked(repo.findById).mockResolvedValue({
      ...draftRecord,
      status: CHAPTER_ASSIGNMENT_STATUS.COMPLETE,
    });

    const result = await submitChapterAssignment(1, 42);

    expect(result).toEqual(err(ErrorCode.INVALID_STATUS_TRANSITION));
    expect(conflictService.assertNoOpenVerseConflict).not.toHaveBeenCalled();
  });
});

describe('updateChapterAssignmentAiStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.transaction).mockImplementation(async (cb) => cb(mockTx));
  });

  it('returns CHAPTER_ASSIGNMENT_NOT_FOUND and writes nothing for a missing assignment', async () => {
    vi.mocked(repo.findById).mockResolvedValue(null);

    const result = await updateChapterAssignmentAiStatus(1, true);

    expect(result).toEqual(err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND));
    expect(repo.update).not.toHaveBeenCalled();
    expect(aiSuggestionsService.handleChapterAssigned).not.toHaveBeenCalled();
  });

  it('saves the flag and queues AI suggestions for the chapter when AI is turned on', async () => {
    vi.mocked(repo.findById).mockResolvedValue({
      ...baseRecord,
      projectUnitId: 10,
      bibleId: 2,
      bookId: 40,
      chapterNumber: 3,
    });

    const result = await updateChapterAssignmentAiStatus(1, true);

    expect(result).toEqual(ok(undefined));
    expect(repo.update).toHaveBeenCalledWith(1, { isAiEnabled: true }, mockTx);
    expect(aiSuggestionsService.handleChapterAssigned).toHaveBeenCalledWith(10, 2, 40, 3);
  });

  it('leaves an unchanged flag alone and queues nothing when AI stays off', async () => {
    vi.mocked(repo.findById).mockResolvedValue({ ...baseRecord, isAiEnabled: false });

    const result = await updateChapterAssignmentAiStatus(1, false);

    expect(result).toEqual(ok(undefined));
    expect(repo.update).not.toHaveBeenCalled();
    expect(aiSuggestionsService.handleChapterAssigned).not.toHaveBeenCalled();
  });
});
