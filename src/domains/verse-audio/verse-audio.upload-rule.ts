import type { VerseAudioConflictStatus, VerseAudioGranularity } from './verse-audio.types';

import { VERSE_AUDIO_CONFLICT_STATUS } from './verse-audio.types';

/**
 * Which case of the upload rule (#552) decided. Logged with every decision so a
 * surprising primary can be traced back to the case that picked it.
 */
export const UPLOAD_RULE_CASE = {
  /** 1. The bytes are already the primary. */
  SAME_AUDIO: 'same_audio',
  /** 2. No primary of the same type: the take becomes primary. */
  NO_PRIMARY: 'no_primary',
  /** 3. The uploader doesn't have the turn. */
  NO_TURN: 'no_turn',
  /** 4. The uploader has the turn and recorded the primary. */
  OWN_PRIMARY: 'own_primary',
  /** 5. The uploader has the turn and someone else recorded the primary. */
  OPEN_CONFLICT: 'open_conflict',
  RESOLVED: 'resolved',
  DISPUTED_TURN: 'disputed_turn',
  HAND_OFF: 'hand_off',
} as const;

export type UploadRuleCase = (typeof UPLOAD_RULE_CASE)[keyof typeof UPLOAD_RULE_CASE];

export const UPLOAD_RULE_ACTION = {
  /** Nothing changes. */
  KEEP: 'keep',
  /** The take becomes the primary (`activeTakeId`). */
  PROMOTE: 'promote',
  /** The take stays stored as an alternate; the primary doesn't change. */
  ALTERNATE: 'alternate',
} as const;

export type UploadRuleAction = (typeof UPLOAD_RULE_ACTION)[keyof typeof UPLOAD_RULE_ACTION];

export interface UploadRuleDecision {
  action: UploadRuleAction;
  /** Set `conflictStatus` to `conflict`. Never clears a conflict: only resolve does. */
  flagConflict: boolean;
  ruleCase: UploadRuleCase;
}

export interface UploadRuleInput {
  /** The take this upload wrote or matched. */
  takeId: number;
  takeGranularity: VerseAudioGranularity;
  uploaderId: number;
  /** `ChapterAssignmentPolicy.edit` for the uploader, right now. */
  uploaderHasTurn: boolean;
  recording: {
    activeTakeId: number | null;
    /** Mirrors the active take: who recorded the primary, and its type. */
    uploadedBy: number;
    granularity: VerseAudioGranularity;
    conflictStatus: VerseAudioConflictStatus;
  };
  /**
   * Whether whoever recorded the primary also has the turn right now. Only case 5
   * asks, so the caller can load that user's grants lazily.
   */
  primaryUploaderHasTurn: () => Promise<boolean>;
}

function decision(
  action: UploadRuleAction,
  flagConflict: boolean,
  ruleCase: UploadRuleCase
): UploadRuleDecision {
  return { action, flagConflict, ruleCase };
}

/**
 * The upload rule (#552): the API decides the primary and the conflict from what
 * it already stores. The client's `baseVersionToken` takes no part. The first case
 * that applies wins.
 *
 * 1. The same audio as the primary: nothing changes.
 * 2. No primary of the same type: the take becomes primary, with a conflict when
 *    it isn't the uploader's turn.
 * 3. Not the uploader's turn: alternate, with a conflict, unless the PM already
 *    resolved the passage.
 * 4. The uploader's turn, and the primary is theirs: the take becomes primary. An
 *    open conflict stays open.
 * 5. The uploader's turn, and the primary is someone else's: alternate while a
 *    conflict is open, alternate with no conflict once the PM resolved, alternate
 *    with a conflict when that person also has the turn, otherwise the take becomes
 *    primary (a normal hand-off of work).
 */
export async function decideUpload(input: UploadRuleInput): Promise<UploadRuleDecision> {
  const { recording } = input;
  const { ALTERNATE, KEEP, PROMOTE } = UPLOAD_RULE_ACTION;

  if (recording.activeTakeId === input.takeId) {
    return decision(KEEP, false, UPLOAD_RULE_CASE.SAME_AUDIO);
  }

  // A recording holds one type since #554, so this is the same check as "has a primary". The
  // type stays as a guard: during a deploy the old app, still serving after migration 0044 ran,
  // can attach a take of the other type to a recording.
  const hasPrimaryOfSameType =
    recording.activeTakeId != null && recording.granularity === input.takeGranularity;
  if (!hasPrimaryOfSameType) {
    return decision(PROMOTE, !input.uploaderHasTurn, UPLOAD_RULE_CASE.NO_PRIMARY);
  }

  const resolved = recording.conflictStatus === VERSE_AUDIO_CONFLICT_STATUS.RESOLVED;

  if (!input.uploaderHasTurn) {
    return decision(ALTERNATE, !resolved, UPLOAD_RULE_CASE.NO_TURN);
  }

  if (recording.uploadedBy === input.uploaderId) {
    return decision(PROMOTE, false, UPLOAD_RULE_CASE.OWN_PRIMARY);
  }

  if (recording.conflictStatus === VERSE_AUDIO_CONFLICT_STATUS.CONFLICT) {
    return decision(ALTERNATE, false, UPLOAD_RULE_CASE.OPEN_CONFLICT);
  }
  if (resolved) {
    return decision(ALTERNATE, false, UPLOAD_RULE_CASE.RESOLVED);
  }
  if (await input.primaryUploaderHasTurn()) {
    return decision(ALTERNATE, true, UPLOAD_RULE_CASE.DISPUTED_TURN);
  }
  return decision(PROMOTE, false, UPLOAD_RULE_CASE.HAND_OFF);
}
