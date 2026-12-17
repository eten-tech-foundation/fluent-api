import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.repository';
import type { ChapterAssignmentAction } from '@/domains/chapter-assignments/chapter-assignments.types';
import type { AppEnv } from '@/server/context.types';

import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import { CHAPTER_ASSIGNMENT_ACTIONS } from '@/domains/chapter-assignments/chapter-assignments.types';
import * as workflowStagesService from '@/domains/projects/workflow-stages/workflow-stages.service';
import { PERMISSIONS } from '@/lib/permissions';
import { err, ErrorCode, ErrorMessages, ok } from '@/lib/types';

import { requireChapterAssignmentAccess } from './chapter-assignment-auth.middleware';

vi.mock('@/domains/chapter-assignments/chapter-assignments.service', () => ({
  getChapterAssignmentWithAuthContext: vi.fn(),
}));

vi.mock('@/domains/projects/workflow-stages/workflow-stages.service', () => ({
  getWorkflowStagesByProjectId: vi.fn(),
}));

const ORG_ID = 1;
const PROJECT_ID = 10;
const OTHER_PROJECT_ID = 11;
const CHAPTER_ASSIGNMENT_ID = 42;

function assignGrant(orgId: number | null, projectId: number | null) {
  return { orgId, projectId, permissions: new Set([PERMISSIONS.CONTENT_ASSIGN]) };
}

function viewGrant(orgId: number | null, projectId: number | null) {
  return { orgId, projectId, permissions: new Set([PERMISSIONS.CONTENT_VIEW]) };
}

function updateGrant(orgId: number | null, projectId: number | null) {
  return { orgId, projectId, permissions: new Set([PERMISSIONS.CONTENT_UPDATE]) };
}

const MANAGER = { id: 1, grants: [assignGrant(ORG_ID, PROJECT_ID)] };
const TRANSLATOR = { id: 2, grants: [updateGrant(ORG_ID, PROJECT_ID)] };
const OUTSIDER_TRANSLATOR = { id: 3, grants: [updateGrant(ORG_ID, PROJECT_ID)] };

const defaultStages = [
  { defaultName: 'not_started' },
  { defaultName: 'draft' },
  { defaultName: 'peer_check' },
  { defaultName: 'custom_review_1' },
  { defaultName: 'complete' },
];

function buildAssignment(
  overrides: Partial<ChapterAssignmentWithAuthContext> = {}
): ChapterAssignmentWithAuthContext {
  return {
    id: CHAPTER_ASSIGNMENT_ID,
    projectId: PROJECT_ID,
    organizationId: ORG_ID,
    status: 'custom_review_1',
    assignedUserId: 2,
    peerCheckerId: null,
    isProjectMember: true,
    ...overrides,
  } as unknown as ChapterAssignmentWithAuthContext;
}

function appFor(
  user: object,
  action: (typeof CHAPTER_ASSIGNMENT_ACTIONS)[keyof typeof CHAPTER_ASSIGNMENT_ACTIONS] = CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT,
  paramName?: string
) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('user', user as never);
    return next();
  });

  const path = paramName ? `/assignments/:${paramName}` : '/assignments/:chapterAssignmentId';

  app.post(
    path,
    paramName
      ? requireChapterAssignmentAccess(action, paramName)
      : requireChapterAssignmentAccess(action),
    (c) =>
      c.json({
        reached: true,
        assignmentId: c.get('chapterAssignment')?.id ?? null,
      })
  );

  return app;
}

describe('requireChapterAssignmentAccess middleware with dynamic workflow stages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(workflowStagesService.getWorkflowStagesByProjectId).mockResolvedValue(
      defaultStages as never
    );
  });

  describe('sUBMIT action in custom stage', () => {
    it('allows manager to submit a chapter in a custom workflow stage', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ isProjectMember: true }))
      );

      const app = appFor(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ reached: true, assignmentId: CHAPTER_ASSIGNMENT_ID });
      expect(workflowStagesService.getWorkflowStagesByProjectId).toHaveBeenCalledWith(PROJECT_ID);
    });

    it('allows project member translator to submit a chapter in a custom workflow stage', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ isProjectMember: true }))
      );

      const app = appFor(TRANSLATOR, CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ reached: true, assignmentId: CHAPTER_ASSIGNMENT_ID });
    });

    it('denies outsider translator from submitting a chapter in a custom stage (404)', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ isProjectMember: false }))
      );

      const app = appFor(OUTSIDER_TRANSLATOR, CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toEqual({ message: 'Chapter assignment not found' });
    });

    it('denies submitting when assignment is in an unlisted custom stage (403)', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ status: 'unlisted_stage', isProjectMember: true }))
      );

      const app = appFor(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual({ message: 'Forbidden' });
    });

    it('denies submitting when workflow stages list is empty (403)', async () => {
      vi.mocked(workflowStagesService.getWorkflowStagesByProjectId).mockResolvedValue([]);
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ isProjectMember: true }))
      );

      const app = appFor(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual({ message: 'Forbidden' });
    });
  });

  describe('iS_PARTICIPANT action in custom stage', () => {
    it('allows project member in custom workflow stage', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ isProjectMember: true }))
      );

      const app = appFor(TRANSLATOR, CHAPTER_ASSIGNMENT_ACTIONS.IS_PARTICIPANT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ reached: true, assignmentId: CHAPTER_ASSIGNMENT_ID });
      expect(workflowStagesService.getWorkflowStagesByProjectId).toHaveBeenCalledWith(PROJECT_ID);
    });

    it('denies user when custom stage is not in project workflow (403)', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ status: 'unlisted_stage', isProjectMember: true }))
      );

      const app = appFor(TRANSLATOR, CHAPTER_ASSIGNMENT_ACTIONS.IS_PARTICIPANT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(403);
    });
  });

  describe('parameter validation & error forwarding', () => {
    it('returns 400 when assignment id is invalid', async () => {
      const app = appFor(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT);
      const res = await app.request('/assignments/abc', { method: 'POST' });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toEqual({ message: 'Missing chapter assignment ID' });
    });

    it('returns 404 when chapter assignment is not found in service', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND)
      );

      const app = appFor(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT);
      const res = await app.request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, { method: 'POST' });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toEqual({ message: 'Chapter assignment not found' });
    });
  });

  describe('404 or 403 for a denied action', () => {
    // Project Observer: views the project's content and holds no write permission.
    const OBSERVER = { id: 5, grants: [viewGrant(ORG_ID, PROJECT_ID)] };
    // Views content in another project of the same organization only.
    const OTHER_PROJECT_OBSERVER = { id: 6, grants: [viewGrant(ORG_ID, OTHER_PROJECT_ID)] };

    function send(user: object, action: ChapterAssignmentAction) {
      return appFor(user, action).request(`/assignments/${CHAPTER_ASSIGNMENT_ID}`, {
        method: 'POST',
      });
    }

    describe.each([
      CHAPTER_ASSIGNMENT_ACTIONS.UPDATE,
      CHAPTER_ASSIGNMENT_ACTIONS.DELETE,
      CHAPTER_ASSIGNMENT_ACTIONS.SUBMIT,
      CHAPTER_ASSIGNMENT_ACTIONS.TOGGLE_AI,
      CHAPTER_ASSIGNMENT_ACTIONS.CLAIM,
      CHAPTER_ASSIGNMENT_ACTIONS.IS_PARTICIPANT,
    ])('action: %s', (action) => {
      it('returns 404 for a missing assignment', async () => {
        vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
          err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND)
        );

        const res = await send(OBSERVER, action);

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ message: 'Chapter assignment not found' });
      });

      it('returns the same 404 when the caller cannot view the assignment', async () => {
        vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
          ok(buildAssignment({ isProjectMember: false }))
        );

        const res = await send(OTHER_PROJECT_OBSERVER, action);

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ message: 'Chapter assignment not found' });
      });

      it('returns 403 when the caller can view the assignment but the action is denied', async () => {
        vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
          ok(buildAssignment({ isProjectMember: true }))
        );

        const res = await send(OBSERVER, action);

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: 'Forbidden' });
      });
    });

    it('returns 403 when membership alone lets the caller view the assignment', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ status: 'complete', isProjectMember: true }))
      );

      // The assignee holds content:update without content:view and can't claim past DRAFT.
      const res = await send(TRANSLATOR, CHAPTER_ASSIGNMENT_ACTIONS.CLAIM);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Forbidden' });
    });

    it('returns 403 when a manager (content:assign) tries to claim', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ status: 'not_started', assignedUserId: null, isProjectMember: true }))
      );

      const res = await send(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.CLAIM);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Forbidden' });
    });

    it('keeps the status of an assignment lookup that fails with a database error (500)', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        err(ErrorCode.INTERNAL_ERROR)
      );

      const res = await send(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.UPDATE);

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ message: ErrorMessages[ErrorCode.INTERNAL_ERROR] });
    });

    it('lets a manager update the assignment', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment())
      );

      const res = await send(MANAGER, CHAPTER_ASSIGNMENT_ACTIONS.UPDATE);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true, assignmentId: CHAPTER_ASSIGNMENT_ID });
    });

    it('keeps 404 when viewing the assignment is denied', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ isProjectMember: false }))
      );

      const res = await send(OTHER_PROJECT_OBSERVER, CHAPTER_ASSIGNMENT_ACTIONS.READ);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'Chapter assignment not found' });
    });

    it('lets an observer view the assignment', async () => {
      vi.mocked(chapterAssignmentService.getChapterAssignmentWithAuthContext).mockResolvedValue(
        ok(buildAssignment({ isProjectMember: true }))
      );

      const res = await send(OBSERVER, CHAPTER_ASSIGNMENT_ACTIONS.READ);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true, assignmentId: CHAPTER_ASSIGNMENT_ID });
    });
  });
});
