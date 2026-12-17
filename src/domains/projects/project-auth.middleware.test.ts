import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Permission } from '@/lib/permissions';
import type { AppEnv } from '@/server/context.types';

import { PERMISSIONS } from '@/lib/permissions';
import { err, ErrorCode, ErrorMessages, ok } from '@/lib/types';

import type { ProjectAction, ProjectWithLanguageNames } from './projects.types';

import { requireProjectAccess } from './project-auth.middleware';
import * as projectService from './projects.service';
import { PROJECT_ACTIONS } from './projects.types';
import { resolveIsProjectMember } from './users/project-users.service';

vi.mock('./projects.service', () => ({
  getProjectById: vi.fn(),
}));

vi.mock('./users/project-users.service', () => ({
  resolveIsProjectMember: vi.fn(),
}));

const PROJECT_ID = 7;
const ORG = 1;
const OTHER_ORG = 2;

function grant(orgId: number | null, projectId: number | null, permissions: Permission[]) {
  return { orgId, projectId, permissions: new Set(permissions) };
}

// Project Manager of the project: may read, update and delete it.
const MANAGER = {
  id: 1,
  grants: [
    grant(ORG, PROJECT_ID, [
      PERMISSIONS.PROJECT_VIEW,
      PERMISSIONS.PROJECT_UPDATE,
      PERMISSIONS.PROJECT_DELETE,
    ]),
  ],
};
// Project Translator on the project: reads it, but may not update or delete it.
const TRANSLATOR = {
  id: 2,
  grants: [grant(ORG, PROJECT_ID, [PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_UPDATE])],
};
// A role on the project that carries no project permission, so only membership lets it read.
const MEMBER_WITHOUT_VIEW = { id: 3, grants: [grant(ORG, PROJECT_ID, [])] };
// Org Manager of another organization.
const OTHER_ORG_MANAGER = {
  id: 4,
  grants: [
    grant(OTHER_ORG, null, [
      PERMISSIONS.PROJECT_VIEW,
      PERMISSIONS.PROJECT_UPDATE,
      PERMISSIONS.PROJECT_DELETE,
    ]),
  ],
};

function buildProject(overrides: Partial<ProjectWithLanguageNames> = {}): ProjectWithLanguageNames {
  return {
    id: PROJECT_ID,
    name: 'Test Project',
    organization: ORG,
    sourceLanguageId: 1,
    targetLanguageId: 2,
    sourceLanguageName: 'English',
    targetLanguageName: 'Spanish',
    sourceName: 'Test Bible',
    isActive: true,
    status: 'active',
    createdBy: 1,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    metadata: {},
    sourceBibleId: null,
    pericopeSetId: null,
    lastActivityAt: null,
    lastChapterActivity: null,
    chapterStatusCounts: {},
    milestoneCount: 0,
    workflowConfig: [],
    ...overrides,
  };
}

function request(user: object, action: ProjectAction) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('user', user as never);
    return next();
  });

  app.all('/projects/:id', requireProjectAccess(action), (c) =>
    c.json({ reached: true, projectId: c.get('project')?.id ?? null })
  );

  // Same answer as the server's onError for an exception a middleware doesn't catch.
  app.onError((_error, c) => c.json({ message: 'Internal Server Error' }, 500));

  return app.request(`/projects/${PROJECT_ID}`);
}

describe('requireProjectAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(projectService.getProjectById).mockResolvedValue(ok(buildProject()));
    vi.mocked(resolveIsProjectMember).mockResolvedValue(false);
  });

  describe.each([PROJECT_ACTIONS.UPDATE, PROJECT_ACTIONS.DELETE])('action: %s', (action) => {
    it('lets a caller who holds the permission through without a membership lookup', async () => {
      const res = await request(MANAGER, action);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true, projectId: PROJECT_ID });
      expect(resolveIsProjectMember).not.toHaveBeenCalled();
    });

    it('returns 404 for a missing project', async () => {
      vi.mocked(projectService.getProjectById).mockResolvedValue(err(ErrorCode.PROJECT_NOT_FOUND));

      const res = await request(MANAGER, action);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'Project not found' });
      expect(resolveIsProjectMember).not.toHaveBeenCalled();
    });

    it('returns the same 404 when the caller cannot read the project', async () => {
      const res = await request(OTHER_ORG_MANAGER, action);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'Project not found' });
      expect(resolveIsProjectMember).toHaveBeenCalledWith(PROJECT_ID, OTHER_ORG_MANAGER.id);
    });

    it('returns 403 when the caller can read the project but the action is denied', async () => {
      const res = await request(TRANSLATOR, action);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Forbidden' });
    });

    it('skips the membership lookup when project:view already lets the caller read', async () => {
      await request(TRANSLATOR, action);

      expect(resolveIsProjectMember).not.toHaveBeenCalled();
    });

    it('returns 403 when membership alone lets the caller read the project', async () => {
      vi.mocked(resolveIsProjectMember).mockResolvedValue(true);

      const res = await request(MEMBER_WITHOUT_VIEW, action);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Forbidden' });
      expect(resolveIsProjectMember).toHaveBeenCalledWith(PROJECT_ID, MEMBER_WITHOUT_VIEW.id);
    });

    it('keeps the status of a project lookup that fails with a database error (500)', async () => {
      vi.mocked(projectService.getProjectById).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

      const res = await request(MANAGER, action);

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ message: ErrorMessages[ErrorCode.INTERNAL_ERROR] });
    });

    it('answers 500, not 404, when the membership lookup fails on the denied path', async () => {
      vi.mocked(resolveIsProjectMember).mockRejectedValue(new Error('connection reset'));

      const res = await request(OTHER_ORG_MANAGER, action);

      expect(res.status).toBe(500);
    });
  });

  describe('action: read', () => {
    it('lets a project member read the project', async () => {
      vi.mocked(resolveIsProjectMember).mockResolvedValue(true);

      const res = await request(MEMBER_WITHOUT_VIEW, PROJECT_ACTIONS.READ);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true, projectId: PROJECT_ID });
    });

    it('returns 404 for a missing project', async () => {
      vi.mocked(projectService.getProjectById).mockResolvedValue(err(ErrorCode.PROJECT_NOT_FOUND));

      const res = await request(TRANSLATOR, PROJECT_ACTIONS.READ);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'Project not found' });
    });

    it('returns the same 404 when the caller cannot read the project', async () => {
      const res = await request(OTHER_ORG_MANAGER, PROJECT_ACTIONS.READ);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'Project not found' });
      expect(resolveIsProjectMember).toHaveBeenCalledTimes(1);
    });
  });
});
