import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppEnv } from '@/server/context.types';

import { PERMISSIONS } from '@/lib/permissions';
import { err, ErrorCode, ok } from '@/lib/types';

import {
  requireChapterCommentAccess,
  requireSingleCommentAccess,
  requireThreadCommentAccess,
} from './comments-auth.middleware';
import * as commentsService from './comments.service';
import { COMMENT_ACTIONS } from './comments.types';

vi.mock('./comments.service', () => ({
  getThreadAuthContext: vi.fn(),
  getCommentAuthContext: vi.fn(),
}));

vi.mock('@/domains/chapter-assignments/chapter-assignments.service', () => ({
  getChapterAssignmentWithAuthContext: vi.fn(),
}));

const nonMemberUser = {
  id: 199,
  email: 'outsider@example.com',
  status: 'verified' as const,
  grants: [],
};

const observerUser = {
  id: 104,
  email: 'observer@example.com',
  status: 'verified' as const,
  grants: [
    {
      roleId: 3,
      roleName: 'Project Observer',
      orgId: 1,
      projectId: 10,
      permissions: new Set([PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_VIEW]),
    },
  ],
};

const translatorUser = {
  id: 101,
  email: 'translator@example.com',
  status: 'verified' as const,
  grants: [
    {
      roleId: 2,
      roleName: 'Project Translator',
      orgId: 1,
      projectId: 10,
      permissions: new Set([PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]),
    },
  ],
};

const assignment = {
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
};

function makeApp(currentUser: typeof observerUser | typeof translatorUser | typeof nonMemberUser) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('user', currentUser);
    return next();
  });
  app.get('/chapters/:chapterAssignmentId', requireChapterCommentAccess(), (c) =>
    c.json({ ok: true })
  );
  app.post('/threads/:threadId/resolve', requireThreadCommentAccess(COMMENT_ACTIONS.RESOLVE), (c) =>
    c.json({ ok: true })
  );
  app.post('/threads/:threadId/reopen', requireThreadCommentAccess(COMMENT_ACTIONS.REOPEN), (c) =>
    c.json({ ok: true })
  );
  app.delete('/comments/:commentId', requireSingleCommentAccess(), (c) => c.json({ ok: true }));
  return app;
}

describe('comments-auth.middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 404 when caller cannot view thread and 403 before 409 when actor lacks role on earlier stage', async () => {
    vi.mocked(commentsService.getThreadAuthContext).mockResolvedValueOnce(
      ok({
        thread: { id: 1, workflowStage: 'peer_check' },
        owningAssignment: { ...assignment, isProjectMember: false },
        hasCommentedInThread: false,
      })
    );
    const nonMemberRes = await makeApp(nonMemberUser).request('/threads/1/resolve', {
      method: 'POST',
    });
    expect(nonMemberRes.status).toBe(404);

    vi.mocked(commentsService.getThreadAuthContext).mockResolvedValueOnce(
      ok({
        thread: { id: 1, workflowStage: 'peer_check' },
        owningAssignment: assignment,
        hasCommentedInThread: false,
      })
    );
    const forbiddenResolveRes = await makeApp(observerUser).request('/threads/1/resolve', {
      method: 'POST',
    });
    expect(forbiddenResolveRes.status).toBe(403);

    vi.mocked(commentsService.getThreadAuthContext).mockResolvedValueOnce(
      ok({
        thread: { id: 1, workflowStage: 'peer_check' },
        owningAssignment: assignment,
        hasCommentedInThread: false,
      })
    );
    const conflictResolveRes = await makeApp(translatorUser).request('/threads/1/resolve', {
      method: 'POST',
    });
    expect(conflictResolveRes.status).toBe(409);

    vi.mocked(commentsService.getThreadAuthContext).mockResolvedValueOnce(
      ok({
        thread: { id: 1, workflowStage: 'community_review' },
        owningAssignment: assignment,
        hasCommentedInThread: false,
      })
    );
    const nonCommenterReopenRes = await makeApp(observerUser).request('/threads/1/reopen', {
      method: 'POST',
    });
    expect(nonCommenterReopenRes.status).toBe(403);
  });

  it('returns 403 before 409 for single comment deletion by non-author and 409 for author on earlier stage', async () => {
    vi.mocked(commentsService.getCommentAuthContext).mockResolvedValueOnce(
      ok({
        comment: { id: 9, authorId: 101 },
        thread: { id: 1, workflowStage: 'peer_check' },
        owningAssignment: assignment,
      })
    );
    const nonAuthorRes = await makeApp(observerUser).request('/comments/9', { method: 'DELETE' });
    expect(nonAuthorRes.status).toBe(403);

    vi.mocked(commentsService.getCommentAuthContext).mockResolvedValueOnce(
      ok({
        comment: { id: 9, authorId: 101 },
        thread: { id: 1, workflowStage: 'peer_check' },
        owningAssignment: assignment,
      })
    );
    const earlyAuthorRes = await makeApp(translatorUser).request('/comments/9', {
      method: 'DELETE',
    });
    expect(earlyAuthorRes.status).toBe(409);

    vi.mocked(commentsService.getCommentAuthContext).mockResolvedValueOnce(
      err(ErrorCode.COMMENT_NOT_FOUND)
    );
    const missingRes = await makeApp(translatorUser).request('/comments/99', { method: 'DELETE' });
    expect(missingRes.status).toBe(404);
  });
});
