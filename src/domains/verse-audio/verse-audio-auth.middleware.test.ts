import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PolicyChapterAssignment } from '@/domains/chapter-assignments/chapter-assignments.policy';
import type { ProjectWithLanguageNames } from '@/domains/projects/projects.types';
import type { AppEnv } from '@/server/context.types';

import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import * as projectService from '@/domains/projects/projects.service';
import { resolveIsProjectMember } from '@/domains/projects/users/project-users.service';
import { getWorkflowStagesByProjectId } from '@/domains/projects/workflow-stages/workflow-stages.repository';
import { CLIENT_TYPE, CLIENT_TYPE_HEADER } from '@/lib/client-type';
import { PERMISSIONS } from '@/lib/permissions';
import { err, ErrorCode, ErrorMessages, ok } from '@/lib/types';

import {
  requireEditVerseAudioAccess,
  requireReadVerseAudioAccess,
  requireResolveVerseAudioConflictAccess,
  requireUploadVerseAudioAccess,
} from './verse-audio-auth.middleware';
import { VERSE_AUDIO_ID_SOURCES } from './verse-audio.types';

vi.mock('@/domains/projects/projects.service', () => ({
  getProjectById: vi.fn(),
  getProjectIdByUnitId: vi.fn(),
}));

vi.mock('@/domains/projects/users/project-users.service', () => ({
  resolveIsProjectMember: vi.fn(),
}));

vi.mock('@/domains/chapter-assignments/chapter-assignments.service', () => ({
  getAssignmentForVerse: vi.fn(),
}));

vi.mock('@/domains/projects/workflow-stages/workflow-stages.repository', () => ({
  getWorkflowStagesByProjectId: vi.fn(),
}));

const PROJECT_ID = 7;
const PROJECT_UNIT_ID = 42;
const ORG = 1;
const OTHER_ORG = 2;

function viewGrant(orgId: number | null, projectId: number | null) {
  return { orgId, projectId, permissions: new Set([PERMISSIONS.PROJECT_VIEW]) };
}

const MANAGER = { id: 1, grants: [viewGrant(ORG, null)] };
const OTHER_ORG_MANAGER = { id: 1, grants: [viewGrant(OTHER_ORG, null)] };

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

const project = buildProject();

function appFor(user: object) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('user', user as never);
    return next();
  });

  app.get(
    '/verse-audio/:projectUnitId/1',
    requireReadVerseAudioAccess(VERSE_AUDIO_ID_SOURCES.PARAMS),
    (c) =>
      c.json({
        reached: true,
        projectId: c.get('project')?.id ?? null,
        isProjectMember: c.get('projectAuthContext')?.isProjectMember ?? null,
      })
  );

  return app;
}

function get(user: object, projectUnitId: number | string = PROJECT_UNIT_ID) {
  return appFor(user).request(`/verse-audio/${projectUnitId}/1`);
}

function projectUnitResolves(isProjectMember = false) {
  vi.mocked(projectService.getProjectIdByUnitId).mockResolvedValue({
    ok: true,
    data: { projectId: PROJECT_ID },
  });
  vi.mocked(projectService.getProjectById).mockResolvedValue({ ok: true, data: project });
  vi.mocked(resolveIsProjectMember).mockResolvedValue(isProjectMember);
}

describe('requireReadVerseAudioAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lets an authorized manager through, with project in context', async () => {
    projectUnitResolves();

    const res = await get(MANAGER);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      reached: true,
      projectId: PROJECT_ID,
      isProjectMember: false,
    });
  });

  it('rejects a malformed project unit ID with 400', async () => {
    for (const projectUnitId of ['abc', '0', '-1', '1.5', '2147483648', '0x10', '1e5']) {
      const res = await get(MANAGER, projectUnitId);

      expect(res.status, `projectUnitId=${JSON.stringify(projectUnitId)}`).toBe(400);
      expect(await res.json()).toEqual({ message: 'Missing projectUnitId' });
      expect(projectService.getProjectIdByUnitId).not.toHaveBeenCalled();
    }
  });

  it('returns 404 when project unit is not found', async () => {
    vi.mocked(projectService.getProjectIdByUnitId).mockResolvedValue(
      err(ErrorCode.PROJECT_UNIT_NOT_FOUND)
    );

    const res = await get(MANAGER);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: ErrorMessages.VERSE_AUDIO_NOT_FOUND });
  });

  it('returns 404 when project is not found', async () => {
    vi.mocked(projectService.getProjectIdByUnitId).mockResolvedValue({
      ok: true,
      data: { projectId: PROJECT_ID },
    });
    vi.mocked(projectService.getProjectById).mockResolvedValue(err(ErrorCode.PROJECT_NOT_FOUND));

    const res = await get(MANAGER);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: ErrorMessages.VERSE_AUDIO_NOT_FOUND });
  });

  it('returns 500 when looking up the project unit fails with a database error', async () => {
    vi.mocked(projectService.getProjectIdByUnitId).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const res = await get(MANAGER);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: ErrorMessages[ErrorCode.INTERNAL_ERROR] });
    expect(projectService.getProjectById).not.toHaveBeenCalled();
  });

  it('returns 500 when looking up the project fails with a database error', async () => {
    vi.mocked(projectService.getProjectIdByUnitId).mockResolvedValue({
      ok: true,
      data: { projectId: PROJECT_ID },
    });
    vi.mocked(projectService.getProjectById).mockResolvedValue(err(ErrorCode.INTERNAL_ERROR));

    const res = await get(MANAGER);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: ErrorMessages[ErrorCode.INTERNAL_ERROR] });
  });

  it('denies user without access with 404', async () => {
    projectUnitResolves(false);

    const res = await get(OTHER_ORG_MANAGER);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: ErrorMessages.VERSE_AUDIO_NOT_FOUND });
  });
});

describe('requireEditVerseAudioAccess and requireResolveVerseAudioConflictAccess', () => {
  const BIBLE_TEXT_ID = 10;

  // Project Translator on the project.
  const TRANSLATOR = {
    id: 2,
    grants: [
      {
        orgId: ORG,
        projectId: PROJECT_ID,
        permissions: new Set([PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_UPDATE]),
      },
    ],
  };
  // Project Manager on the project.
  const PROJECT_MANAGER = {
    id: 3,
    grants: [
      {
        orgId: ORG,
        projectId: PROJECT_ID,
        permissions: new Set([PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_ASSIGN]),
      },
    ],
  };
  // Holds content:update on the project without project:view; membership lets it read.
  const MEMBER_EDITOR = {
    id: 4,
    grants: [
      { orgId: ORG, projectId: PROJECT_ID, permissions: new Set([PERMISSIONS.CONTENT_UPDATE]) },
    ],
  };

  function draftAssignedTo(assignedUserId: number): PolicyChapterAssignment {
    return {
      organizationId: ORG,
      projectId: PROJECT_ID,
      assignedUserId,
      peerCheckerId: null,
      status: 'draft',
    };
  }

  const routes = [
    {
      name: 'edit',
      middleware: requireEditVerseAudioAccess,
      // The assigned translator may upload during draft.
      allowedUser: TRANSLATOR,
    },
    {
      name: 'resolve',
      middleware: requireResolveVerseAudioConflictAccess,
      // Only content:assign resolves a conflict.
      allowedUser: PROJECT_MANAGER,
    },
  ];

  describe.each(routes)('$name', ({ middleware, allowedUser }) => {
    function send(user: object) {
      const app = new Hono<AppEnv>();

      app.use('*', async (c, next) => {
        c.set('user', user as never);
        return next();
      });

      app.post(
        '/verse-audio/:projectUnitId/:bibleTextId',
        middleware(VERSE_AUDIO_ID_SOURCES.PARAMS),
        (c) => c.json({ reached: true })
      );

      return app.request(`/verse-audio/${PROJECT_UNIT_ID}/${BIBLE_TEXT_ID}`, { method: 'POST' });
    }

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
        ok(draftAssignedTo(TRANSLATOR.id))
      );
      vi.mocked(resolveIsProjectMember).mockResolvedValue(false);
      vi.mocked(getWorkflowStagesByProjectId).mockResolvedValue([]);
    });

    it('lets an allowed caller through', async () => {
      const res = await send(allowedUser);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true });
    });

    it('returns 404 when no chapter assignment holds the verse', async () => {
      vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
        err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND)
      );

      const res = await send(allowedUser);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: ErrorMessages.VERSE_AUDIO_NOT_FOUND });
    });

    it('keeps the own status of a lookup error that is not a 404', async () => {
      vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
        err(ErrorCode.INVALID_REFERENCE)
      );

      const res = await send(allowedUser);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ message: ErrorMessages[ErrorCode.INVALID_REFERENCE] });
    });

    it('returns the same 404 when the caller cannot read the project', async () => {
      const res = await send(OTHER_ORG_MANAGER);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: ErrorMessages.VERSE_AUDIO_NOT_FOUND });
    });

    it('returns 403 when the caller can read the project but the change is denied', async () => {
      vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(
        ok(draftAssignedTo(99))
      );

      const res = await send(TRANSLATOR);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Forbidden' });
    });

    it('returns 403 when membership alone lets the caller read the project', async () => {
      vi.mocked(resolveIsProjectMember).mockResolvedValue(true);

      const res = await send(MEMBER_EDITOR);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: 'Forbidden' });
      expect(resolveIsProjectMember).toHaveBeenCalledWith(PROJECT_ID, MEMBER_EDITOR.id);
      expect(projectService.getProjectById).not.toHaveBeenCalled();
    });
  });
});

describe('requireUploadVerseAudioAccess', () => {
  const BIBLE_TEXT_ID = 10;
  const OWNER_ID = 99;

  function translator(id: number) {
    return {
      id,
      grants: [
        {
          orgId: ORG,
          projectId: PROJECT_ID,
          permissions: new Set([PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_UPDATE]),
        },
      ],
    };
  }
  const OWNER = translator(OWNER_ID);
  const CLAIM_LOSER = translator(2);
  const PROJECT_MANAGER = {
    id: 3,
    grants: [
      {
        orgId: ORG,
        projectId: PROJECT_ID,
        permissions: new Set([
          PERMISSIONS.PROJECT_VIEW,
          PERMISSIONS.CONTENT_ASSIGN,
          PERMISSIONS.CONTENT_UPDATE,
        ]),
      },
    ],
  };

  const draftOfOwner: PolicyChapterAssignment = {
    organizationId: ORG,
    projectId: PROJECT_ID,
    assignedUserId: OWNER_ID,
    peerCheckerId: null,
    status: 'draft',
  };

  // The web sends the session cookie. The installed app sends a Bearer token and, on an
  // upload, no `x-client-type` at all; the build on the upload rule adds `mobileV2`.
  const WEB = { cookie: 'better-auth.session_token=abc' };
  const INSTALLED_APP = { authorization: 'Bearer abc' };
  const OLDER_APP_WITH_CLIENT_TYPE = { ...INSTALLED_APP, [CLIENT_TYPE_HEADER]: CLIENT_TYPE.MOBILE };
  const APP_ON_THE_RULE = { ...INSTALLED_APP, [CLIENT_TYPE_HEADER]: CLIENT_TYPE.MOBILE_V2 };

  function send(user: object, headers: Record<string, string> = {}) {
    const app = new Hono<AppEnv>();

    app.use('*', async (c, next) => {
      c.set('user', user as never);
      return next();
    });

    app.put(
      '/verse-audio/:projectUnitId/:bibleTextId',
      requireUploadVerseAudioAccess(VERSE_AUDIO_ID_SOURCES.PARAMS),
      (c) => c.json({ reached: true, turn: c.get('verseAudioUploadTurn') ?? null })
    );

    return app.request(`/verse-audio/${PROJECT_UNIT_ID}/${BIBLE_TEXT_ID}`, {
      method: 'PUT',
      headers,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(chapterAssignmentService.getAssignmentForVerse).mockResolvedValue(ok(draftOfOwner));
    vi.mocked(resolveIsProjectMember).mockResolvedValue(true);
    vi.mocked(getWorkflowStagesByProjectId).mockResolvedValue([]);
  });

  it('lets the claim loser upload from web, without the turn', async () => {
    const res = await send(CLAIM_LOSER, WEB);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      reached: true,
      turn: { assignment: draftOfOwner, stages: [], uploaderHasTurn: false },
    });
  });

  it('lets the claim loser upload from a mobile build sending mobileV2', async () => {
    const res = await send(CLAIM_LOSER, APP_ON_THE_RULE);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ turn: { uploaderHasTurn: false } });
  });

  it('hands the owner the turn', async () => {
    const res = await send(OWNER, WEB);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ turn: { uploaderHasTurn: true } });
  });

  it.each([
    ['the installed app, which sends only the Bearer token', INSTALLED_APP],
    ['an older build that sends x-client-type: mobile', OLDER_APP_WITH_CLIENT_TYPE],
  ])('keeps the 403 for the claim loser on %s', async (_name, headers) => {
    const res = await send(CLAIM_LOSER, headers);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'Forbidden' });
  });

  it('lets the owner on an older mobile build through without a turn context', async () => {
    const res = await send(OWNER, INSTALLED_APP);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reached: true, turn: null });
  });

  it('rejects a translator who is not on the project', async () => {
    vi.mocked(resolveIsProjectMember).mockResolvedValue(false);

    const res = await send(CLAIM_LOSER, WEB);

    expect(res.status).toBe(403);
  });

  it('returns the same 404 when the caller cannot read the project', async () => {
    vi.mocked(resolveIsProjectMember).mockResolvedValue(false);

    const res = await send(OTHER_ORG_MANAGER);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: ErrorMessages.VERSE_AUDIO_NOT_FOUND });
  });

  it('keeps a manager out of Draft', async () => {
    const res = await send(PROJECT_MANAGER);

    expect(res.status).toBe(403);
  });
});
