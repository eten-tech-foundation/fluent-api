import type { Context } from 'hono';

import { createMiddleware } from 'hono/factory';
import * as HttpStatusCodes from 'stoker/http-status-codes';

import type { PolicyChapterAssignment } from '@/domains/chapter-assignments/chapter-assignments.policy';
import type { AppError, AppPolicyUser, User } from '@/lib/types';
import type { AppEnv } from '@/server/context.types';

import { ChapterAssignmentPolicy } from '@/domains/chapter-assignments/chapter-assignments.policy';
import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import { ProjectPolicy } from '@/domains/projects/project.policy';
import * as projectService from '@/domains/projects/projects.service';
import { resolveIsProjectMember } from '@/domains/projects/users/project-users.service';
import { getWorkflowStagesByProjectId } from '@/domains/projects/workflow-stages/workflow-stages.service';
import { CLIENT_TYPE, CLIENT_TYPE_HEADER, parseMobileClientType } from '@/lib/client-type';
import { MAX_POSTGRES_INT } from '@/lib/constants';
import { ErrorMessages, getHttpStatus } from '@/lib/types';

import type { VerseAudioIdSource } from './verse-audio.types';

import { VERSE_AUDIO_ID_SOURCES } from './verse-audio.types';

// FA-R4, as in translated-verse-auth.middleware.ts: a caller who can't read the project gets
// the same 404 as a missing recording; a caller who can read it but not make the change gets 403.
const NOT_FOUND_MESSAGE = ErrorMessages.VERSE_AUDIO_NOT_FOUND;

interface VerseAudioAuthInputs {
  user: User;
  policyUser: AppPolicyUser;
  projectUnitId: number;
}

function validateMiddlewareInputs(
  c: Context<AppEnv>,
  source: VerseAudioIdSource
): VerseAudioAuthInputs | undefined {
  const user = c.get('user')!;
  const policyUser = { id: user.id, grants: user.grants };

  const raw =
    source === VERSE_AUDIO_ID_SOURCES.QUERY
      ? c.req.query('projectUnitId')
      : c.req.param('projectUnitId');

  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }

  const projectUnitId = Number(raw);
  // Guard against values exceeding PostgreSQL's 32-bit signed integer capacity (SQLSTATE 22P02 overflow).
  if (!Number.isInteger(projectUnitId) || projectUnitId <= 0 || projectUnitId > MAX_POSTGRES_INT) {
    return undefined;
  }

  return { user, policyUser, projectUnitId };
}

async function parseBibleTextId(
  c: Context<AppEnv>,
  source: VerseAudioIdSource
): Promise<number | undefined> {
  const raw =
    source === VERSE_AUDIO_ID_SOURCES.FORM
      ? (await c.req.parseBody()).bibleTextId
      : c.req.param('bibleTextId');
  const bibleTextId = Number(raw);
  return Number.isInteger(bibleTextId) && bibleTextId > 0 ? bibleTextId : undefined;
}

// The assignment lookup also proves the verse belongs to this unit
// (INVALID_REFERENCE → 400) and returns PolicyChapterAssignment including projectId.
// Membership check uses assignmentResult.data.projectId once the assignment lookup succeeds.
async function loadAssignmentAuthContext(
  projectUnitId: number,
  bibleTextId: number,
  userId: number
) {
  const assignmentResult = await chapterAssignmentService.getAssignmentForVerse(
    projectUnitId,
    bibleTextId
  );

  const isProjectMember = assignmentResult.ok
    ? await resolveIsProjectMember(assignmentResult.data.projectId, userId)
    : false;

  return { assignmentResult, isProjectMember };
}

// A missing assignment answers like an unreadable project, so the two can't be told apart.
function assignmentLookupFailure(c: Context<AppEnv>, error: AppError) {
  const status = getHttpStatus(error);
  if (status !== HttpStatusCodes.NOT_FOUND) {
    return c.json({ message: error.message }, status as never);
  }
  return c.json({ message: NOT_FOUND_MESSAGE }, HttpStatusCodes.NOT_FOUND);
}

// A denied change is a 403 for a caller who can read the project, by the same rule as
// requireReadVerseAudioAccess. It needs no query: the assignment lookup returned the
// project's id and organization, and the membership flag is already loaded.
function changeDenied(
  c: Context<AppEnv>,
  policyUser: AppPolicyUser,
  assignment: PolicyChapterAssignment,
  isProjectMember: boolean
) {
  const project = { id: assignment.projectId, organization: assignment.organizationId };
  if (ProjectPolicy.read(policyUser, project, isProjectMember)) {
    return c.json({ message: 'Forbidden' }, HttpStatusCodes.FORBIDDEN);
  }
  return c.json({ message: NOT_FOUND_MESSAGE }, HttpStatusCodes.NOT_FOUND);
}

export function requireReadVerseAudioAccess(source: VerseAudioIdSource) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const validInputs = validateMiddlewareInputs(c, source);
    if (!validInputs) {
      return c.json({ message: 'Missing projectUnitId' }, HttpStatusCodes.BAD_REQUEST);
    }

    const { user, policyUser, projectUnitId } = validInputs;

    const unitResult = await projectService.getProjectIdByUnitId(projectUnitId);
    if (!unitResult.ok) {
      const status = getHttpStatus(unitResult.error);
      if (status !== HttpStatusCodes.NOT_FOUND) {
        return c.json({ message: unitResult.error.message }, status as never);
      }
      return c.json({ message: NOT_FOUND_MESSAGE }, HttpStatusCodes.NOT_FOUND);
    }

    const projectResult = await projectService.getProjectById(unitResult.data.projectId);
    if (!projectResult.ok) {
      const status = getHttpStatus(projectResult.error);
      if (status !== HttpStatusCodes.NOT_FOUND) {
        return c.json({ message: projectResult.error.message }, status as never);
      }
      return c.json({ message: NOT_FOUND_MESSAGE }, HttpStatusCodes.NOT_FOUND);
    }

    const isProjectMember = await resolveIsProjectMember(unitResult.data.projectId, user.id);

    if (!ProjectPolicy.read(policyUser, projectResult.data, isProjectMember)) {
      return c.json({ message: NOT_FOUND_MESSAGE }, HttpStatusCodes.NOT_FOUND);
    }

    c.set('project', projectResult.data);
    c.set('projectAuthContext', { isProjectMember });

    return next();
  });
}

export function requireResolveVerseAudioConflictAccess(source: VerseAudioIdSource) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const validInputs = validateMiddlewareInputs(c, source);
    if (!validInputs) {
      return c.json({ message: 'Missing projectUnitId' }, HttpStatusCodes.BAD_REQUEST);
    }

    const { user, policyUser, projectUnitId } = validInputs;

    const bibleTextId = await parseBibleTextId(c, source);
    if (bibleTextId === undefined) {
      return c.json({ message: 'Missing bibleTextId' }, HttpStatusCodes.BAD_REQUEST);
    }

    const { assignmentResult, isProjectMember } = await loadAssignmentAuthContext(
      projectUnitId,
      bibleTextId,
      user.id
    );
    if (!assignmentResult.ok) {
      return assignmentLookupFailure(c, assignmentResult.error);
    }

    const allowed = ChapterAssignmentPolicy.resolveAudioConflict(policyUser, assignmentResult.data);

    if (!allowed) {
      return changeDenied(c, policyUser, assignmentResult.data, isProjectMember);
    }

    return next();
  });
}

interface ChapterGate {
  policyUser: AppPolicyUser;
  assignment: PolicyChapterAssignment;
  isProjectMember: boolean;
  stages: Array<{ defaultName: string }>;
}

// Shared by the edit and upload gates: parse the ids, load the verse's chapter
// assignment, membership and stages. Returns the error response instead when a step fails.
async function loadChapterGate(
  c: Context<AppEnv>,
  source: VerseAudioIdSource
): Promise<{ gate: ChapterGate } | { response: Response }> {
  const validInputs = validateMiddlewareInputs(c, source);
  if (!validInputs) {
    return {
      response: c.json({ message: 'Missing projectUnitId' }, HttpStatusCodes.BAD_REQUEST),
    };
  }

  const { user, policyUser, projectUnitId } = validInputs;

  const bibleTextId = await parseBibleTextId(c, source);
  if (bibleTextId === undefined) {
    return { response: c.json({ message: 'Missing bibleTextId' }, HttpStatusCodes.BAD_REQUEST) };
  }

  const { assignmentResult, isProjectMember } = await loadAssignmentAuthContext(
    projectUnitId,
    bibleTextId,
    user.id
  );
  if (!assignmentResult.ok) {
    return { response: assignmentLookupFailure(c, assignmentResult.error) };
  }

  const stages = await getWorkflowStagesByProjectId(assignmentResult.data.projectId);
  return {
    gate: { policyUser, assignment: assignmentResult.data, isProjectMember, stages },
  };
}

const BEARER_AUTHORIZATION = /^Bearer\s/i;

/**
 * An older mobile build. The app sends its session as a Bearer token, and the web uses
 * the session cookie. The installed upload sends only the Bearer token, with no
 * `x-client-type`, so the build that handles the upload rule has to say so with
 * `x-client-type: mobileV2`. A Bearer caller that doesn't is treated as older.
 */
function isOlderMobileClient(c: Context<AppEnv>): boolean {
  if (parseMobileClientType(c.req.header(CLIENT_TYPE_HEADER)) === CLIENT_TYPE.MOBILE_V2) {
    return false;
  }
  return BEARER_AUTHORIZATION.test(c.req.header('authorization') ?? '');
}

/**
 * Upload gate (#552). Web (the session cookie) and mobile builds sending `x-client-type: mobileV2` may upload with
 * `ChapterAssignmentPolicy.uploadAudio`, and the route hands the turn to the upload
 * rule through `verseAudioUploadTurn`. An older mobile build keeps today's contract:
 * `edit` or 403, and no turn context, so the service keeps the token rule.
 */
export function requireUploadVerseAudioAccess(source: VerseAudioIdSource) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const loaded = await loadChapterGate(c, source);
    if ('response' in loaded) {
      return loaded.response;
    }

    const { policyUser, assignment, isProjectMember, stages } = loaded.gate;
    const hasTurn = ChapterAssignmentPolicy.edit(policyUser, assignment, isProjectMember, stages);

    if (isOlderMobileClient(c)) {
      if (!hasTurn) {
        return changeDenied(c, policyUser, assignment, isProjectMember);
      }
      return next();
    }

    if (!ChapterAssignmentPolicy.uploadAudio(policyUser, assignment, isProjectMember, stages)) {
      return changeDenied(c, policyUser, assignment, isProjectMember);
    }

    c.set('verseAudioUploadTurn', { assignment, stages, uploaderHasTurn: hasTurn });
    return next();
  });
}

export function requireEditVerseAudioAccess(source: VerseAudioIdSource) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const loaded = await loadChapterGate(c, source);
    if ('response' in loaded) {
      return loaded.response;
    }

    const { policyUser, assignment, isProjectMember, stages } = loaded.gate;
    if (!ChapterAssignmentPolicy.edit(policyUser, assignment, isProjectMember, stages)) {
      return changeDenied(c, policyUser, assignment, isProjectMember);
    }

    return next();
  });
}
