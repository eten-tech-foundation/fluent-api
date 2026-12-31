import { describe, expect, it, vi } from 'vitest';

import type { VerseAudioConflictStatus } from './verse-audio.types';
import type { UploadRuleInput } from './verse-audio.upload-rule';

import { VERSE_AUDIO_CONFLICT_STATUS, VERSE_AUDIO_GRANULARITY } from './verse-audio.types';
import { decideUpload, UPLOAD_RULE_ACTION, UPLOAD_RULE_CASE } from './verse-audio.upload-rule';

const MARIA = 7;
const JOAO = 8;

function ruleInput(overrides: {
  takeId?: number;
  uploaderId?: number;
  uploaderHasTurn?: boolean;
  activeTakeId?: number | null;
  primaryBy?: number;
  pericopePrimary?: boolean;
  pericopeTake?: boolean;
  conflictStatus?: VerseAudioConflictStatus;
  primaryUploaderHasTurn?: boolean;
}): UploadRuleInput {
  return {
    takeId: overrides.takeId ?? 20,
    takeGranularity: overrides.pericopeTake
      ? VERSE_AUDIO_GRANULARITY.PERICOPE
      : VERSE_AUDIO_GRANULARITY.VERSE,
    uploaderId: overrides.uploaderId ?? MARIA,
    uploaderHasTurn: overrides.uploaderHasTurn ?? true,
    recording: {
      activeTakeId: overrides.activeTakeId === undefined ? 10 : overrides.activeTakeId,
      uploadedBy: overrides.primaryBy ?? MARIA,
      granularity: overrides.pericopePrimary
        ? VERSE_AUDIO_GRANULARITY.PERICOPE
        : VERSE_AUDIO_GRANULARITY.VERSE,
      conflictStatus: overrides.conflictStatus ?? VERSE_AUDIO_CONFLICT_STATUS.CLEAN,
    },
    primaryUploaderHasTurn: vi.fn(async () => overrides.primaryUploaderHasTurn ?? false),
  };
}

describe('decideUpload', () => {
  it('keeps everything when the bytes are already the primary (S8)', async () => {
    const result = await decideUpload(ruleInput({ takeId: 10, uploaderHasTurn: false }));

    expect(result).toEqual({
      action: UPLOAD_RULE_ACTION.KEEP,
      flagConflict: false,
      ruleCase: UPLOAD_RULE_CASE.SAME_AUDIO,
    });
  });

  describe('no primary of the same type', () => {
    it('makes the uploader with the turn the primary, with no conflict', async () => {
      const result = await decideUpload(ruleInput({ activeTakeId: null }));

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.PROMOTE,
        flagConflict: false,
        ruleCase: UPLOAD_RULE_CASE.NO_PRIMARY,
      });
    });

    it('makes the only take from someone without the turn the primary, with a conflict (S3, S5)', async () => {
      const result = await decideUpload(
        ruleInput({ activeTakeId: null, uploaderId: JOAO, uploaderHasTurn: false })
      );

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.PROMOTE,
        flagConflict: true,
        ruleCase: UPLOAD_RULE_CASE.NO_PRIMARY,
      });
    });

    it('does not count a primary of the other type', async () => {
      const result = await decideUpload(
        ruleInput({ pericopePrimary: true, uploaderId: JOAO, uploaderHasTurn: false })
      );

      expect(result.ruleCase).toBe(UPLOAD_RULE_CASE.NO_PRIMARY);
      expect(result.action).toBe(UPLOAD_RULE_ACTION.PROMOTE);
    });
  });

  describe('uploader without the turn', () => {
    it('stores the loser as an alternate, with a conflict (S2)', async () => {
      const result = await decideUpload(ruleInput({ uploaderId: JOAO, uploaderHasTurn: false }));

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.ALTERNATE,
        flagConflict: true,
        ruleCase: UPLOAD_RULE_CASE.NO_TURN,
      });
    });

    it('stores an alternate with no conflict once the PM resolved the passage', async () => {
      const result = await decideUpload(
        ruleInput({
          uploaderId: JOAO,
          uploaderHasTurn: false,
          conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.RESOLVED,
        })
      );

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.ALTERNATE,
        flagConflict: false,
        ruleCase: UPLOAD_RULE_CASE.NO_TURN,
      });
    });
  });

  describe('uploader with the turn and their own primary', () => {
    it.each([
      VERSE_AUDIO_CONFLICT_STATUS.CLEAN,
      VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
      VERSE_AUDIO_CONFLICT_STATUS.RESOLVED,
    ])('promotes the new take without touching a %s status (S1, S7)', async (conflictStatus) => {
      const result = await decideUpload(ruleInput({ conflictStatus }));

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.PROMOTE,
        flagConflict: false,
        ruleCase: UPLOAD_RULE_CASE.OWN_PRIMARY,
      });
    });
  });

  describe("uploader with the turn and someone else's primary", () => {
    it('stores an alternate while a conflict is open (S5, owner records during the conflict)', async () => {
      const input = ruleInput({
        primaryBy: JOAO,
        conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
      });

      const result = await decideUpload(input);

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.ALTERNATE,
        flagConflict: false,
        ruleCase: UPLOAD_RULE_CASE.OPEN_CONFLICT,
      });
      expect(input.primaryUploaderHasTurn).not.toHaveBeenCalled();
    });

    it("keeps the PM's pick once the passage is resolved", async () => {
      const result = await decideUpload(
        ruleInput({ primaryBy: JOAO, conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.RESOLVED })
      );

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.ALTERNATE,
        flagConflict: false,
        ruleCase: UPLOAD_RULE_CASE.RESOLVED,
      });
    });

    it('flags a conflict when the other recorder also has the turn (S9, second reviewer)', async () => {
      const result = await decideUpload(
        ruleInput({ primaryBy: JOAO, primaryUploaderHasTurn: true })
      );

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.ALTERNATE,
        flagConflict: true,
        ruleCase: UPLOAD_RULE_CASE.DISPUTED_TURN,
      });
    });

    it('hands the primary over when the other recorder no longer has the turn (S9 first reviewer, reassignment)', async () => {
      const result = await decideUpload(
        ruleInput({ primaryBy: JOAO, primaryUploaderHasTurn: false })
      );

      expect(result).toEqual({
        action: UPLOAD_RULE_ACTION.PROMOTE,
        flagConflict: false,
        ruleCase: UPLOAD_RULE_CASE.HAND_OFF,
      });
    });
  });
});
