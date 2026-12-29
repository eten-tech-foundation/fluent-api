import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';

import type { DbTransaction, Result } from '@/lib/types';

import { db } from '@/db';
import { bible_texts, verse_audio_recordings, verse_audio_takes } from '@/db/schema';
import { hasPostgresErrorCode } from '@/lib/db-errors';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type { RecordingStatePatch } from './verse-audio.coverage-writes';
import type {
  InsertTakeInput,
  UpsertVerseAudioInput,
  VerseAudioConflictStatus,
  VerseAudioGranularity,
  VerseAudioRecord,
  VerseAudioTakeRecord,
} from './verse-audio.types';

import { takeSelection } from './verse-audio-takes.repository';
import { recordSelection } from './verse-audio.coverage-writes';
import { mapForeignKeyViolation } from './verse-audio.errors';
import { VERSE_AUDIO_CONFLICT_STATUS } from './verse-audio.types';

export { findTakeByContentHash, insertTake } from './verse-audio-takes.repository';
export {
  flagConflictKeepingActive,
  markIntersectingCoverageConflicts,
  updateTakeCoverageAndRecordingIfVersion,
} from './verse-audio.coverage-writes';
export type { RecordingStatePatch } from './verse-audio.coverage-writes';

interface BibleTextAnchor {
  id: number;
  bookId: number;
  chapterNumber: number;
  verseNumber: number;
}

/**
 * One recording per verse and type (#554). With `granularity` it is exactly that row.
 * Without it (the older identity: just the verse) it is the verse row, or the pericope
 * row when the verse has none.
 */
export async function get(
  projectUnitId: number,
  bibleTextId: number,
  granularity?: VerseAudioGranularity,
  tx?: DbTransaction
): Promise<Result<VerseAudioRecord>> {
  try {
    const [recording] = await (tx ?? db)
      .select(recordSelection)
      .from(verse_audio_recordings)
      .innerJoin(bible_texts, eq(verse_audio_recordings.bibleTextId, bible_texts.id))
      .where(
        and(
          eq(verse_audio_recordings.projectUnitId, projectUnitId),
          eq(verse_audio_recordings.bibleTextId, bibleTextId),
          granularity ? eq(verse_audio_recordings.granularity, granularity) : undefined
        )
      )
      // The enum is declared verse first, so the verse row wins when both exist.
      .orderBy(asc(verse_audio_recordings.granularity))
      .limit(1);

    if (!recording) {
      return err(ErrorCode.VERSE_AUDIO_NOT_FOUND);
    }

    return ok(recording as VerseAudioRecord);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to get verse audio recording',
      context: { projectUnitId, bibleTextId, granularity },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * List verse-audio recordings for one chapter.
 *
 * Invariant (#295): `bible_id` is part of the chapter key. Filter by
 * bible as well as book/chapter so recordings from another bible on
 * the same book/chapter stay out of this listing.
 */
export async function listByChapter(
  projectUnitId: number,
  bibleId: number,
  bookId: number,
  chapterNumber: number
): Promise<Result<VerseAudioRecord[]>> {
  try {
    const recordings = await db
      .select(recordSelection)
      .from(verse_audio_recordings)
      .innerJoin(bible_texts, eq(verse_audio_recordings.bibleTextId, bible_texts.id))
      .where(
        and(
          eq(verse_audio_recordings.projectUnitId, projectUnitId),
          // #295 — bible_id is required; do not drop this predicate
          eq(bible_texts.bibleId, bibleId),
          eq(bible_texts.bookId, bookId),
          eq(bible_texts.chapterNumber, chapterNumber)
        )
      )
      .orderBy(asc(bible_texts.verseNumber));

    return ok(recordings as VerseAudioRecord[]);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to list verse audio recordings',
      context: { projectUnitId, bibleId, bookId, chapterNumber },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/** Loads book/chapter/verse for range-upload anchor validation. */
export async function getBibleTextById(bibleTextId: number): Promise<Result<BibleTextAnchor>> {
  try {
    const [row] = await db
      .select({
        id: bible_texts.id,
        bookId: bible_texts.bookId,
        chapterNumber: bible_texts.chapterNumber,
        verseNumber: bible_texts.verseNumber,
      })
      .from(bible_texts)
      .where(eq(bible_texts.id, bibleTextId))
      .limit(1);

    if (!row) {
      return err(ErrorCode.INVALID_REFERENCE);
    }

    return ok(row);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to load bible text for verse audio',
      context: { bibleTextId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export type FirstRecordingOutcome = 'created' | 'concurrent' | 'link-conflict';

/**
 * First-upload path as one transaction: insert recording + take + optional
 * active-take link. Prevents a GET between those writes from returning
 * `takes: []` while `downloadUrl` still resolves via `storageObjectId`.
 *
 * `linkActive: false` stores the take without selecting it: the recording keeps
 * `activeTakeId: null` and `versionToken: 1`, and a concurrent winner is not
 * marked conflicted.
 */
export async function createFirstRecordingWithTake(
  recording: UpsertVerseAudioInput,
  takeInput: Omit<InsertTakeInput, 'recordingId'>,
  options: { linkActive: boolean } = { linkActive: true }
): Promise<
  Result<{ outcome: FirstRecordingOutcome; record: VerseAudioRecord; take: VerseAudioTakeRecord }>
> {
  try {
    return await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(verse_audio_recordings)
        .values(recording)
        .onConflictDoNothing({
          target: [
            verse_audio_recordings.projectUnitId,
            verse_audio_recordings.bibleTextId,
            verse_audio_recordings.granularity,
          ],
        })
        .returning();

      let recordingId: number;
      let concurrent = false;

      if (!inserted) {
        const [existing] = await tx
          .select(recordSelection)
          .from(verse_audio_recordings)
          .innerJoin(bible_texts, eq(verse_audio_recordings.bibleTextId, bible_texts.id))
          .where(
            and(
              eq(verse_audio_recordings.projectUnitId, recording.projectUnitId),
              eq(verse_audio_recordings.bibleTextId, recording.bibleTextId),
              eq(verse_audio_recordings.granularity, recording.granularity)
            )
          )
          .limit(1);

        if (!existing) {
          return err(ErrorCode.VERSE_AUDIO_NOT_FOUND);
        }
        recordingId = existing.id;
        concurrent = true;
      } else {
        recordingId = inserted.id;
      }

      const [takeRow] = await tx
        .insert(verse_audio_takes)
        .values({ ...takeInput, recordingId })
        .onConflictDoNothing({
          target: [verse_audio_takes.recordingId, verse_audio_takes.contentHash],
        })
        .returning();

      let take: VerseAudioTakeRecord;
      if (takeRow) {
        take = takeRow;
      } else {
        const [existingTake] = await tx
          .select(takeSelection)
          .from(verse_audio_takes)
          .where(
            and(
              eq(verse_audio_takes.recordingId, recordingId),
              eq(verse_audio_takes.contentHash, takeInput.contentHash)
            )
          )
          .limit(1);
        if (!existingTake) {
          return err(ErrorCode.INTERNAL_ERROR);
        }
        take = existingTake;
      }

      const loadRecord = async (): Promise<Result<VerseAudioRecord>> => {
        const [row] = await tx
          .select(recordSelection)
          .from(verse_audio_recordings)
          .innerJoin(bible_texts, eq(verse_audio_recordings.bibleTextId, bible_texts.id))
          .where(eq(verse_audio_recordings.id, recordingId))
          .limit(1);
        if (!row) {
          return err(ErrorCode.INTERNAL_ERROR);
        }
        return ok(row as VerseAudioRecord);
      };

      if (concurrent) {
        const current = await loadRecord();
        if (!current.ok) {
          return current;
        }
        return ok({ outcome: 'concurrent', record: current.data, take });
      }

      if (!options.linkActive) {
        const current = await loadRecord();
        if (!current.ok) {
          return current;
        }
        return ok({ outcome: 'created', record: current.data, take });
      }

      const [linked] = await tx
        .update(verse_audio_recordings)
        .set({
          activeTakeId: take.id,
          uploadedBy: takeInput.uploadedBy,
          storageObjectId: takeInput.storageObjectId,
          contentType: takeInput.contentType,
          sizeBytes: takeInput.sizeBytes,
          durationSeconds: takeInput.durationSeconds,
          granularity: take.granularity,
          startChapter: take.startChapter,
          startVerse: take.startVerse,
          endChapter: take.endChapter,
          endVerse: take.endVerse,
          versionToken: 2,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(verse_audio_recordings.id, recordingId),
            eq(verse_audio_recordings.versionToken, 1),
            isNull(verse_audio_recordings.activeTakeId)
          )
        )
        .returning({ id: verse_audio_recordings.id });

      if (linked) {
        const current = await loadRecord();
        if (!current.ok) {
          return current;
        }
        return ok({ outcome: 'created', record: current.data, take });
      }

      const current = await loadRecord();
      if (!current.ok) {
        return current;
      }
      if (current.data.activeTakeId === take.id) {
        return ok({ outcome: 'created', record: current.data, take });
      }

      await tx
        .update(verse_audio_recordings)
        .set({
          conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
          updatedAt: new Date(),
        })
        .where(eq(verse_audio_recordings.id, recordingId));

      const marked = await loadRecord();
      if (!marked.ok) {
        return marked;
      }
      return ok({ outcome: 'link-conflict', record: marked.data, take });
    });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to create first verse audio recording with take',
      context: {
        projectUnitId: recording.projectUnitId,
        bibleTextId: recording.bibleTextId,
        sizeBytes: takeInput.sizeBytes,
      },
    });
    if (hasPostgresErrorCode(error, '23503')) {
      return mapForeignKeyViolation(error);
    }
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export interface UpdateIfVersionOptions {
  /** First-take link: only succeed while no active take is set yet. */
  requireNullActiveTake?: boolean;
  /** Join the caller's transaction (resolve clears the chapter's claim flags in it). */
  tx?: DbTransaction;
}

/**
 * Compare-and-swap update keyed by the observed versionToken. `applied: false`
 * means another writer advanced the version — do not overwrite the newer state.
 */
export async function updateRecordingStateIfVersion(
  recordingId: number,
  expectedVersionToken: number,
  patch: RecordingStatePatch,
  options?: UpdateIfVersionOptions
): Promise<Result<{ applied: boolean; record: VerseAudioRecord | null }>> {
  try {
    const predicates = [
      eq(verse_audio_recordings.id, recordingId),
      eq(verse_audio_recordings.versionToken, expectedVersionToken),
    ];
    if (options?.requireNullActiveTake) {
      predicates.push(isNull(verse_audio_recordings.activeTakeId));
    }

    const [row] = await (options?.tx ?? db)
      .update(verse_audio_recordings)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(...predicates))
      .returning();

    if (!row) {
      return ok({ applied: false, record: null });
    }

    const result = await get(row.projectUnitId, row.bibleTextId, row.granularity, options?.tx);
    if (!result.ok) {
      return err(ErrorCode.INTERNAL_ERROR);
    }

    return ok({ applied: true, record: result.data });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to conditionally update verse audio recording state',
      context: {
        recordingId,
        expectedVersionToken,
        patch,
        requireNullActiveTake: options?.requireNullActiveTake,
      },
    });
    if (hasPostgresErrorCode(error, '23503')) {
      return mapForeignKeyViolation(error);
    }
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Flag conflict without changing the active take.
 *
 * Atomically increments versionToken and sets conflictStatus to 'conflict',
 * while preserving an intervening 'resolved' status so a racing upload cannot
 * reopen a unit that was just explicitly adjudicated.
 */
export async function markConflictPreservingActive(
  recordingId: number
): Promise<Result<VerseAudioRecord>> {
  try {
    const [row] = await db
      .update(verse_audio_recordings)
      .set({
        conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
        versionToken: sql`${verse_audio_recordings.versionToken} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(verse_audio_recordings.id, recordingId),
          ne(verse_audio_recordings.conflictStatus, VERSE_AUDIO_CONFLICT_STATUS.RESOLVED)
        )
      )
      .returning();

    if (!row) {
      const [existing] = await db
        .select()
        .from(verse_audio_recordings)
        .where(eq(verse_audio_recordings.id, recordingId))
        .limit(1);

      if (!existing) {
        return err(ErrorCode.VERSE_AUDIO_NOT_FOUND);
      }

      const result = await get(existing.projectUnitId, existing.bibleTextId, existing.granularity);
      if (!result.ok) {
        return err(ErrorCode.INTERNAL_ERROR);
      }
      return ok(result.data);
    }

    const result = await get(row.projectUnitId, row.bibleTextId, row.granularity);
    if (!result.ok) {
      return err(ErrorCode.INTERNAL_ERROR);
    }
    return ok(result.data);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to mark verse audio conflict',
      context: { recordingId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

/**
 * Deletes the recording row of one granularity (takes cascade). Returns the status the
 * row had, so the caller knows whether a conflict just went away (#553). Pass `tx` to
 * settle the chapter in the same transaction.
 */
export async function remove(
  projectUnitId: number,
  bibleTextId: number,
  granularity: VerseAudioGranularity,
  tx?: DbTransaction
): Promise<Result<{ conflictStatus: VerseAudioConflictStatus }>> {
  try {
    const deleted = await (tx ?? db)
      .delete(verse_audio_recordings)
      .where(
        and(
          eq(verse_audio_recordings.projectUnitId, projectUnitId),
          eq(verse_audio_recordings.bibleTextId, bibleTextId),
          eq(verse_audio_recordings.granularity, granularity)
        )
      )
      .returning({ conflictStatus: verse_audio_recordings.conflictStatus });

    const [row] = deleted;
    if (!row) {
      return err(ErrorCode.VERSE_AUDIO_NOT_FOUND);
    }

    return ok({ conflictStatus: row.conflictStatus });
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to delete verse audio recording',
      context: { projectUnitId, bibleTextId, granularity },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
