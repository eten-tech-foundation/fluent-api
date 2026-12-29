import type { Result } from '@/lib/types';

import { ChapterAssignmentPolicy } from '@/domains/chapter-assignments/chapter-assignments.policy';
import * as chapterAssignmentService from '@/domains/chapter-assignments/chapter-assignments.service';
import { resolveIsProjectMember } from '@/domains/projects/users/project-users.service';
import { getGrantsByUserId } from '@/domains/user-roles/user-roles.service';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  UploadRecordingInput,
  UploadTurnContext,
  VerseAudioCoverageShape,
  VerseAudioRecord,
  VerseAudioTakeRecord,
  VerseAudioWithUrl,
} from './verse-audio.types';
import type { UploadRuleDecision } from './verse-audio.upload-rule';

import { coverageFromActive, rangesEqual } from './verse-audio.coverage';
import * as repo from './verse-audio.repository';
import { shapeFields, shapeFromRecord, shapeFromTake, shapesEqual } from './verse-audio.shapes';
import { VERSE_AUDIO_CONFLICT_STATUS, VERSE_COVERAGE_SHAPE } from './verse-audio.types';
import { decideUpload, UPLOAD_RULE_ACTION, UPLOAD_RULE_CASE } from './verse-audio.upload-rule';
import {
  contentHashOf,
  finishUploadResponse,
  storeInactiveTake,
  storeTakeBytes,
} from './verse-audio.upload-shared';

/**
 * How many times an upload re-reads the recording and decides again after a
 * concurrent write moved it on. Past this the take stays an alternate and the
 * conflict is flagged for the PM, so the audio is never lost.
 */
const MAX_DECISION_ATTEMPTS = 3;

/** One attempt lost a race: read the recording again and decide again. */
const RETRY = Symbol('retry');

interface UploadState {
  input: UploadRecordingInput;
  /** The gate's snapshot, replaced by `refreshTurn` at the start of every attempt. */
  turn: UploadTurnContext;
  shape: VerseAudioCoverageShape;
  contentHash: string;
  durationSeconds: number | null;
  /** Any attempt inserted a new take: it is a new contender for the overlap scan. */
  insertedNewTake: boolean;
}

/**
 * Whether `userId` has the turn on the chapter right now (`ChapterAssignmentPolicy.edit`).
 * When their grants can't be loaded, answers yes: the upload then keeps the primary and
 * flags a conflict for the PM instead of replacing someone's take on a lookup error.
 */
async function userHasTurn(userId: number, turn: UploadTurnContext): Promise<boolean> {
  const [grants, isProjectMember] = await Promise.all([
    getGrantsByUserId(userId),
    resolveIsProjectMember(turn.assignment.projectId, userId),
  ]);
  if (!grants.ok) {
    logger.warn({
      message: "Could not load the primary recorder's grants; treating them as having the turn",
      context: { userId, projectId: turn.assignment.projectId },
    });
    return true;
  }
  return ChapterAssignmentPolicy.edit(
    { id: userId, grants: grants.data },
    turn.assignment,
    isProjectMember,
    turn.stages
  );
}

/**
 * Read the turn again. The gate reads the chapter before the file arrives, and a PM can
 * reassign it or advance its stage while a slow upload is in flight. Deciding with that
 * snapshot would let the former owner replace the new owner's primary as a hand-off.
 * A chapter that is gone or a lookup that fails ends the upload with that error.
 */
async function refreshTurn(state: UploadState): Promise<Result<void>> {
  const { input, turn } = state;
  const assignment = await chapterAssignmentService.getAssignmentForVerse(
    input.projectUnitId,
    input.bibleTextId
  );
  if (!assignment.ok) {
    return assignment;
  }
  const [grants, isProjectMember] = await Promise.all([
    getGrantsByUserId(input.uploadedBy),
    resolveIsProjectMember(assignment.data.projectId, input.uploadedBy),
  ]);
  if (!grants.ok) {
    return grants;
  }
  state.turn = {
    assignment: assignment.data,
    stages: turn.stages,
    uploaderHasTurn: ChapterAssignmentPolicy.edit(
      { id: input.uploadedBy, grants: grants.data },
      assignment.data,
      isProjectMember,
      turn.stages
    ),
  };
  return ok(undefined);
}

function logDecision(
  state: UploadState,
  recordingId: number,
  takeId: number,
  decision: UploadRuleDecision
) {
  logger.info(
    {
      event: 'verse_audio_upload_rule',
      ruleCase: decision.ruleCase,
      action: decision.action,
      flagConflict: decision.flagConflict,
      projectUnitId: state.input.projectUnitId,
      bibleTextId: state.input.bibleTextId,
      recordingId,
      takeId,
      uploadedBy: state.input.uploadedBy,
      uploaderHasTurn: state.turn.uploaderHasTurn,
    },
    'Verse audio upload rule decided'
  );
}

/** First upload for the verse and type: the take becomes primary (case 2), flagged when it isn't the uploader's turn. */
async function createFirstRecording(
  state: UploadState,
  activate: boolean
): Promise<Result<VerseAudioWithUrl> | typeof RETRY> {
  const { input, shape, contentHash, durationSeconds } = state;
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

  const flagConflict = activate && !state.turn.uploaderHasTurn;
  const created = await repo.createFirstRecordingWithTake(
    {
      projectUnitId: input.projectUnitId,
      bibleTextId: input.bibleTextId,
      uploadedBy: input.uploadedBy,
      storageObjectId: stored.data.storageObjectId,
      contentType: input.contentType,
      sizeBytes: input.data.length,
      durationSeconds,
      versionToken: 1,
      conflictStatus: flagConflict
        ? VERSE_AUDIO_CONFLICT_STATUS.CONFLICT
        : VERSE_AUDIO_CONFLICT_STATUS.CLEAN,
      activeTakeId: null,
      ...shape,
    },
    {
      uploadedBy: input.uploadedBy,
      storageObjectId: stored.data.storageObjectId,
      contentType: input.contentType,
      sizeBytes: input.data.length,
      durationSeconds,
      contentHash,
      ...shape,
    },
    { linkActive: activate }
  );
  if (!created.ok) {
    return created;
  }

  // A concurrent first upload created the unit first: our take was added to it,
  // so decide against what the winner left (the next read finds it by hash).
  if (activate && created.data.outcome === 'concurrent') {
    state.insertedNewTake = true;
    return RETRY;
  }

  if (activate) {
    logDecision(state, created.data.record.id, created.data.take.id, {
      action: UPLOAD_RULE_ACTION.PROMOTE,
      flagConflict,
      ruleCase: UPLOAD_RULE_CASE.NO_PRIMARY,
    });
  }
  // A non-activating take is not a contender, so it doesn't scan overlaps.
  return finishUploadResponse(input.projectUnitId, input.bibleTextId, shape, {
    scanCoverageConflicts: activate,
    takeId: created.data.take.id,
  });
}

/** The take matching these bytes, inserting it when the unit doesn't have it yet. */
async function findOrInsertTake(
  state: UploadState,
  unit: VerseAudioRecord
): Promise<Result<{ take: VerseAudioTakeRecord }>> {
  const { input, shape, contentHash, durationSeconds } = state;
  const duplicate = await repo.findTakeByContentHash(unit.id, contentHash);
  if (!duplicate.ok) {
    return duplicate;
  }
  if (duplicate.data) {
    return ok({ take: duplicate.data });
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
  const inserted = await repo.insertTake({
    recordingId: unit.id,
    uploadedBy: input.uploadedBy,
    storageObjectId: stored.data.storageObjectId,
    contentType: input.contentType,
    sizeBytes: input.data.length,
    durationSeconds,
    contentHash,
    ...shape,
  });
  if (!inserted.ok) {
    return inserted;
  }
  state.insertedNewTake = true;
  return ok({ take: inserted.data });
}

/** Make `take` the primary, as a CAS on the token the decision was made against. */
async function promote(
  state: UploadState,
  unit: VerseAudioRecord,
  take: VerseAudioTakeRecord,
  flagConflict: boolean
) {
  const { shape } = state;
  const patch = {
    uploadedBy: take.uploadedBy,
    storageObjectId: take.storageObjectId,
    contentType: take.contentType,
    sizeBytes: take.sizeBytes,
    durationSeconds: take.durationSeconds,
    versionToken: unit.versionToken + 1,
    activeTakeId: take.id,
    ...shape,
    ...(flagConflict ? { conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.CONFLICT } : {}),
  };
  // Re-sent bytes with new bounds: the take's coverage changes with the recording.
  if (!shapesEqual(shapeFromTake(take), shape)) {
    return repo.updateTakeCoverageAndRecordingIfVersion(
      take.id,
      unit.id,
      unit.versionToken,
      shape,
      patch
    );
  }
  return repo.updateRecordingStateIfVersion(unit.id, unit.versionToken, patch);
}

async function decideAndApply(
  state: UploadState,
  unit: VerseAudioRecord
): Promise<Result<VerseAudioWithUrl> | typeof RETRY> {
  const { input, turn, shape } = state;
  const found = await findOrInsertTake(state, unit);
  if (!found.ok) {
    return found;
  }
  const { take } = found.data;

  const decision = await decideUpload({
    takeId: take.id,
    takeGranularity: shape.granularity,
    uploaderId: input.uploadedBy,
    uploaderHasTurn: turn.uploaderHasTurn,
    recording: unit,
    primaryUploaderHasTurn: () => userHasTurn(unit.uploadedBy, turn),
  });

  let activeGeometryChanged = false;
  if (decision.action === UPLOAD_RULE_ACTION.PROMOTE) {
    const promoted = await promote(state, unit, take, decision.flagConflict);
    if (!promoted.ok) {
      return promoted;
    }
    if (!promoted.data.applied) {
      return RETRY;
    }
    activeGeometryChanged = !rangesEqual(
      coverageFromActive(shapeFromRecord(unit), unit.chapterNumber, unit.verseNumber),
      coverageFromActive(shape, unit.chapterNumber, unit.verseNumber)
    );
  } else if (decision.flagConflict) {
    const flagged = await repo.flagConflictKeepingActive(unit.id, {
      expectedVersionToken: unit.versionToken,
    });
    if (!flagged.ok) {
      return flagged;
    }
    if (!flagged.data.applied) {
      return RETRY;
    }
  }

  if (decision.action === UPLOAD_RULE_ACTION.KEEP && !shapesEqual(shapeFromRecord(unit), shape)) {
    logger.warn({
      message: 'Upload of the active take with different bounds; the bounds were not changed',
      context: { recordingId: unit.id, takeId: take.id, uploadedBy: input.uploadedBy },
    });
  }

  // Same bytes as an alternate that is already stored, sent with other bounds: nothing is rewritten.
  if (
    decision.action === UPLOAD_RULE_ACTION.ALTERNATE &&
    !shapesEqual(shapeFromTake(take), shape)
  ) {
    logger.warn({
      message: 'Upload of an alternate take with different bounds; the bounds were not changed',
      context: { recordingId: unit.id, takeId: take.id, uploadedBy: input.uploadedBy },
    });
  }

  logDecision(state, unit.id, take.id, decision);
  // An alternate in a passage the PM resolved changes nothing the PM adjudicated, and the scan
  // uses the bounds that were sent, not the primary's: it would flag a neighbouring passage.
  const alternateOnResolved =
    decision.action === UPLOAD_RULE_ACTION.ALTERNATE &&
    unit.conflictStatus === VERSE_AUDIO_CONFLICT_STATUS.RESOLVED;
  return finishUploadResponse(input.projectUnitId, input.bibleTextId, shape, {
    scanCoverageConflicts: (state.insertedNewTake && !alternateOnResolved) || activeGeometryChanged,
    takeId: take.id,
  });
}

/** Every attempt lost a race: keep the stored take as an alternate and flag it for the PM. */
async function settleAfterRetries(state: UploadState): Promise<Result<VerseAudioWithUrl>> {
  const { input, shape, contentHash } = state;
  const unit = await repo.get(input.projectUnitId, input.bibleTextId, shape.granularity);
  if (!unit.ok) {
    return unit;
  }
  const take = await repo.findTakeByContentHash(unit.data.id, contentHash);
  if (!take.ok) {
    return take;
  }
  if (!take.data) {
    // The take was deleted under us: the client retries against the current state.
    return err(ErrorCode.VERSE_AUDIO_VERSION_CONFLICT);
  }

  logger.warn({
    message: 'Upload rule lost every race; storing the take as an alternate with a conflict',
    context: { recordingId: unit.data.id, takeId: take.data.id, attempts: MAX_DECISION_ATTEMPTS },
  });
  const alreadySettled = unit.data.conflictStatus === VERSE_AUDIO_CONFLICT_STATUS.RESOLVED;
  if (unit.data.activeTakeId !== take.data.id && !alreadySettled) {
    const flagged = await repo.flagConflictKeepingActive(unit.data.id, {
      expectedVersionToken: unit.data.versionToken,
    });
    if (!flagged.ok) {
      return flagged;
    }
    if (!flagged.data.applied) {
      // The recording moved on after the read (a resolve, or another upload): the client sends
      // the same bytes again and the rule decides against the current state.
      logger.warn({
        message: 'Upload rule could not flag the conflict: the recording changed after it was read',
        context: {
          recordingId: unit.data.id,
          takeId: take.data.id,
          readVersionToken: unit.data.versionToken,
        },
      });
      return err(ErrorCode.VERSE_AUDIO_VERSION_CONFLICT);
    }
  }
  // Same rule as in decideAndApply: an alternate in a resolved passage is not scanned.
  const alternateOnResolved = alreadySettled && unit.data.activeTakeId !== take.data.id;
  return finishUploadResponse(input.projectUnitId, input.bibleTextId, shape, {
    scanCoverageConflicts: state.insertedNewTake && !alternateOnResolved,
    takeId: take.data.id,
  });
}

/**
 * Upload under the turn rule (#552; web, and mobile sending `mobileV2`): every take from someone allowed to
 * upload is stored, and `decideUpload` picks the primary and the conflict from
 * the turn and what the API already stores. `baseVersionToken` takes no part;
 * the token only guards against concurrent writes, which re-read and decide again.
 */
export async function uploadByTurn(
  input: UploadRecordingInput,
  turn: UploadTurnContext
): Promise<Result<VerseAudioWithUrl>> {
  const state: UploadState = {
    input,
    turn,
    shape: shapeFields(input.shape ?? VERSE_COVERAGE_SHAPE),
    contentHash: contentHashOf(input.data),
    durationSeconds: input.durationSeconds ?? null,
    insertedNewTake: false,
  };
  const activate = input.activate ?? true;

  for (let attempt = 1; attempt <= MAX_DECISION_ATTEMPTS; attempt++) {
    // Only an activating take is decided by the turn: a non-selected one is always an alternate.
    if (activate) {
      const fresh = await refreshTurn(state);
      if (!fresh.ok) {
        return fresh;
      }
    }
    const existing = await repo.get(
      input.projectUnitId,
      input.bibleTextId,
      state.shape.granularity
    );
    if (!existing.ok && existing.error.code !== ErrorCode.VERSE_AUDIO_NOT_FOUND) {
      return existing;
    }

    let outcome: Result<VerseAudioWithUrl> | typeof RETRY;
    if (!existing.ok) {
      outcome = await createFirstRecording(state, activate);
    } else if (!activate) {
      return storeInactiveTake(
        input,
        existing.data.id,
        state.shape,
        state.contentHash,
        state.durationSeconds
      );
    } else {
      outcome = await decideAndApply(state, existing.data);
    }

    if (outcome !== RETRY) {
      return outcome;
    }
  }

  return settleAfterRetries(state);
}
