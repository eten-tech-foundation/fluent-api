import type { Context } from 'hono';

import { z } from '@hono/zod-openapi';
import * as HttpStatusCodes from 'stoker/http-status-codes';
import * as HttpStatusPhrases from 'stoker/http-status-phrases';
import { jsonContent } from 'stoker/openapi/helpers';
import { createMessageObjectSchema } from 'stoker/openapi/schemas';

import type { AppError } from '@/lib/types';

import { ErrorCode, getHttpStatus } from '@/lib/types';

import type { VerseAudioGranularity } from './verse-audio.types';

import * as verseAudioService from './verse-audio.service';
import { verseAudioGranularitySchema } from './verse-audio.types';

const STORAGE_UNAVAILABLE_MESSAGE = 'Audio storage is unavailable';
export const STORAGE_UNAVAILABLE_BODY = { message: STORAGE_UNAVAILABLE_MESSAGE } as const;

export const projectUnitIdParamSchema = z.object({
  projectUnitId: z.coerce
    .number()
    .int()
    .positive()
    .openapi({
      param: { name: 'projectUnitId', in: 'path', required: true },
      description: 'Project unit ID',
      example: 12,
    }),
});

export const verseAudioParamsSchema = projectUnitIdParamSchema.extend({
  bibleTextId: z.coerce
    .number()
    .int()
    .positive()
    .openapi({
      param: { name: 'bibleTextId', in: 'path', required: true },
      description: 'bible_texts.id of the verse',
      example: 3401,
    }),
});

/**
 * Optional `?granularity=` for the routes that identify a recording by project unit and
 * verse alone (#554). A verse and a pericope that start on the same verse are two
 * recordings; without it the verse recording answers, or the pericope one when the verse
 * has none.
 */
export const granularityQuerySchema = z.object({
  granularity: verseAudioGranularitySchema.optional().openapi({
    param: { name: 'granularity', in: 'query', required: false },
    description:
      'Which recording of the verse: the verse take or the pericope that starts here. Omitted: the verse recording, or the pericope one when there is no verse recording',
    example: 'pericope',
  }),
});

export const baseVersionTokenFormField = z
  .preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().positive().optional()
  )
  .openapi({
    type: 'integer',
    minimum: 1,
    description:
      'Last-known recording versionToken (starts at 1). Ignored by the upload rule (web with the session cookie, and mobile sending x-client-type: mobileV2), which picks the primary itself. For older mobile builds: a matching token updates the active take; omitted or empty replaces the active take; a present-but-stale token keeps both takes and marks conflict. Present but not a positive integer is a 400. No upload clears an existing conflict — use the resolve endpoint.',
    example: 1,
  });

/**
 * DELETE /takes/{takeId} query param — same wire shape as the upload form field,
 * different stale-token semantics (409, not keep-both / mark conflict).
 */
export const baseVersionTokenQueryParam = baseVersionTokenFormField.openapi({
  type: 'integer',
  minimum: 1,
  description:
    'Optional CAS token for deleting the active take: matching or omitted promotes or clears, stale returns 409 with currentVersionToken, malformed returns 400. Ignored for non-active takes.',
  example: 1,
});

/** Shared multipart `activate` field for verse and range upload routes. */
export const activateFormField = z.enum(['true', 'false']).optional().openapi({
  description:
    'Default true. When false the take is stored but activeTakeId, versionToken, and conflictStatus are left unchanged (non-selected take). Response takeId identifies the stored take — including when identical bytes match an already-active take.',
  example: 'false',
});

/** `activate` is true unless the client explicitly sends the string `false`. */
export function parseActivate(raw: unknown): boolean {
  return raw !== 'false';
}

export const commonErrorResponses = {
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(
    createMessageObjectSchema('Unauthorized'),
    'Authentication required'
  ),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(createMessageObjectSchema('Forbidden'), 'Access denied'),
  [HttpStatusCodes.NOT_FOUND]: jsonContent(
    createMessageObjectSchema(HttpStatusPhrases.NOT_FOUND),
    'Recording, verse, or assignment not found'
  ),
  [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(
    createMessageObjectSchema(STORAGE_UNAVAILABLE_MESSAGE),
    'Audio storage is not configured, or its bucket was unreachable at startup'
  ),
  [HttpStatusCodes.INTERNAL_SERVER_ERROR]: jsonContent(
    createMessageObjectSchema(HttpStatusPhrases.INTERNAL_SERVER_ERROR),
    'Internal server error'
  ),
} as const;

export async function respondVerseAudioError(
  c: Context,
  projectUnitId: number,
  bibleTextId: number,
  error: AppError,
  /** Which recording the request touched, to read its token: the type, or one of its takes. */
  recording: { granularity?: VerseAudioGranularity; takeId?: number } = {}
) {
  const status = getHttpStatus(error);
  const body: { message: string; currentVersionToken?: number } = {
    message: error.message,
  };

  if (error.code === ErrorCode.VERSE_AUDIO_VERSION_CONFLICT) {
    const current = await verseAudioService.getCurrentVersionToken(
      projectUnitId,
      bibleTextId,
      recording.granularity,
      recording.takeId
    );
    if (current.ok) {
      body.currentVersionToken = current.data;
    }
  }

  return c.json(body, status as never);
}

export function parseOptionalBaseVersionToken(
  baseRaw: unknown
): { ok: true; value: number | undefined } | { ok: false } {
  if (baseRaw === undefined || baseRaw === '') {
    return { ok: true, value: undefined };
  }
  const parsed = typeof baseRaw === 'string' ? Number(baseRaw) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

export function parsePositiveIntField(raw: unknown): number | null {
  if (raw === undefined || raw === '') {
    return null;
  }
  const parsed = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
}
