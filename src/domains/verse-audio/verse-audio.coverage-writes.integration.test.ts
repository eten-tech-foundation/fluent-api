import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema, migrationStatements } from '@/db/testing/create-catalogue-schema';
import {
  OWNER,
  seedChapterWorld,
  UNIT,
} from '@/domains/chapter-assignments/conflict/chapter-assignments-conflict.test-fixtures';

import { markIntersectingCoverageConflicts } from './verse-audio.coverage-writes';
import { VERSE_AUDIO_CONFLICT_STATUS, VERSE_AUDIO_GRANULARITY } from './verse-audio.types';

// markIntersectingCoverageConflicts can flag recordings in more than one chapter (#553).
// The conflict trigger touches each chapter as the UPDATE reaches its recording, so the
// chapters are locked first, by id, the way reset-selected locks them. Real SQL over PGlite
// with the real migration 0043 trigger.
const { client, database, queries } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const dbSchema = await import('@/db/schema');
  const client = new PGlite();
  const queries: string[] = [];
  const database = drizzle(client, {
    schema: dbSchema,
    logger: { logQuery: (query: string) => queries.push(query) },
  });
  return { client, database, queries };
});

vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const LONG_AGO = new Date('2020-01-01T00:00:00Z');

describe('markIntersectingCoverageConflicts across chapters (PGlite)', () => {
  let verseOne: number;
  let chapterTwoVerse: number;
  const chapterIds: number[] = [];

  async function seedRecording(bibleTextId: number) {
    await database.insert(schema.verse_audio_recordings).values({
      projectUnitId: UNIT,
      bibleTextId,
      uploadedBy: OWNER,
      contentType: 'audio/mp4',
      sizeBytes: 3,
    });
  }

  async function updatedAtOf(chapterId: number) {
    const [row] = await database
      .select({ updatedAt: schema.chapter_assignments.updatedAt })
      .from(schema.chapter_assignments)
      .where(eq(schema.chapter_assignments.id, chapterId));
    return row!.updatedAt!.getTime();
  }

  beforeAll(async () => {
    await createTestSchema(client, schema);
    for (const statement of migrationStatements('0043_chapter_updated_at_on_verse_conflict.sql')) {
      await client.exec(statement);
    }
    ({ verseOne } = await seedChapterWorld(database));
    const [verse] = await database
      .insert(schema.bible_texts)
      .values({ bibleId: 1, bookId: 1, chapterNumber: 2, verseNumber: 1, text: 'Verse 2:1' })
      .returning();
    chapterTwoVerse = verse!.id;
    for (const chapterNumber of [2, 1]) {
      const [row] = await database
        .insert(schema.chapter_assignments)
        .values({
          projectUnitId: UNIT,
          bibleId: 1,
          bookId: 1,
          chapterNumber,
          assignedUserId: OWNER,
          updatedAt: LONG_AGO,
        })
        .returning();
      chapterIds.push(row!.id);
    }
  }, 60_000);

  beforeEach(async () => {
    await database.delete(schema.verse_audio_recordings);
    await database
      .update(schema.chapter_assignments)
      .set({ updatedAt: LONG_AGO })
      .where(eq(schema.chapter_assignments.projectUnitId, UNIT));
    queries.length = 0;
  });

  afterAll(async () => {
    await client.close();
  });

  it('marks the recordings of both chapters and moves both chapters', async () => {
    await seedRecording(verseOne);
    await seedRecording(chapterTwoVerse);

    const result = await markIntersectingCoverageConflicts({
      projectUnitId: UNIT,
      selfBibleTextId: verseOne,
      selfGranularity: VERSE_AUDIO_GRANULARITY.VERSE,
      bookId: 1,
      coverage: { start: { chapter: 1, verse: 1 }, end: { chapter: 2, verse: 1 } },
    });

    expect(result.ok && result.data.markedIds).toHaveLength(2);
    const statuses = await database
      .select({ status: schema.verse_audio_recordings.conflictStatus })
      .from(schema.verse_audio_recordings);
    expect(statuses.map((row) => row.status)).toEqual([
      VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
      VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
    ]);
    for (const chapterId of chapterIds) {
      expect(await updatedAtOf(chapterId)).toBeGreaterThan(LONG_AGO.getTime());
    }
  });

  it('locks the chapters in id order before it updates any recording', async () => {
    await seedRecording(verseOne);
    await seedRecording(chapterTwoVerse);
    queries.length = 0;

    await markIntersectingCoverageConflicts({
      projectUnitId: UNIT,
      selfBibleTextId: verseOne,
      selfGranularity: VERSE_AUDIO_GRANULARITY.VERSE,
      bookId: 1,
      coverage: { start: { chapter: 1, verse: 1 }, end: { chapter: 2, verse: 1 } },
    });

    const chapterLock = queries.findIndex(
      (query) =>
        query.includes('from "chapter_assignments"') &&
        query.includes('order by "chapter_assignments"."id"') &&
        query.includes('for update')
    );
    const recordingUpdate = queries.findIndex((query) =>
      query.startsWith('update "verse_audio_recordings"')
    );
    expect(chapterLock).toBeGreaterThanOrEqual(0);
    expect(recordingUpdate).toBeGreaterThan(chapterLock);
  });

  it('takes no chapter lock when nothing is marked', async () => {
    await seedRecording(verseOne);
    queries.length = 0;

    const result = await markIntersectingCoverageConflicts({
      projectUnitId: UNIT,
      selfBibleTextId: verseOne,
      selfGranularity: VERSE_AUDIO_GRANULARITY.VERSE,
      bookId: 1,
      coverage: { start: { chapter: 1, verse: 1 }, end: { chapter: 1, verse: 1 } },
    });

    expect(result.ok && result.data.markedIds).toEqual([]);
    expect(queries.some((query) => query.includes('from "chapter_assignments"'))).toBe(false);
  });
});
