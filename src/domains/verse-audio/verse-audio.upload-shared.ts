import type { Buffer } from 'node:buffer';

import { createHash } from 'node:crypto';

import type { Result } from '@/lib/types';

import { audioBlobName, audioBucket, uploadVerseAudio } from '@/lib/audio-storage';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  UploadRecordingInput,
  VerseAudioCoverageShape,
  VerseAudioWithUrl,
} from './verse-audio.types';

import * as storageRepo from './storage-objects.repository';
import { coverageFromActive } from './verse-audio.coverage';
import * as repo from './verse-audio.repository';
import { loadUnitResponse } from './verse-audio.responses';

// Steps shared by both upload rules: the token rule (older mobile builds) in
// verse-audio.upload.service.ts and the turn rule (#552) in verse-audio.upload-turn.service.ts.

export function contentHashOf(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function withTakeId(
  result: Result<VerseAudioWithUrl>,
  takeId: number
): Result<VerseAudioWithUrl> {
  return result.ok ? ok({ ...result.data, takeId }) : result;
}

async function applyCoverageConflictsAfterUpload(
  projectUnitId: number,
  bibleTextId: number,
  shape: VerseAudioCoverageShape
): Promise<Result<void>> {
  const bibleText = await repo.getBibleTextById(bibleTextId);
  if (!bibleText.ok) {
    return bibleText;
  }

  const coverage = coverageFromActive(
    shape,
    bibleText.data.chapterNumber,
    bibleText.data.verseNumber
  );

  const marked = await repo.markIntersectingCoverageConflicts({
    projectUnitId,
    selfBibleTextId: bibleTextId,
    selfGranularity: shape.granularity,
    bookId: bibleText.data.bookId,
    coverage,
  });
  if (!marked.ok) {
    return marked;
  }
  return ok(undefined);
}

/**
 * Load the unit response after upload. When `scanCoverageConflicts` is true,
 * mark intersecting same-book recordings (and self) as conflict. Skip when the
 * upload did not change active geometric coverage and did not insert a new
 * contender (e.g. same-shape retry or activeTakeId-only promote). `takeId` is
 * the take this upload wrote or matched, echoed on the response.
 */
export async function finishUploadResponse(
  projectUnitId: number,
  bibleTextId: number,
  shape: VerseAudioCoverageShape,
  options: { scanCoverageConflicts: boolean; takeId: number }
): Promise<Result<VerseAudioWithUrl>> {
  if (options.scanCoverageConflicts) {
    const conflicts = await applyCoverageConflictsAfterUpload(projectUnitId, bibleTextId, shape);
    if (!conflicts.ok) {
      return conflicts;
    }
  }
  return withTakeId(
    await loadUnitResponse(projectUnitId, bibleTextId, shape.granularity),
    options.takeId
  );
}

export async function storeTakeBytes(
  projectUnitId: number,
  bibleTextId: number,
  contentHash: string,
  data: Buffer,
  contentType: string
): Promise<Result<{ storageObjectId: number; key: string }>> {
  const key = audioBlobName(projectUnitId, bibleTextId, contentHash);
  const claim = await storageRepo.claim(audioBucket(), key);
  if (!claim.ok) {
    return claim;
  }

  try {
    await uploadVerseAudio(key, data, contentType);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to upload verse audio object',
      context: { key, contentType, sizeBytes: data.length },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }

  return ok({ storageObjectId: claim.data.id, key });
}

/**
 * `activate: false` on an existing unit: add the take (or match identical
 * bytes) and leave activeTakeId, versionToken, conflictStatus, and coverage
 * untouched. versionToken guards the active selection, so a take that is not
 * selected must not stale the client's base token for its next activating upload.
 */
export async function storeInactiveTake(
  input: UploadRecordingInput,
  recordingId: number,
  shape: VerseAudioCoverageShape,
  contentHash: string,
  durationSeconds: number | null
): Promise<Result<VerseAudioWithUrl>> {
  const duplicate = await repo.findTakeByContentHash(recordingId, contentHash);
  if (!duplicate.ok) {
    return duplicate;
  }
  if (duplicate.data) {
    return withTakeId(
      await loadUnitResponse(input.projectUnitId, input.bibleTextId, shape.granularity),
      duplicate.data.id
    );
  }

  const stored = await storeTakeBytes(
    input.projectUnitId,
    input.bibleTextId,
    contentHash,
    input.data,
    input.contentType
  );
  if (!stored.ok) {
    return stored;
  }

  const take = await repo.insertTake({
    recordingId,
    uploadedBy: input.uploadedBy,
    storageObjectId: stored.data.storageObjectId,
    contentType: input.contentType,
    sizeBytes: input.data.length,
    durationSeconds,
    contentHash,
    ...shape,
  });
  if (!take.ok) {
    return take;
  }

  return withTakeId(
    await loadUnitResponse(input.projectUnitId, input.bibleTextId, shape.granularity),
    take.data.id
  );
}
