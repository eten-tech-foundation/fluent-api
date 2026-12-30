import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { VerseAudioConflictStatus } from '@/domains/verse-audio/verse-audio.types';

import * as schema from '@/db/schema';
import { createTestSchema, migrationStatements } from '@/db/testing/create-catalogue-schema';
import { VERSE_AUDIO_CONFLICT_STATUS } from '@/domains/verse-audio/verse-audio.types';

import { CHAPTER_ASSIGNMENT_STATUS } from '../chapter-assignments.types';
import { LOSER, OWNER, seedChapterWorld, UNIT } from './chapter-assignments-conflict.test-fixtures';

// Migration 0043 on data that already exists (#553), and the clock its trigger writes. Real
// SQL over PGlite: the schema first, then the rows a deployed database holds, then the
// migration file itself.
const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const dbSchema = await import('@/db/schema');
  const client = new PGlite();
  return { client, database: drizzle(client, { schema: dbSchema }) };
});

vi.mock('@/db', () => ({ db: database }));

const LONG_AGO = new Date('2020-01-01T00:00:00Z');

// One chapter per case. Each has two verses, so a chapter can hold two passages.
const CHAPTERS = {
  openConflict: 2,
  resolvedWithStuckFlag: 3,
  claimOnly: 4,
  resolvedAndStillConflicted: 5,
  trigger: 6,
} as const;

describe('migration 0043 (PGlite)', () => {
  const verses = new Map<number, number[]>();
  const chapterIds = new Map<number, number>();

  async function chapter(chapterNumber: number) {
    const [row] = await database
      .select()
      .from(schema.chapter_assignments)
      .where(eq(schema.chapter_assignments.id, chapterIds.get(chapterNumber)!));
    return row!;
  }

  async function passage(
    chapterNumber: number,
    index: number,
    conflictStatus: VerseAudioConflictStatus
  ) {
    const [row] = await database
      .insert(schema.verse_audio_recordings)
      .values({
        projectUnitId: UNIT,
        bibleTextId: verses.get(chapterNumber)![index]!,
        uploadedBy: OWNER,
        contentType: 'audio/mp4',
        sizeBytes: 3,
        conflictStatus,
      })
      .returning();
    return row!;
  }

  async function setUpdatedAt(chapterNumber: number, updatedAt: Date) {
    await database
      .update(schema.chapter_assignments)
      .set({ updatedAt })
      .where(eq(schema.chapter_assignments.id, chapterIds.get(chapterNumber)!));
  }

  beforeAll(async () => {
    await createTestSchema(client, schema);
    const first = await seedChapterWorld(database);
    verses.set(1, [first.verseOne, first.verseTwo]);
    for (const chapterNumber of Object.values(CHAPTERS)) {
      const texts = await database
        .insert(schema.bible_texts)
        .values(
          [1, 2].map((verseNumber) => ({
            bibleId: 1,
            bookId: 1,
            chapterNumber,
            verseNumber,
            text: `Verse ${chapterNumber}:${verseNumber}`,
          }))
        )
        .returning();
      verses.set(
        chapterNumber,
        texts.map((text) => text.id)
      );
      const [row] = await database
        .insert(schema.chapter_assignments)
        .values({
          projectUnitId: UNIT,
          bibleId: 1,
          bookId: 1,
          chapterNumber,
          status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
          assignedUserId: OWNER,
          updatedAt: LONG_AGO,
        })
        .returning();
      chapterIds.set(chapterNumber, row!.id);
    }

    // What a database holds before the migration:
    // a chapter with a passage in conflict and an old updated_at,
    await passage(CHAPTERS.openConflict, 0, VERSE_AUDIO_CONFLICT_STATUS.CONFLICT);
    // a chapter whose passage the PM resolved, with the claim flags the resolve left behind,
    await passage(CHAPTERS.resolvedWithStuckFlag, 0, VERSE_AUDIO_CONFLICT_STATUS.RESOLVED);
    // a claim conflict with no resolved passage (a claim race, no recording involved),
    await passage(CHAPTERS.claimOnly, 0, VERSE_AUDIO_CONFLICT_STATUS.CLEAN);
    // and a chapter with one passage resolved and another still in conflict.
    await passage(CHAPTERS.resolvedAndStillConflicted, 0, VERSE_AUDIO_CONFLICT_STATUS.RESOLVED);
    await passage(CHAPTERS.resolvedAndStillConflicted, 1, VERSE_AUDIO_CONFLICT_STATUS.CONFLICT);
    await database
      .update(schema.chapter_assignments)
      .set({ hasClaimConflict: true, claimConflictUserId: LOSER, updatedAt: LONG_AGO })
      .where(eq(schema.chapter_assignments.id, chapterIds.get(CHAPTERS.resolvedWithStuckFlag)!));
    for (const chapterNumber of [CHAPTERS.claimOnly, CHAPTERS.resolvedAndStillConflicted]) {
      await database
        .update(schema.chapter_assignments)
        .set({ hasClaimConflict: true, claimConflictUserId: LOSER, updatedAt: LONG_AGO })
        .where(eq(schema.chapter_assignments.id, chapterIds.get(chapterNumber)!));
    }

    for (const statement of migrationStatements('0043_chapter_updated_at_on_verse_conflict.sql')) {
      await client.exec(statement);
    }
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  describe('backfill of the data that exists at deploy time', () => {
    it('moves updated_at of a chapter that already has a passage in conflict', async () => {
      const after = await chapter(CHAPTERS.openConflict);

      expect(after.updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });

    it('clears the claim flags of a chapter whose passages were all resolved', async () => {
      const after = await chapter(CHAPTERS.resolvedWithStuckFlag);

      expect(after.hasClaimConflict).toBe(false);
      expect(after.claimConflictUserId).toBeNull();
      // The phones that hold the flag have to read the chapter again.
      expect(after.updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });

    it('keeps a claim conflict that has no resolved passage', async () => {
      const after = await chapter(CHAPTERS.claimOnly);

      expect(after.hasClaimConflict).toBe(true);
      expect(after.claimConflictUserId).toBe(LOSER);
      expect(after.updatedAt!.getTime()).toBe(LONG_AGO.getTime());
    });

    it('keeps the claim flags while another passage of the chapter is still in conflict', async () => {
      const after = await chapter(CHAPTERS.resolvedAndStillConflicted);

      expect(after.hasClaimConflict).toBe(true);
      expect(after.claimConflictUserId).toBe(LOSER);
    });
  });

  describe('the clock of the trigger', () => {
    it('moves updated_at strictly forward when a conflict opens', async () => {
      await setUpdatedAt(CHAPTERS.trigger, LONG_AGO);

      await passage(CHAPTERS.trigger, 0, VERSE_AUDIO_CONFLICT_STATUS.CONFLICT);

      expect((await chapter(CHAPTERS.trigger)).updatedAt!.getTime()).toBeGreaterThan(
        LONG_AGO.getTime()
      );
    });

    it('never writes a time behind the one the chapter already has', async () => {
      // A commit that is already ahead of this writer's clock: with now() the conflict
      // below would store an older time, and a phone that synced from the later one would
      // miss it.
      const ahead = new Date(Date.now() + 60 * 60 * 1000);
      await setUpdatedAt(CHAPTERS.trigger, ahead);

      await database
        .update(schema.verse_audio_recordings)
        .set({ conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.RESOLVED })
        .where(eq(schema.verse_audio_recordings.bibleTextId, verses.get(CHAPTERS.trigger)![0]!));

      const after = (await chapter(CHAPTERS.trigger)).updatedAt!.getTime();
      expect(after).toBeGreaterThan(ahead.getTime());
      expect(after - ahead.getTime()).toBeLessThan(1000);
    });

    it('moves forward on every change, also inside one transaction', async () => {
      await setUpdatedAt(CHAPTERS.trigger, LONG_AGO);
      const seen: number[] = [];

      await database.transaction(async (tx) => {
        for (const status of [
          VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
          VERSE_AUDIO_CONFLICT_STATUS.RESOLVED,
          VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
        ]) {
          await tx
            .update(schema.verse_audio_recordings)
            .set({ conflictStatus: status })
            .where(
              eq(schema.verse_audio_recordings.bibleTextId, verses.get(CHAPTERS.trigger)![0]!)
            );
          const [row] = await tx
            .select({ updatedAt: schema.chapter_assignments.updatedAt })
            .from(schema.chapter_assignments)
            .where(eq(schema.chapter_assignments.id, chapterIds.get(CHAPTERS.trigger)!));
          seen.push(row!.updatedAt!.getTime());
        }
      });

      expect(seen[1]).toBeGreaterThan(seen[0]!);
      expect(seen[2]).toBeGreaterThan(seen[1]!);
    });
  });
});
