import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as bibleTextsService from '@/domains/bibles/bible-texts/bible-texts.service';
import * as booksService from '@/domains/books/books.service';
import * as chapterAssignmentsService from '@/domains/chapter-assignments/chapter-assignments.service';
import * as pericopesService from '@/domains/pericopes/pericopes.service';
import * as workflowStagesService from '@/domains/projects/workflow-stages/workflow-stages.service';
import * as usersService from '@/domains/users/users.service';
import * as verseAudioService from '@/domains/verse-audio/verse-audio.service';
import * as audioStorage from '@/lib/audio-storage';
import { PERMISSIONS } from '@/lib/permissions';
import { err, ErrorCode } from '@/lib/types';

import * as repo from './comments.repository';
import {
  createCommentThread,
  deleteComment,
  deleteThread,
  listChapterComments,
  reopenThread,
  replyToThread,
  resolveThread,
} from './comments.service';

vi.mock('./comments.repository');
vi.mock('@/domains/pericopes/pericopes.service');
vi.mock('@/domains/chapter-assignments/chapter-assignments.service');
vi.mock('@/domains/bibles/bible-texts/bible-texts.service');
vi.mock('@/domains/books/books.service');
vi.mock('@/domains/projects/workflow-stages/workflow-stages.service');
vi.mock('@/domains/users/users.service');
vi.mock('@/domains/verse-audio/verse-audio.service');
vi.mock('@/lib/audio-storage', () => ({
  isAudioStorageAvailable: vi.fn(() => true),
  generateAudioDownloadUrl: vi.fn(async (key: string) => `https://cdn.example.com/${key}`),
  audioBucket: vi.fn(() => 'test-bucket'),
  uploadVerseAudio: vi.fn(),
}));
vi.mock('@/db/transaction', () => ({
  runInTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ __tx: true })),
}));

const translatorUser = {
  id: 101,
  grants: [
    {
      roleId: 1,
      roleName: 'Project Translator',
      orgId: 1,
      projectId: 10,
      permissions: new Set([PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]),
    },
  ],
};

const observerUser = {
  id: 104,
  grants: [
    {
      roleId: 2,
      roleName: 'Project Observer',
      orgId: 1,
      projectId: 10,
      permissions: new Set([PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_VIEW]),
    },
  ],
};

const chapter4Assignment = {
  id: 40,
  projectUnitId: 5,
  bibleId: 2,
  bookId: 42,
  chapterNumber: 4,
  assignedUserId: 101,
  peerCheckerId: 102,
  status: 'community_review',
  submittedTime: null,
  isAiEnabled: false,
  hasClaimConflict: false,
  claimConflictUserId: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  projectId: 10,
  organizationId: 1,
  isProjectMember: true,
};

describe('comments.service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(workflowStagesService.getWorkflowStagesByProjectId).mockResolvedValue([
      {
        id: 1,
        projectId: 10,
        defaultName: 'draft',
        displayName: 'Drafting',
        position: 1,
        isFixed: true,
        createdAt: null,
        updatedAt: null,
      },
      {
        id: 2,
        projectId: 10,
        defaultName: 'peer_check',
        displayName: 'Peer Check',
        position: 2,
        isFixed: true,
        createdAt: null,
        updatedAt: null,
      },
      {
        id: 3,
        projectId: 10,
        defaultName: 'community_review',
        displayName: 'Community Check',
        position: 3,
        isFixed: false,
        createdAt: null,
        updatedAt: null,
      },
      {
        id: 4,
        projectId: 10,
        defaultName: 'complete',
        displayName: 'Complete',
        position: 4,
        isFixed: true,
        createdAt: null,
        updatedAt: null,
      },
    ]);
    vi.mocked(chapterAssignmentsService.getStageHistoryForAssignment).mockResolvedValue([
      { id: 1, status: 'draft', createdAt: new Date('2026-01-01T00:00:00Z') },
      { id: 2, status: 'peer_check', createdAt: new Date('2026-01-02T00:00:00Z') },
      { id: 3, status: 'community_review', createdAt: new Date('2026-01-03T00:00:00Z') },
    ]);
    vi.mocked(booksService.getBookById).mockResolvedValue({
      ok: true,
      data: { id: 42, code: 'LUK', eng_display_name: 'Luke', updatedAt: null },
    });
    vi.mocked(pericopesService.listChapterPericopeSpans).mockResolvedValue({ ok: true, data: [] });
    vi.mocked(usersService.getUsersByIds).mockResolvedValue({
      ok: true,
      data: [
        {
          id: 101,
          email: 't@example.com',
          username: 't1',
          firstName: 'Translator',
          lastName: 'One',
          createdBy: null,
          status: 'verified',
          createdAt: null,
          updatedAt: null,
        },
        {
          id: 104,
          email: 'o@example.com',
          username: 'o1',
          firstName: 'Observer',
          lastName: 'One',
          createdBy: null,
          status: 'verified',
          createdAt: null,
          updatedAt: null,
        },
      ],
    });
    vi.mocked(usersService.formatUserDisplayName).mockImplementation(
      (u) => [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username
    );
  });

  it('lists stage summaries, audio URLs, and left_open status for earlier stage', async () => {
    vi.mocked(repo.getStageThreadCounts).mockResolvedValue([
      { workflowStage: 'peer_check', commentCount: 3, threadCount: 2, openThreadCount: 1 },
      { workflowStage: 'community_review', commentCount: 1, threadCount: 1, openThreadCount: 1 },
    ]);
    vi.mocked(repo.findChapterThreads).mockResolvedValue([
      {
        id: 7,
        chapterAssignmentId: 40,
        workflowStage: 'peer_check',
        targetType: 'verse',
        bibleTextId: 900,
        pericopeSetId: null,
        pericopeNumber: null,
        startChapterNumber: 4,
        startVerseNumber: 3,
        endChapterNumber: 4,
        endVerseNumber: 3,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: new Date('2026-01-02T10:00:00Z'),
      },
    ]);
    vi.mocked(repo.findCommentsByThreadIds).mockResolvedValue([
      {
        id: 70,
        threadId: 7,
        isTopLevel: true,
        authorId: 104,
        authorRole: 'observer',
        mediaType: 'audio',
        body: null,
        storageObjectId: 55,
        contentType: 'audio/mp4',
        sizeBytes: 2048,
        durationSeconds: 12.5,
        createdAt: new Date('2026-01-02T10:00:00Z'),
      },
    ]);
    vi.mocked(verseAudioService.getStorageObjectsByIds).mockResolvedValue({
      ok: true,
      data: [
        {
          id: 55,
          bucket: 'test-bucket',
          key: 'comments/unit-5/audio.m4a',
          createdAt: new Date(),
          deletedAt: null,
        },
      ],
    });

    const res = await listChapterComments(chapter4Assignment, translatorUser, 'peer_check');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.data.selectedStage).toEqual({
      id: 'peer_check',
      label: 'Peer Check',
      isCurrent: false,
    });
    expect(res.data.openThreadCount).toBe(1);
    expect(res.data.threads[0]?.status).toBe('left_open');
    expect(res.data.threads[0]?.isReadOnly).toBe(true);
    expect(res.data.threads[0]?.canReply).toBe(false);
    expect(res.data.threads[0]?.topLevelComment.audio?.downloadUrl).toBe(
      'https://cdn.example.com/comments/unit-5/audio.m4a'
    );
    expect(vi.mocked(audioStorage.generateAudioDownloadUrl)).toHaveBeenCalledTimes(1);
  });

  it('creates a cross-chapter pericope thread on the start chapter assignment', async () => {
    vi.mocked(pericopesService.getPericopeSpan).mockResolvedValue({
      ok: true,
      data: {
        pericopeSetId: 3,
        pericopeNumber: 'p4_38',
        verses: [
          { chapterNumber: 4, verseNumber: 38 },
          { chapterNumber: 5, verseNumber: 1 },
        ],
        startChapterNumber: 4,
        startVerseNumber: 38,
        endChapterNumber: 5,
        endVerseNumber: 1,
      },
    });
    vi.mocked(chapterAssignmentsService.getAssignmentsWithAuthByUnitBookChapters).mockResolvedValue(
      {
        ok: true,
        data: [chapter4Assignment],
      }
    );
    vi.mocked(repo.createThreadWithTopLevelComment).mockResolvedValue({
      thread: {
        id: 12,
        chapterAssignmentId: 40,
        workflowStage: 'community_review',
        targetType: 'pericope',
        bibleTextId: null,
        pericopeSetId: 3,
        pericopeNumber: 'p4_38',
        startChapterNumber: 4,
        startVerseNumber: 38,
        endChapterNumber: 5,
        endVerseNumber: 1,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: new Date(),
      },
      comment: {
        id: 88,
        threadId: 12,
        isTopLevel: true,
        authorId: 104,
        authorRole: 'observer',
        mediaType: 'text',
        body: 'Pericope audio check',
        storageObjectId: null,
        contentType: null,
        sizeBytes: null,
        durationSeconds: null,
        createdAt: new Date(),
      },
    });

    vi.mocked(chapterAssignmentsService.getChapterAssignmentWithAuthContext).mockResolvedValue({
      ok: true,
      data: chapter4Assignment,
    });
    const chapter5Assignment = { ...chapter4Assignment, id: 41, chapterNumber: 5 };
    const result = await createCommentThread(chapter5Assignment, observerUser, {
      targetType: 'pericope',
      pericopeNumber: 'p4_38',
      body: 'Pericope audio check',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.chapterAssignmentId).toBe(40);
    expect(result.data.startChapterNumber).toBe(4);
    expect(result.data.endChapterNumber).toBe(5);
    expect(result.data.topLevelComment.author.roleLabel).toBe('Observer');
  });

  it('rejects deleting a top-level comment that already has replies', async () => {
    vi.mocked(repo.findCommentById).mockResolvedValue({
      id: 9,
      threadId: 5,
      isTopLevel: true,
      authorId: 104,
      authorRole: 'observer',
      mediaType: 'text',
      body: 'Top',
      storageObjectId: null,
      contentType: null,
      sizeBytes: null,
      durationSeconds: null,
      createdAt: new Date(),
    });
    vi.mocked(repo.lockThreadForUpdate).mockResolvedValue({
      id: 5,
      chapterAssignmentId: 40,
      workflowStage: 'community_review',
      targetType: 'verse',
      bibleTextId: 900,
      pericopeSetId: null,
      pericopeNumber: null,
      startChapterNumber: 4,
      startVerseNumber: 3,
      endChapterNumber: 4,
      endVerseNumber: 3,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: new Date(),
    });
    vi.mocked(chapterAssignmentsService.getChapterAssignmentWithAuthContext).mockResolvedValue({
      ok: true,
      data: chapter4Assignment,
    });
    vi.mocked(repo.countRepliesInThread).mockResolvedValue(1);

    const res = await deleteComment(9, observerUser);
    expect(res).toEqual(err(ErrorCode.COMMENT_HAS_REPLIES));
  });

  it('deletes the whole thread when author deletes a top-level comment with no replies', async () => {
    vi.mocked(repo.findCommentById).mockResolvedValue({
      id: 9,
      threadId: 5,
      isTopLevel: true,
      authorId: 104,
      authorRole: 'observer',
      mediaType: 'text',
      body: 'Top',
      storageObjectId: null,
      contentType: null,
      sizeBytes: null,
      durationSeconds: null,
      createdAt: new Date(),
    });
    vi.mocked(repo.lockThreadForUpdate).mockResolvedValue({
      id: 5,
      chapterAssignmentId: 40,
      workflowStage: 'community_review',
      targetType: 'verse',
      bibleTextId: 900,
      pericopeSetId: null,
      pericopeNumber: null,
      startChapterNumber: 4,
      startVerseNumber: 3,
      endChapterNumber: 4,
      endVerseNumber: 3,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: new Date(),
    });
    vi.mocked(chapterAssignmentsService.getChapterAssignmentWithAuthContext).mockResolvedValue({
      ok: true,
      data: chapter4Assignment,
    });
    vi.mocked(repo.countRepliesInThread).mockResolvedValue(0);
    vi.mocked(repo.deleteThreadById).mockResolvedValue(true);

    const res = await deleteComment(9, observerUser);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toEqual({ deleted: true, commentId: 9, threadId: 5, threadDeleted: true });
  });

  it('rejects reply, resolve, reopen, and deleteThread when thread belongs to an earlier stage', async () => {
    vi.mocked(bibleTextsService.getVerseByReference).mockResolvedValue({
      ok: true,
      data: { id: 900, chapterNumber: 4, verseNumber: 3 },
    });
    vi.mocked(repo.lockThreadForUpdate).mockResolvedValue({
      id: 5,
      chapterAssignmentId: 40,
      workflowStage: 'peer_check',
      targetType: 'verse',
      bibleTextId: 900,
      pericopeSetId: null,
      pericopeNumber: null,
      startChapterNumber: 4,
      startVerseNumber: 3,
      endChapterNumber: 4,
      endVerseNumber: 3,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: new Date(),
    });
    vi.mocked(chapterAssignmentsService.getChapterAssignmentWithAuthContext).mockResolvedValue({
      ok: true,
      data: chapter4Assignment,
    });
    vi.mocked(repo.hasUserCommentedInThread).mockResolvedValue(true);

    expect(await replyToThread(5, observerUser, 'Late reply')).toEqual(
      err(ErrorCode.COMMENT_STAGE_READ_ONLY)
    );
    expect(await resolveThread(5, translatorUser)).toEqual(err(ErrorCode.COMMENT_STAGE_READ_ONLY));
    expect(await resolveThread(5, observerUser)).toEqual(err(ErrorCode.FORBIDDEN));
    expect(await reopenThread(5, observerUser)).toEqual(err(ErrorCode.COMMENT_STAGE_READ_ONLY));
    expect(await deleteThread(5, translatorUser)).toEqual(err(ErrorCode.COMMENT_STAGE_READ_ONLY));
    expect(await deleteThread(5, observerUser)).toEqual(err(ErrorCode.FORBIDDEN));
  });

  it('returns FORBIDDEN before stage read-only checks when caller never commented or is not author', async () => {
    vi.mocked(repo.lockThreadForUpdate).mockResolvedValue({
      id: 5,
      chapterAssignmentId: 40,
      workflowStage: 'peer_check',
      targetType: 'verse',
      bibleTextId: 900,
      pericopeSetId: null,
      pericopeNumber: null,
      startChapterNumber: 4,
      startVerseNumber: 3,
      endChapterNumber: 4,
      endVerseNumber: 3,
      resolvedAt: new Date(),
      resolvedBy: 101,
      createdAt: new Date(),
    });
    vi.mocked(repo.findCommentById).mockResolvedValue({
      id: 9,
      threadId: 5,
      isTopLevel: false,
      authorId: 101,
      authorRole: 'translator',
      mediaType: 'text',
      body: 'Reply',
      storageObjectId: null,
      contentType: null,
      sizeBytes: null,
      durationSeconds: null,
      createdAt: new Date(),
    });
    vi.mocked(chapterAssignmentsService.getChapterAssignmentWithAuthContext).mockResolvedValue({
      ok: true,
      data: chapter4Assignment,
    });
    vi.mocked(repo.hasUserCommentedInThread).mockResolvedValue(false);

    expect(await reopenThread(5, observerUser)).toEqual(err(ErrorCode.FORBIDDEN));
    expect(await deleteComment(9, observerUser)).toEqual(err(ErrorCode.FORBIDDEN));
  });
});
