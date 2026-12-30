import { createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { Buffer } from 'node:buffer';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import { jsonContent } from 'stoker/openapi/helpers';
import { createMessageObjectSchema } from 'stoker/openapi/schemas';

import { isAudioStorageAvailable } from '@/lib/audio-storage';
import { getHttpStatus } from '@/lib/types';
import { authenticateUser } from '@/middlewares/role-auth';
import { server } from '@/server/server';

import {
  requireEditVerseAudioAccess,
  requireReadVerseAudioAccess,
  requireResolveVerseAudioConflictAccess,
  requireUploadVerseAudioAccess,
} from './verse-audio-auth.middleware';
import {
  activateFormField,
  baseVersionTokenFormField,
  baseVersionTokenQueryParam,
  commonErrorResponses,
  granularityQuerySchema,
  parseActivate,
  parseOptionalBaseVersionToken,
  respondVerseAudioError,
  STORAGE_UNAVAILABLE_BODY,
  verseAudioParamsSchema,
} from './verse-audio.route-shared';
import * as verseAudioService from './verse-audio.service';
import {
  MAX_AUDIO_BYTES,
  resolveConflictBodySchema,
  VERSE_AUDIO_GRANULARITY,
  VERSE_AUDIO_ID_SOURCES,
  verseAudioListResponseSchema,
  verseAudioResponseSchema,
  verseAudioVersionConflictSchema,
} from './verse-audio.types';

// ─── PUT /verse-audio/{projectUnitId}/{bibleTextId} ──────────────────────────

const uploadVerseAudioRoute = createRoute({
  tags: ['Verse Audio'],
  method: 'put',
  path: '/verse-audio/{projectUnitId}/{bibleTextId}',
  middleware: [
    authenticateUser,
    requireUploadVerseAudioAccess(VERSE_AUDIO_ID_SOURCES.PARAMS),
    bodyLimit({
      maxSize: MAX_AUDIO_BYTES,
      onError: (c) =>
        c.json({ message: 'Audio file exceeds the 30 MB limit' }, HttpStatusCodes.REQUEST_TOO_LONG),
    }),
  ] as const,
  request: {
    params: verseAudioParamsSchema,
    body: {
      content: {
        'multipart/form-data': {
          schema: z.object({
            file: z.any().openapi({
              type: 'string',
              format: 'binary',
              description: 'Audio file (mp3, m4a/aac/mp4, webm, wav, or ogg)',
            }),
            durationSeconds: z.coerce.number().positive().optional().openapi({
              description: 'Client-measured duration in seconds',
              example: 12.5,
            }),
            // Empty is normalised to absent before coercion: a client that always
            // appends the field to its FormData, empty when it has no local token,
            // is a legacy client, not a malformed request. Everything else present
            // must coerce to a positive integer — `z.coerce` alone would read '' as
            // 0 and reject it. This schema is enforced, not just documentation:
            // zod-openapi validates multipart bodies through the form validator.
            baseVersionToken: baseVersionTokenFormField,
            // `z.coerce.boolean` would read the string 'false' as true.
            activate: activateFormField,
          }),
        },
      },
      required: true,
    },
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      verseAudioResponseSchema,
      'Unit metadata with versionToken, conflictStatus, takes, and playback URLs. takeId is the stored take; it is an alternate when activeTakeId differs'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad request'),
      'Missing/empty file, unsupported content type, or a malformed baseVersionToken'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      verseAudioVersionConflictSchema,
      'A concurrent write or cleanup invalidated the upload; refresh currentVersionToken and retry'
    ),
    [HttpStatusCodes.REQUEST_TOO_LONG]: jsonContent(
      createMessageObjectSchema('Payload too large'),
      'Audio file exceeds the 30 MB limit'
    ),
    ...commonErrorResponses,
  },
  summary: 'Upload an audio take for a verse',
  description:
    'Response always includes takeId (the take written or matched). activate=false stores a non-selected take without changing activeTakeId, versionToken, or conflictStatus; identical bytes return the existing takeId even when that take is already active. Upload rule (web with the session cookie, and mobile sending x-client-type: mobileV2): any translator on the project may upload in Draft or Peer Check, not only whoever has the turn (ChapterAssignmentPolicy.edit). The API picks the primary from what it stores, and baseVersionToken takes no part: the same bytes as the primary change nothing; with no primary of the same type the take becomes primary, with conflictStatus conflict when it is not the uploader’s turn; without the turn the take is an alternate with a conflict, or with none once the passage is resolved; with the turn and their own primary it becomes primary; with the turn and someone else’s primary it is an alternate while a conflict is open or once resolved, an alternate with a conflict when that person also has the turn, and otherwise becomes primary. Flagging a conflict keeps versionToken. Older mobile builds (a Bearer token without x-client-type: mobileV2; the installed app sends only the Bearer token on an upload) keep the token rule and get 403 without the turn: a matching token replaces the active take; an omitted token does the same (deprecated escape hatch, logged as verse_audio_upload_legacy_no_token); a stale token keeps both takes and marks conflict. Either way, only the resolve endpoint clears a conflict.',
});

server.openapi(uploadVerseAudioRoute, async (c) => {
  if (!isAudioStorageAvailable()) {
    return c.json(STORAGE_UNAVAILABLE_BODY, HttpStatusCodes.SERVICE_UNAVAILABLE);
  }

  const { projectUnitId, bibleTextId } = c.req.valid('param');
  const user = c.get('user')!;

  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) {
    return c.json({ message: 'Missing audio file' }, HttpStatusCodes.BAD_REQUEST);
  }

  const durationRaw = Number(body.durationSeconds);
  const durationSeconds = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : undefined;

  // The schema above has already rejected anything malformed. Re-derived here
  // rather than read from c.req.valid('form') because this handler works from its
  // own parseBody copy, and reading a fumbled token as absent would quietly
  // disable the conflict detection the token exists for.
  const baseToken = parseOptionalBaseVersionToken(body.baseVersionToken);
  if (!baseToken.ok) {
    return c.json(
      { message: 'baseVersionToken must be a positive integer' },
      HttpStatusCodes.BAD_REQUEST
    );
  }

  const data = Buffer.from(await file.arrayBuffer());

  const result = await verseAudioService.uploadRecording({
    projectUnitId,
    bibleTextId,
    uploadedBy: user.id,
    contentType: file.type,
    data,
    durationSeconds,
    baseVersionToken: baseToken.value,
    activate: parseActivate(body.activate),
    turn: c.get('verseAudioUploadTurn') ?? null,
  });

  if (!result.ok) {
    return respondVerseAudioError(c, projectUnitId, bibleTextId, result.error, {
      granularity: VERSE_AUDIO_GRANULARITY.VERSE,
    });
  }

  return c.json(result.data, HttpStatusCodes.OK);
});

// ─── GET /verse-audio/{projectUnitId}/{bibleTextId} ───────────────────────────

const getVerseAudioRoute = createRoute({
  tags: ['Verse Audio'],
  method: 'get',
  path: '/verse-audio/{projectUnitId}/{bibleTextId}',
  middleware: [
    authenticateUser,
    requireReadVerseAudioAccess(VERSE_AUDIO_ID_SOURCES.PARAMS),
  ] as const,
  request: {
    params: verseAudioParamsSchema,
    query: granularityQuerySchema,
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      verseAudioResponseSchema,
      'Unit metadata with conflict state, takes, and short-lived playback URLs'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad request'),
      'Invalid parameters'
    ),
    ...commonErrorResponses,
  },
  summary: 'Get the audio recording for a verse',
  description:
    'A verse and a pericope that start on the same verse are two recordings (one primary take and one conflict state each); the optional granularity query picks one, and omitted it answers the verse recording, or the pericope one when there is no verse recording. Selected-canonical unit hydration: stable projectUnitId + bibleTextId (anchor) + granularity identity, explicit granularity and full coverage anchors (startChapter/startVerse/endChapter/endVerse; verse units hydrate inclusive bible_texts anchors on read), conflictStatus preserved, and takes[] each with contentHash + short-lived downloadUrl (~15 minutes). Top-level downloadUrl is set only when activeTakeId exactly matches a take — null when active is null or unmatched (no last-take invent fallback). A conflicted unit keeps every take until it is resolved; on a settled clean unit, non-active takes are pruned once they fall outside the take retention window (AUDIO_TAKE_RETENTION_MS, 7 days by default), so takes[] collapses to the active take. Matching-base/legacy upload may advance activeTakeId while conflictStatus remains conflict; POST .../resolve is what marks resolved. No invented playback policy.',
});

server.openapi(getVerseAudioRoute, async (c) => {
  if (!isAudioStorageAvailable()) {
    return c.json(STORAGE_UNAVAILABLE_BODY, HttpStatusCodes.SERVICE_UNAVAILABLE);
  }

  const { projectUnitId, bibleTextId } = c.req.valid('param');
  const { granularity } = c.req.valid('query');

  const result = await verseAudioService.getRecording(projectUnitId, bibleTextId, granularity);
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }

  return c.json(result.data, HttpStatusCodes.OK);
});

// ─── GET /verse-audio (chapter listing) ───────────────────────────────────────

const listVerseAudioRoute = createRoute({
  tags: ['Verse Audio'],
  method: 'get',
  path: '/verse-audio',
  middleware: [
    authenticateUser,
    requireReadVerseAudioAccess(VERSE_AUDIO_ID_SOURCES.QUERY),
  ] as const,
  request: {
    query: z.object({
      projectUnitId: z.coerce.number().int().positive().openapi({ example: 12 }),
      bibleId: z.coerce.number().int().positive().openapi({ example: 1 }),
      bookId: z.coerce.number().int().positive().openapi({ example: 1 }),
      chapterNumber: z.coerce.number().int().positive().openapi({ example: 3 }),
    }),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      verseAudioListResponseSchema,
      'All recordings for the chapter plus a chapter-level hasConflict rollup'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad request'),
      'Missing or invalid query parameters'
    ),
    ...commonErrorResponses,
  },
  summary: 'List audio recordings for a chapter',
  description:
    'Selected-canonical chapter listing for offline draft hydration: every stored recording whose bible_texts anchor matches bibleId, bookId, and chapterNumber, ordered by verse and then by type, verse first. A verse and a pericope that start on the same verse are two items with the same bibleTextId, told apart by granularity. Each item matches unit GET for the same identity, bibleTextId plus granularity (full coverage including cross-chapter pericope end bounds, activeTakeId, conflictStatus, takes); unit GET with no granularity answers the verse recording, or the pericope one when there is no verse recording. Top-level downloadUrl follows exact activeTakeId match only (null when unavailable). hasConflict is true when any listed unit has conflictStatus=conflict. List membership is by anchor chapter — a cross-chapter pericope appears on its start/anchor chapter with endChapter/endVerse exposing the full span.',
});

server.openapi(listVerseAudioRoute, async (c) => {
  if (!isAudioStorageAvailable()) {
    return c.json(STORAGE_UNAVAILABLE_BODY, HttpStatusCodes.SERVICE_UNAVAILABLE);
  }

  const { projectUnitId, bibleId, bookId, chapterNumber } = c.req.valid('query');

  const result = await verseAudioService.listChapterRecordings(
    projectUnitId,
    bibleId,
    bookId,
    chapterNumber
  );
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }

  return c.json(result.data, HttpStatusCodes.OK);
});

// ─── POST /verse-audio/{projectUnitId}/{bibleTextId}/resolve ──────────────────

const resolveVerseAudioRoute = createRoute({
  tags: ['Verse Audio'],
  method: 'post',
  path: '/verse-audio/{projectUnitId}/{bibleTextId}/resolve',
  middleware: [
    authenticateUser,
    requireResolveVerseAudioConflictAccess(VERSE_AUDIO_ID_SOURCES.PARAMS),
  ] as const,
  request: {
    params: verseAudioParamsSchema,
    body: {
      content: {
        'application/json': {
          schema: resolveConflictBodySchema,
        },
      },
      required: true,
    },
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      verseAudioResponseSchema,
      "Unit after designating the active take (conflictStatus set to 'resolved')"
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad request'),
      "Invalid parameters, or the recording is not currently in conflict (conflictStatus must be 'conflict')"
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      verseAudioVersionConflictSchema,
      'Verse audio changed concurrently; refresh currentVersionToken and retry'
    ),
    ...commonErrorResponses,
  },
  summary: 'Resolve a verse-audio conflict by selecting the active take',
  description:
    "Designates takeId as active via compare-and-swap on versionToken, sets conflictStatus to 'resolved', and advances the token. The recording (the verse or the pericope, picked by the take's own type) must currently have conflictStatus 'conflict'; resolving a clean or already-resolved recording returns 400. When that was the last passage of the chapter in conflict, the same transaction clears the chapter's hasClaimConflict and claimConflictUserId (the owner and peer checker stay) and the chapter's updatedAt moves, so the chapter advance is no longer refused. This is the only way a conflict is resolved; uploads never resolve one. Non-selected takes are retained until the recording has been settled for the take retention window. Returns 409 if another writer advanced the token first.",
});

server.openapi(resolveVerseAudioRoute, async (c) => {
  if (!isAudioStorageAvailable()) {
    return c.json(STORAGE_UNAVAILABLE_BODY, HttpStatusCodes.SERVICE_UNAVAILABLE);
  }

  const { projectUnitId, bibleTextId } = c.req.valid('param');
  const { takeId } = c.req.valid('json');

  const result = await verseAudioService.resolveConflict({
    projectUnitId,
    bibleTextId,
    takeId,
  });
  if (!result.ok) {
    return respondVerseAudioError(c, projectUnitId, bibleTextId, result.error, { takeId });
  }

  return c.json(result.data, HttpStatusCodes.OK);
});

// ─── DELETE /verse-audio/{projectUnitId}/{bibleTextId} ────────────────────────

const deleteVerseAudioRoute = createRoute({
  tags: ['Verse Audio'],
  method: 'delete',
  path: '/verse-audio/{projectUnitId}/{bibleTextId}',
  middleware: [
    authenticateUser,
    requireEditVerseAudioAccess(VERSE_AUDIO_ID_SOURCES.PARAMS),
  ] as const,
  request: {
    params: verseAudioParamsSchema,
    query: granularityQuerySchema,
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      createMessageObjectSchema('Verse audio recording deleted'),
      'Recording deleted'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad request'),
      'Invalid parameters or verse reference'
    ),
    ...commonErrorResponses,
  },
  summary: 'Delete the audio recording for a verse',
  description:
    "Removes the recording, all its takes, and their blobs. A verse and a pericope that start on the same verse are two recordings: granularity picks one; omitted, it is the verse recording, or the pericope one when there is no verse recording. Gated like editing the verse text. When the deleted recording was in conflict and was the last one of its chapter, the same transaction clears the chapter's hasClaimConflict and claimConflictUserId, as a resolve does.",
});

server.openapi(deleteVerseAudioRoute, async (c) => {
  if (!isAudioStorageAvailable()) {
    return c.json(STORAGE_UNAVAILABLE_BODY, HttpStatusCodes.SERVICE_UNAVAILABLE);
  }

  const { projectUnitId, bibleTextId } = c.req.valid('param');
  const { granularity } = c.req.valid('query');

  const result = await verseAudioService.deleteRecording(projectUnitId, bibleTextId, granularity);
  if (!result.ok) {
    return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
  }

  return c.json({ message: 'Verse audio recording deleted' }, HttpStatusCodes.OK);
});

// ─── DELETE /verse-audio/{projectUnitId}/{bibleTextId}/takes/{takeId} ─────────

const deleteVerseAudioTakeRoute = createRoute({
  tags: ['Verse Audio'],
  method: 'delete',
  path: '/verse-audio/{projectUnitId}/{bibleTextId}/takes/{takeId}',
  middleware: [
    authenticateUser,
    requireReadVerseAudioAccess(VERSE_AUDIO_ID_SOURCES.PARAMS),
  ] as const,
  request: {
    params: verseAudioParamsSchema.extend({
      takeId: z.coerce
        .number()
        .int()
        .positive()
        .openapi({
          param: { name: 'takeId', in: 'path', required: true },
          description: 'verse_audio_takes.id to delete',
          example: 42,
        }),
    }),
    query: z.object({
      // Empty string is treated as absent (legacy). Stale → 409, not upload conflict.
      baseVersionToken: baseVersionTokenQueryParam,
    }),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      verseAudioResponseSchema,
      'Unit after the take was removed (activeTakeId promoted or cleared when the active take was deleted)'
    ),
    [HttpStatusCodes.BAD_REQUEST]: jsonContent(
      createMessageObjectSchema('Bad request'),
      'Invalid parameters, or a malformed baseVersionToken'
    ),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      verseAudioVersionConflictSchema,
      'Active-take delete CAS missed; refresh currentVersionToken and retry'
    ),
    ...commonErrorResponses,
  },
  summary: 'Delete a single audio take',
  description:
    "Allowed for the take's uploader or a holder of content:assign on the project; other project readers get 403 (non-readers get 404). Removes the take row and its blob. Deleting the active take is a versionToken CAS: matching optional baseVersionToken (or a legacy omitted token snapshotted under the recording lock) promotes the newest remaining take or clears activeTakeId, advancing versionToken; a present-but-stale token returns 409 with currentVersionToken. conflictStatus is left unchanged (delete-while-conflict does not re-check coverage). Deleting a non-active take leaves activeTakeId and versionToken unchanged and does not require a token. The take belongs to one recording, found by the take's own type.",
});

server.openapi(deleteVerseAudioTakeRoute, async (c) => {
  if (!isAudioStorageAvailable()) {
    return c.json(STORAGE_UNAVAILABLE_BODY, HttpStatusCodes.SERVICE_UNAVAILABLE);
  }

  const { projectUnitId, bibleTextId, takeId } = c.req.valid('param');
  const user = c.get('user')!;
  const project = c.get('project')!;

  const baseToken = parseOptionalBaseVersionToken(c.req.query('baseVersionToken'));
  if (!baseToken.ok) {
    return c.json(
      { message: 'baseVersionToken must be a positive integer' },
      HttpStatusCodes.BAD_REQUEST
    );
  }

  const result = await verseAudioService.deleteTake({
    projectUnitId,
    bibleTextId,
    takeId,
    actor: { id: user.id, grants: user.grants },
    scope: { orgId: project.organization, projectId: project.id },
    baseVersionToken: baseToken.value,
  });
  if (!result.ok) {
    return respondVerseAudioError(c, projectUnitId, bibleTextId, result.error, { takeId });
  }

  return c.json(result.data, HttpStatusCodes.OK);
});
