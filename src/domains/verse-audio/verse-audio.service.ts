import type { DbTransaction, Result } from '@/lib/types';

import { runInTransaction } from '@/db/transaction';
import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import env from '@/env';
import { deleteVerseAudio } from '@/lib/audio-storage';
import { logger } from '@/lib/logger';
import { PERMISSIONS } from '@/lib/permissions';
import { authorize } from '@/lib/services/permissions/authorize';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  DeleteTakeInput,
  ResolveConflictInput,
  VerseAudioGranularity,
  VerseAudioRecord,
  VerseAudioTakeRecord,
  VerseAudioWithUrl,
} from './verse-audio.types';

import * as storageRepo from './storage-objects.repository';
import * as takesRepo from './verse-audio-takes.repository';
import { findRecording } from './verse-audio.lookup';
import * as repo from './verse-audio.repository';
import { buildRecordingResponses, loadUnitResponse } from './verse-audio.responses';
import { shapeFromTake } from './verse-audio.shapes';
import { VERSE_AUDIO_CONFLICT_STATUS } from './verse-audio.types';

export { reclaimOrphanedStorageObjects } from './verse-audio.reclaim.service';
export { uploadRecording } from './verse-audio.upload.service';

/**
 * A verse and a pericope that start on the same verse are two recordings (#554).
 * `granularity` picks one; without it the answer is the verse recording, or the
 * pericope one when the verse has none (what clients that only know the verse expect).
 */
export async function getRecording(
  projectUnitId: number,
  bibleTextId: number,
  granularity?: VerseAudioGranularity
): Promise<Result<VerseAudioWithUrl>> {
  return loadUnitResponse(projectUnitId, bibleTextId, granularity);
}

/**
 * The recording and the take a request names. A take always lives in the recording of its
 * own type, so its `granularity` picks the row when the verse has both. A recording that
 * isn't found wins over a take that isn't found, as the callers always answered; a database
 * error reading the take wins over both.
 */
async function findRecordingAndTake(
  projectUnitId: number,
  bibleTextId: number,
  takeId: number
): Promise<Result<{ recording: VerseAudioRecord; take: VerseAudioTakeRecord }>> {
  const take = await takesRepo.getTakeById(takeId);
  // A missing take yields no type and falls back to the verse (the older identity). Any other
  // failure is returned: guessing a type on a database error could hand back the other row.
  if (!take.ok && take.error.code !== ErrorCode.VERSE_AUDIO_TAKE_NOT_FOUND) {
    return take;
  }
  const recording = await findRecording(
    projectUnitId,
    bibleTextId,
    take.ok ? take.data.granularity : undefined
  );
  if (!recording.ok) {
    return recording;
  }
  if (!take.ok) {
    return take;
  }
  if (take.data.recordingId !== recording.data.id) {
    return err(ErrorCode.VERSE_AUDIO_TAKE_NOT_FOUND);
  }
  return ok({ recording: recording.data, take: take.data });
}

/**
 * Lightweight reload for 409 retry hints — no presigns or take hydration. When the type has to
 * be read from a take and that read fails, the error is returned and the caller omits the
 * token: the other recording's token would send the client retrying against the wrong row.
 */
export async function getCurrentVersionToken(
  projectUnitId: number,
  bibleTextId: number,
  granularity?: VerseAudioGranularity,
  takeId?: number
): Promise<Result<number>> {
  let type = granularity;
  if (type === undefined && takeId !== undefined) {
    const take = await takesRepo.getTakeById(takeId);
    if (!take.ok && take.error.code !== ErrorCode.VERSE_AUDIO_TAKE_NOT_FOUND) {
      return take;
    }
    type = take.ok ? take.data.granularity : undefined;
  }
  const recording = await findRecording(projectUnitId, bibleTextId, type);
  if (!recording.ok) {
    return recording;
  }
  return ok(recording.data.versionToken);
}

export async function listChapterRecordings(
  projectUnitId: number,
  bibleId: number,
  bookId: number,
  chapterNumber: number
): Promise<Result<{ items: VerseAudioWithUrl[]; hasConflict: boolean }>> {
  const result = await repo.listByChapter(projectUnitId, bibleId, bookId, chapterNumber);
  if (!result.ok) {
    return result;
  }

  const takes = await takesRepo.listTakesByRecordingIds(result.data.map((r) => r.id));
  if (!takes.ok) {
    return takes;
  }

  const takesByRecording = new Map<number, VerseAudioTakeRecord[]>();
  for (const take of takes.data) {
    const list = takesByRecording.get(take.recordingId) ?? [];
    list.push(take);
    takesByRecording.set(take.recordingId, list);
  }

  const items = await buildRecordingResponses(
    result.data.map((record) => ({
      record,
      takes: takesByRecording.get(record.id) ?? [],
    }))
  );

  const hasConflict = items.some(
    (item) => item.conflictStatus === VERSE_AUDIO_CONFLICT_STATUS.CONFLICT
  );

  return ok({ items, hasConflict });
}

export async function resolveConflict(
  input: ResolveConflictInput
): Promise<Result<VerseAudioWithUrl>> {
  const found = await findRecordingAndTake(input.projectUnitId, input.bibleTextId, input.takeId);
  if (!found.ok) {
    return found;
  }
  const { recording, take } = found.data;

  // Reject resolve on units that are not actively conflicted. Allowing it would
  // silently stamp 'resolved' on a clean or already-resolved unit, which makes
  // clients show "conflict resolved" when no conflict ever existed (or was
  // already settled). The caller should reload and check conflictStatus first.
  if (recording.conflictStatus !== VERSE_AUDIO_CONFLICT_STATUS.CONFLICT) {
    return err(ErrorCode.VERSE_AUDIO_NOT_IN_CONFLICT);
  }

  // The recording and the chapter's claim flags settle together: a phone must never see
  // the passage resolved while the chapter still warns about a conflict that is gone.
  const settled = await runInTransaction(async (tx) => {
    const updated = await repo.updateRecordingStateIfVersion(
      recording.id,
      recording.versionToken,
      {
        uploadedBy: take.uploadedBy,
        storageObjectId: take.storageObjectId,
        contentType: take.contentType,
        sizeBytes: take.sizeBytes,
        durationSeconds: take.durationSeconds,
        activeTakeId: take.id,
        conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.RESOLVED,
        versionToken: recording.versionToken + 1,
        ...shapeFromTake(take),
      },
      { tx }
    );
    if (!updated.ok) {
      return updated;
    }
    if (!updated.data.applied) {
      // Concurrent upload advanced the token — client should reload and retry.
      return err(ErrorCode.VERSE_AUDIO_VERSION_CONFLICT);
    }

    return chapterAssignmentService.clearClaimConflictWhenResolved(
      input.projectUnitId,
      input.bibleTextId,
      tx
    );
  });
  if (!settled.ok) {
    return settled;
  }

  return loadUnitResponse(input.projectUnitId, input.bibleTextId, recording.granularity);
}

async function deleteTakeObject(
  projectUnitId: number,
  bibleTextId: number,
  storageObjectId: number,
  contentHash: string
): Promise<void> {
  // Lock + recheck references before deleting bytes. An activate=false upload can
  // claim this storage row between take-row delete and bucket delete; without the
  // lock we would wipe that new take's object. Grace matches the reclaim sweep so
  // a revived claim (createdAt refreshed) is skipped until AUDIO_RECLAIM_GRACE_MS.
  // deleteObject must reject to roll the reclaim txn back — do not swallow errors.
  const reclaimed = await storageRepo.reclaimOrphanIfUnreferenced(
    storageObjectId,
    env.AUDIO_RECLAIM_GRACE_MS,
    async (object) => {
      await deleteVerseAudio(object.key);
    }
  );
  if (!reclaimed.ok) {
    logger.error({
      cause: reclaimed.error,
      message: 'Verse audio storage reclaim failed; left for the reclaim sweep',
      context: { storageObjectId, projectUnitId, bibleTextId, contentHash },
    });
  }
  // ok(true): bytes+row removed. ok(false): still referenced, too young, or already
  // gone — either way do not delete unlocked; the sweep handles true orphans.
}

/** Deletes one recording: `granularity`, or the one `getRecording` would answer without it. */
export async function deleteRecording(
  projectUnitId: number,
  bibleTextId: number,
  granularity?: VerseAudioGranularity
): Promise<Result<void>> {
  const existing = await findRecording(projectUnitId, bibleTextId, granularity);
  if (!existing.ok) {
    return existing;
  }

  const takes = await takesRepo.listTakesForRecording(existing.data.id);
  if (!takes.ok) {
    return takes;
  }

  // Row first (cascades takes), bytes second. If the row write fails nothing has
  // been destroyed and the caller can retry; if an object delete then fails, the
  // storage row is an orphan and the sweep collects it.
  // #553: deleting a passage that was in conflict ends that conflict, so the chapter is
  // settled in the same transaction as a resolve would. A passage that was not in conflict
  // leaves the claim flags alone: they may belong to a claim race with no passage involved.
  const removed = await runInTransaction(async (tx) => {
    const deleted = await repo.remove(projectUnitId, bibleTextId, existing.data.granularity, tx);
    if (!deleted.ok) {
      return deleted;
    }
    if (deleted.data.conflictStatus !== VERSE_AUDIO_CONFLICT_STATUS.CONFLICT) {
      return ok(undefined);
    }
    return chapterAssignmentService.clearClaimConflictWhenResolved(projectUnitId, bibleTextId, tx);
  });
  if (!removed.ok) {
    return removed;
  }

  for (const take of takes.data) {
    if (take.storageObjectId === null) {
      continue;
    }
    await deleteTakeObject(projectUnitId, bibleTextId, take.storageObjectId, take.contentHash);
  }

  return ok(undefined);
}

function newestTake(takes: VerseAudioTakeRecord[]): VerseAudioTakeRecord | null {
  if (takes.length === 0) {
    return null;
  }
  return [...takes].sort((a, b) => {
    const byCreated = b.createdAt.getTime() - a.createdAt.getTime();
    if (byCreated !== 0) {
      return byCreated;
    }
    return b.id - a.id;
  })[0]!;
}

/** A recording left in conflict with no take goes back to clean, and its chapter is settled. */
async function settleConflictWithoutTakes(
  recording: { recordingId: number; versionToken: number },
  target: { projectUnitId: number; bibleTextId: number },
  tx: DbTransaction
): Promise<Result<void>> {
  const cleared = await takesRepo.clearConflictWithoutTakes(
    recording.recordingId,
    recording.versionToken,
    tx
  );
  if (!cleared.ok) {
    return cleared;
  }
  if (!cleared.data.applied) {
    return err(ErrorCode.VERSE_AUDIO_VERSION_CONFLICT);
  }
  return chapterAssignmentService.clearClaimConflictWhenResolved(
    target.projectUnitId,
    target.bibleTextId,
    tx
  );
}

/**
 * Deletes a single take. Allowed for the take's uploader or a holder of
 * `content:assign` at the project scope; anyone else gets FORBIDDEN. Deleting
 * the active take promotes the newest remaining take (or clears it) via CAS on
 * versionToken. Optional `baseVersionToken` is required for versioned clients
 * when the take is active; absent is the legacy snapshot-under-lock path.
 */
export async function deleteTake(input: DeleteTakeInput): Promise<Result<VerseAudioWithUrl>> {
  const found = await findRecordingAndTake(input.projectUnitId, input.bibleTextId, input.takeId);
  if (!found.ok) {
    return found;
  }
  const { recording, take } = found.data;

  const isOwner = take.uploadedBy === input.actor.id;
  if (!isOwner && !authorize(input.actor, PERMISSIONS.CONTENT_ASSIGN, input.scope)) {
    return err(ErrorCode.FORBIDDEN);
  }

  // Row first, bytes second (same order as deleteRecording): a failed object
  // delete leaves an orphan for the reclaim sweep rather than a dangling take.
  const deleted = await runInTransaction(async (tx) => {
    const locked = await takesRepo.lockRecording(recording.id, tx);
    if (!locked.ok) {
      return locked;
    }

    const wasActive = locked.data.activeTakeId === input.takeId;
    if (wasActive && input.baseVersionToken !== undefined) {
      if (input.baseVersionToken !== locked.data.versionToken) {
        return err(ErrorCode.VERSE_AUDIO_VERSION_CONFLICT);
      }
    }

    const removed = await takesRepo.deleteTake(recording.id, input.takeId, tx);
    if (!removed.ok) {
      return removed;
    }

    const remaining = await takesRepo.listTakesForRecording(recording.id, tx);
    if (!remaining.ok) {
      return remaining;
    }

    // Legacy omitted-token path snapshots under the lock; versioned clients
    // already matched above. Either way the promote/clear UPDATE is a CAS.
    let versionToken = locked.data.versionToken;
    if (wasActive) {
      const expectedVersion = input.baseVersionToken ?? locked.data.versionToken;
      const promoted = newestTake(remaining.data);
      const set = await takesRepo.setActiveTake(recording.id, promoted, expectedVersion, tx);
      if (!set.ok) {
        return set;
      }
      if (!set.data.applied) {
        return err(ErrorCode.VERSE_AUDIO_VERSION_CONFLICT);
      }
      versionToken = expectedVersion + 1;
    }

    // #553: a passage in conflict with no take left has nothing for the PM to resolve, and
    // the PM cannot delete it or upload in Draft or Peer Check, so the chapter would stay
    // locked. The conflict ends with its last take.
    if (
      remaining.data.length === 0 &&
      locked.data.conflictStatus === VERSE_AUDIO_CONFLICT_STATUS.CONFLICT
    ) {
      const settled = await settleConflictWithoutTakes(
        { recordingId: recording.id, versionToken },
        input,
        tx
      );
      if (!settled.ok) {
        return settled;
      }
    }

    return ok(removed.data);
  });
  if (!deleted.ok) {
    return deleted;
  }

  if (deleted.data.storageObjectId !== null) {
    await deleteTakeObject(
      input.projectUnitId,
      input.bibleTextId,
      deleted.data.storageObjectId,
      deleted.data.contentHash
    );
  }

  return loadUnitResponse(input.projectUnitId, input.bibleTextId, recording.granularity);
}
