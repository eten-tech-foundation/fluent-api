import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as audioStorage from '@/lib/audio-storage';
import { err, ErrorCode, ok } from '@/lib/types';
import { server } from '@/server/server';

import * as commentsService from './comments.service';
import './comments.route';

const { mockUser, middlewareAllow } = vi.hoisted(() => ({
  mockUser: {
    id: 104,
    email: 'observer@example.com',
    status: 'verified' as const,
    grants: [
      {
        roleId: 3,
        roleName: 'Project Observer',
        orgId: 1,
        projectId: 10,
        permissions: new Set(['project:view', 'content:view']),
      },
    ],
  },
  middlewareAllow: {
    chapter: true,
    thread: true,
    comment: true,
    threadStatus: 403 as 403 | 404 | 409,
  },
}));

vi.mock('@/lib/auth', () => ({
  auth: {
    api: { getSession: vi.fn() },
    handler: vi.fn(),
  },
}));

// Stub global authenticate so route tests stay unit-level without mocking @/db (FA-L7).
vi.mock('@/middlewares/authenticate', async () => {
  const { createMiddleware } = await import('hono/factory');
  return {
    authenticate: createMiddleware(async (c, next) => {
      c.set('user', mockUser);
      await next();
    }),
  };
});

vi.mock('@/lib/audio-storage', () => ({
  isAudioStorageAvailable: vi.fn(() => true),
  audioBucket: vi.fn(() => 'test-bucket'),
  uploadVerseAudio: vi.fn(),
  generateAudioDownloadUrl: vi.fn(),
}));

vi.mock('./comments-auth.middleware', async () => {
  const { createMiddleware } = await import('hono/factory');
  return {
    requireChapterCommentAccess: vi.fn(() =>
      createMiddleware(async (c, next) => {
        if (!middlewareAllow.chapter) {
          return c.json({ message: 'Chapter assignment not found' }, 404);
        }
        c.set('chapterAssignment', {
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
          createdAt: new Date(),
          updatedAt: new Date(),
          projectId: 10,
          organizationId: 1,
          isProjectMember: true,
        });
        return next();
      })
    ),
    requireThreadCommentAccess: vi.fn(() =>
      createMiddleware(async (c, next) => {
        if (!middlewareAllow.thread) {
          return c.json({ message: 'Denied' }, middlewareAllow.threadStatus);
        }
        return next();
      })
    ),
    requireSingleCommentAccess: vi.fn(() =>
      createMiddleware(async (c, next) => {
        if (!middlewareAllow.comment) {
          return c.json({ message: 'Forbidden' }, 403);
        }
        return next();
      })
    ),
  };
});

vi.mock('./comments.service', () => ({
  listChapterComments: vi.fn(),
  getChapterCommentSummary: vi.fn(),
  createCommentThread: vi.fn(),
  uploadAudioComment: vi.fn(),
  replyToThread: vi.fn(),
  resolveThread: vi.fn(),
  reopenThread: vi.fn(),
  deleteThread: vi.fn(),
  deleteComment: vi.fn(),
  getThreadAuthContext: vi.fn(),
  getCommentAuthContext: vi.fn(),
}));

const sampleThread = {
  id: 1,
  projectUnitId: 5,
  chapterAssignmentId: 40,
  workflowStage: 'community_review',
  targetType: 'verse' as const,
  bibleTextId: 900,
  bookId: 42,
  bookName: 'Luke',
  bookCode: 'LUK',
  pericopeNumber: null,
  startChapterNumber: 4,
  startVerseNumber: 3,
  endChapterNumber: 4,
  endVerseNumber: 3,
  status: 'open' as const,
  resolvedAt: null,
  resolvedBy: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isReadOnly: false,
  startedInChapterNumber: null,
  startedInBookName: null,
  canReply: true,
  canResolve: true,
  canReopen: false,
  canDeleteThread: true,
  topLevelComment: {
    id: 10,
    threadId: 1,
    isTopLevel: true,
    author: {
      id: 104,
      displayName: 'Observer One',
      role: 'observer' as const,
      roleLabel: 'Observer',
    },
    mediaType: 'text' as const,
    body: 'Check wording',
    audio: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    canDelete: false,
    deleteDisabledReason: null,
  },
  replies: [],
};

describe('comments routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    middlewareAllow.chapter = true;
    middlewareAllow.thread = true;
    middlewareAllow.comment = true;
    middlewareAllow.threadStatus = 403;
    vi.mocked(audioStorage.isAudioStorageAvailable).mockReturnValue(true);
  });

  it('GET /chapter-assignments/:id/comments returns 200 with stage-scoped threads', async () => {
    vi.mocked(commentsService.listChapterComments).mockResolvedValue(
      ok({
        chapterAssignmentId: 40,
        projectUnitId: 5,
        bookId: 42,
        bookName: 'Luke',
        bookCode: 'LUK',
        chapterNumber: 4,
        currentStage: { id: 'community_review', label: 'Community Check' },
        selectedStage: { id: 'community_review', label: 'Community Check', isCurrent: true },
        canComment: true,
        openThreadCount: 1,
        stages: [],
        threads: [sampleThread],
        adjacentThreads: [],
        chapterStages: { '4': 'community_review' },
        chapterCommentability: { '4': true },
      })
    );

    const res = await server.request('/chapter-assignments/40/comments?stage=community_review');
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.openThreadCount).toBe(1);
    expect(vi.mocked(commentsService.listChapterComments)).toHaveBeenCalledWith(
      expect.objectContaining({ id: 40 }),
      expect.objectContaining({ id: 104 }),
      'community_review'
    );
  });

  it('GET /chapter-assignments/:id/comments/summary returns 404 when access fails', async () => {
    middlewareAllow.chapter = false;
    const res = await server.request('/chapter-assignments/40/comments/summary');
    expect(res.status).toBe(404);
  });

  it('POST /chapter-assignments/:id/comments creates a thread and returns 201', async () => {
    vi.mocked(commentsService.createCommentThread).mockResolvedValue(ok(sampleThread));

    const res = await server.request('/chapter-assignments/40/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'verse', verseNumber: 3, body: 'Check wording' }),
    });
    expect(res.status).toBe(201);
  });

  it('POST /chapter-assignments/:id/comments/audio returns 503 when storage is disabled', async () => {
    vi.mocked(audioStorage.isAudioStorageAvailable).mockReturnValue(false);
    const formData = new FormData();
    formData.append('targetType', 'verse');
    formData.append('verseNumber', '3');
    formData.append('file', new File(['audio'], 'note.webm', { type: 'audio/webm' }));

    const res = await server.request('/chapter-assignments/40/comments/audio', {
      method: 'POST',
      body: formData,
    });
    expect(res.status).toBe(503);
  });

  it('validates multipart metadata and forwards the file and typed fields', async () => {
    vi.mocked(commentsService.uploadAudioComment).mockResolvedValue(ok(sampleThread));
    const data = new FormData();
    data.append('file', new File(['note'], 'note.m4a', { type: 'audio/mp4' }));
    data.append('durationSeconds', '4.5');
    data.append('targetType', 'pericope');
    data.append('pericopeNumber', '4a');
    const send = () =>
      server.request('/chapter-assignments/40/comments/audio', { method: 'POST', body: data });
    expect((await send()).status).toBe(201);
    expect(commentsService.uploadAudioComment).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        targetType: 'pericope',
        pericopeNumber: '4a',
        durationSeconds: 4.5,
        contentType: 'audio/mp4',
      })
    );
    data.append('threadId', '11');
    expect((await send()).status).toBe(400);
    expect(commentsService.uploadAudioComment).toHaveBeenCalledTimes(1);
  });

  it.each([
    { targetType: 'verse', body: 'x' },
    { targetType: 'verse', verseNumber: 1, body: '  ' },
    { targetType: 'pericope', pericopeNumber: '4a', verseNumber: 1, body: 'x' },
  ])('rejects invalid text targets or empty content %j', async (body) => {
    const res = await server.request('/chapter-assignments/40/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
  });

  it('rejects nested reply targets for text and audio', async () => {
    const text = await server.request('/comments/threads/1/replies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Agreed', parentCommentId: 10 }),
    });
    expect(text.status).toBe(400);
    expect(commentsService.replyToThread).not.toHaveBeenCalled();

    const form = new FormData();
    form.append('file', new File(['audio'], 'reply.mp3', { type: 'audio/mpeg' }));
    form.append('threadId', '1');
    form.append('parentCommentId', '10');
    const audio = await server.request('/chapter-assignments/40/comments/audio', {
      method: 'POST',
      body: form,
    });
    expect(audio.status).toBe(400);
    expect(commentsService.uploadAudioComment).not.toHaveBeenCalled();
  });

  it('POST /comments/threads/:id/replies returns 201 on valid reply and 409 on earlier stage', async () => {
    vi.mocked(commentsService.replyToThread).mockResolvedValue(ok(sampleThread.topLevelComment));
    const okRes = await server.request('/comments/threads/1/replies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Agreed' }),
    });
    expect(okRes.status).toBe(201);

    middlewareAllow.thread = false;
    middlewareAllow.threadStatus = 409;
    const conflictRes = await server.request('/comments/threads/1/replies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Late' }),
    });
    expect(conflictRes.status).toBe(409);
  });

  it('POST /comments/threads/:id/resolve and reopen return 200', async () => {
    vi.mocked(commentsService.resolveThread).mockResolvedValue(ok(sampleThread));
    vi.mocked(commentsService.reopenThread).mockResolvedValue(ok(sampleThread));

    const resolveRes = await server.request('/comments/threads/1/resolve', { method: 'POST' });
    const reopenRes = await server.request('/comments/threads/1/reopen', { method: 'POST' });
    expect(resolveRes.status).toBe(200);
    expect(reopenRes.status).toBe(200);
  });

  it('DELETE /comments/threads/:id returns 403 when denied and 200 when allowed', async () => {
    middlewareAllow.thread = false;
    middlewareAllow.threadStatus = 403;
    const denied = await server.request('/comments/threads/1', { method: 'DELETE' });
    expect(denied.status).toBe(403);

    middlewareAllow.thread = true;
    vi.mocked(commentsService.deleteThread).mockResolvedValue(ok({ deleted: true, threadId: 1 }));
    const allowed = await server.request('/comments/threads/1', { method: 'DELETE' });
    expect(allowed.status).toBe(200);
  });

  it('DELETE /comments/:id returns 409 when top-level comment has replies', async () => {
    vi.mocked(commentsService.deleteComment).mockResolvedValue(err(ErrorCode.COMMENT_HAS_REPLIES));
    const res = await server.request('/comments/10', { method: 'DELETE' });
    expect(res.status).toBe(409);
  });
});
