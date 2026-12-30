import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema, migrationStatements } from '@/db/testing/create-catalogue-schema';
import { CHAPTER_ASSIGNMENT_STATUS } from '@/domains/chapter-assignments/chapter-assignments.types';

// Migration 0044 (#554): one recording per verse and type. It splits the rows that hold a
// verse take and a pericope take, re-marks the conflicts the old scan could not see, and clears
// the conflicts only the type difference caused. The data starts as the old schema left it (one
// recording per project unit and verse) and the 0043 trigger is installed, as in production.
const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const dbSchema = await import('@/db/schema');
  const client = new PGlite();
  return { client, database: drizzle(client, { schema: dbSchema }) };
});

vi.mock('@/db', () => ({ db: database }));

type Granularity = 'verse' | 'pericope';
type Status = 'clean' | 'conflict' | 'resolved';
/** [start chapter, start verse, end chapter, end verse] */
type Bounds = [number, number, number, number];

const bounds = ([startChapter, startVerse, endChapter, endVerse]: Bounds) => ({
  startChapter,
  startVerse,
  endChapter,
  endVerse,
});

describe('migration 0044: one recording per verse and type', () => {
  const UNIT = 10;
  const BEFORE = new Date('2026-01-01T00:00:00Z');
  const T0 = new Date('2026-01-01T00:00:00Z');
  const T1 = new Date('2026-01-02T00:00:00Z');
  const T2 = new Date('2026-01-03T00:00:00Z');
  const textId: Record<string, number> = {};
  const recordingAt: Record<string, number> = {};
  const takeIds: Record<string, number> = {};
  const at = (chapter: number, verse: number) => `${chapter}:${verse}`;

  async function recording(
    anchor: [number, number],
    conflictStatus: Status,
    granularity: Granularity = 'verse',
    range: Bounds | null = null
  ) {
    const [row] = await database
      .insert(schema.verse_audio_recordings)
      .values({
        projectUnitId: UNIT,
        bibleTextId: textId[at(...anchor)],
        uploadedBy: 1,
        contentType: 'audio/mp4',
        sizeBytes: 10,
        conflictStatus,
        granularity,
        ...(range ? bounds(range) : {}),
      })
      .returning();
    recordingAt[at(...anchor)] = row.id;
    return row.id;
  }

  async function take(
    key: string,
    recordingId: number,
    uploadedBy: number,
    granularity: Granularity,
    range: Bounds | null,
    createdAt: Date
  ) {
    const [row] = await database
      .insert(schema.verse_audio_takes)
      .values({
        recordingId,
        uploadedBy,
        contentType: 'audio/mp4',
        sizeBytes: 10,
        contentHash: key,
        granularity,
        ...(range ? bounds(range) : {}),
        createdAt,
      })
      .returning();
    takeIds[key] = row.id;
    return row.id;
  }

  async function makeActive(recordingId: number, takeId: number) {
    await database
      .update(schema.verse_audio_recordings)
      .set({ activeTakeId: takeId })
      .where(eq(schema.verse_audio_recordings.id, recordingId));
  }

  /** A recording of one type holding one take, which is its primary. */
  async function single(
    key: string,
    anchor: [number, number],
    conflictStatus: Status,
    granularity: Granularity,
    range: Bounds | null
  ) {
    const id = await recording(anchor, conflictStatus, granularity, range);
    await makeActive(id, await take(key, id, 1, granularity, range, T0));
    return id;
  }

  /** A verse row (`conflictStatus`) that hides a pericope as an alternate take. */
  async function verseHidingPericope(
    key: string,
    anchor: [number, number],
    conflictStatus: Status,
    pericope: Bounds
  ) {
    const row = await recording(anchor, conflictStatus);
    const verseTake = await take(`${key}-verse`, row, 1, 'verse', null, T0);
    await take(`${key}-pericope`, row, 2, 'pericope', pericope, T1);
    await makeActive(row, verseTake);
    return row;
  }

  async function rowsAt(chapter: number, verse: number) {
    const rows = await database
      .select()
      .from(schema.verse_audio_recordings)
      .where(eq(schema.verse_audio_recordings.bibleTextId, textId[at(chapter, verse)]))
      .orderBy(asc(schema.verse_audio_recordings.granularity));
    const withTakes = [];
    for (const row of rows) {
      const takes = await database
        .select({ id: schema.verse_audio_takes.id })
        .from(schema.verse_audio_takes)
        .where(eq(schema.verse_audio_takes.recordingId, row.id));
      withTakes.push({ ...row, takeIds: takes.map((t) => t.id).sort((a, b) => a - b) });
    }
    return withTakes;
  }

  const statesAt = async (chapter: number, verse: number) =>
    (await rowsAt(chapter, verse)).map((r) => `${r.granularity}:${r.conflictStatus}`);

  beforeAll(async () => {
    await createTestSchema(client, schema);
    // The 0043 trigger is part of the schema production has when 0044 runs.
    for (const statement of migrationStatements('0043_chapter_updated_at_on_verse_conflict.sql')) {
      await client.exec(statement);
    }
    // Put the old index back: the data below is what that schema allowed.
    await client.exec(`
      DROP INDEX uq_verse_audio_per_bible_text_granularity;
      CREATE UNIQUE INDEX uq_verse_audio_per_bible_text
        ON verse_audio_recordings (project_unit_id, bible_text_id);
    `);

    await database.insert(schema.organizations).values({ id: 1, name: 'Org' });
    await database.insert(schema.languages).values({ id: 1, langName: 'English' });
    await database
      .insert(schema.users)
      .values(
        [1, 2].map((id) => ({ id, username: `user-${id}`, email: `user-${id}@example.com` }))
      );
    await database.insert(schema.projects).values({
      id: 1,
      name: 'Project',
      sourceLanguage: 1,
      targetLanguage: 1,
      organization: 1,
    });
    await database.insert(schema.project_units).values({ id: UNIT, projectId: 1 });
    await database.insert(schema.books).values({ id: 1, code: 'MAT', eng_display_name: 'Matthew' });
    await database
      .insert(schema.bibles)
      .values({ id: 1, languageId: 1, name: 'Bible', abbreviation: 'BIB' });
    const verses: Array<[number, number]> = [];
    for (let verse = 1; verse <= 23; verse++) verses.push([1, verse]);
    for (let verse = 1; verse <= 8; verse++) verses.push([2, verse]);
    for (const [chapter, verse] of verses) {
      const [text] = await database
        .insert(schema.bible_texts)
        .values({
          bibleId: 1,
          bookId: 1,
          chapterNumber: chapter,
          verseNumber: verse,
          text: `c${chapter}v${verse}`,
        })
        .returning();
      textId[at(chapter, verse)] = text.id;
    }
    await database
      .insert(schema.project_unit_bible_books)
      .values({ projectUnitId: UNIT, bibleId: 1, bookId: 1 });
    await database.insert(schema.chapter_assignments).values(
      [1, 2].map((chapterNumber) => ({
        projectUnitId: UNIT,
        bibleId: 1,
        bookId: 1,
        chapterNumber,
        assignedUserId: 1,
        status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
        updatedAt: BEFORE,
      }))
    );

    // 1:1 a verse is primary, the pericope 1-4 starting there was its alternate, and the whole
    // row was flagged only because of the type difference.
    await verseHidingPericope('mixed', [1, 1], 'conflict', [1, 1, 1, 4]);

    // 1:2 clean recording: left alone.
    await single('clean', [1, 2], 'clean', 'verse', null);

    // 1:3 two takes of the same verse by two people: a real conflict.
    const real = await recording([1, 3], 'conflict');
    const realA = await take('real-a', real, 1, 'verse', null, T0);
    await take('real-b', real, 2, 'verse', null, T1);
    await makeActive(real, realA);

    // 1:5 and 1:6 two overlapping pericopes, one take each: a real conflict.
    await single('overlap-a', [1, 5], 'conflict', 'pericope', [1, 5, 1, 7]);
    await single('overlap-b', [1, 6], 'conflict', 'pericope', [1, 6, 1, 8]);

    // 1:10 a verse and two pericope takes by two people, the PM had not decided.
    const several = await recording([1, 10], 'conflict');
    const severalVerse = await take('several-verse', several, 1, 'verse', null, T0);
    await take('several-pericope-a', several, 1, 'pericope', [1, 10, 1, 11], T1);
    await take('several-pericope-b', several, 2, 'pericope', [1, 10, 1, 11], T2);
    await makeActive(several, severalVerse);

    // 1:12 a single verse take in conflict, no recording of the other type near it: it can be a
    // "not your turn" conflict from #552, so the migration keeps it.
    await single('single', [1, 12], 'conflict', 'verse', null);

    // 1:13 and 1:15 two verse rows, each hiding a pericope as an alternate (13-15 and 15-17).
    // The old scan only saw the verses, so the two pericopes never flagged each other.
    await verseHidingPericope('hidden-13', [1, 13], 'conflict', [1, 13, 1, 15]);
    await verseHidingPericope('hidden-15', [1, 15], 'conflict', [1, 15, 1, 17]);

    // 1:18 a verse row hiding the pericope 18-19; 1:19 already holds a pericope 19-20 of its
    // own, `clean` because the hidden one was never seen.
    await verseHidingPericope('neighbour', [1, 18], 'clean', [1, 18, 1, 19]);
    await single('neighbour-own', [1, 19], 'clean', 'pericope', [1, 19, 1, 20]);

    // 1:21 and 1:22 rows the PM had already resolved, with one and with two pericope alternates.
    await verseHidingPericope('resolved-one', [1, 21], 'resolved', [1, 21, 1, 21]);
    const resolvedTwo = await verseHidingPericope(
      'resolved-two',
      [1, 22],
      'resolved',
      [1, 22, 1, 22]
    );
    await take('resolved-two-b', resolvedTwo, 2, 'pericope', [1, 22, 1, 22], T2);

    // 1:23 a verse row hiding a pericope that crosses into chapter 2 (1:23 to 2:1); 2:1 already
    // holds the pericope 2:1-2:2.
    await verseHidingPericope('cross', [1, 23], 'conflict', [1, 23, 2, 1]);
    await single('cross-neighbour', [2, 1], 'clean', 'pericope', [2, 1, 2, 2]);

    // 2:3 the row is a pericope 3-4 whose primary is the pericope; the verse is its alternate.
    const pericopePrimary = await recording([2, 3], 'conflict', 'pericope', [2, 3, 2, 4]);
    const pericopePrimaryTake = await take(
      'pp-pericope',
      pericopePrimary,
      1,
      'pericope',
      [2, 3, 2, 4],
      T0
    );
    await take('pp-verse', pericopePrimary, 2, 'verse', null, T1);
    await makeActive(pericopePrimary, pericopePrimaryTake);

    // 2:5 a verse row hiding the pericope 5-6; 2:6 holds a pericope 6-7 the PM resolved.
    await verseHidingPericope('near', [2, 5], 'conflict', [2, 5, 2, 6]);
    await single('near-resolved', [2, 6], 'resolved', 'pericope', [2, 6, 2, 7]);

    // 2:8 a row with no primary take: a verse take and a pericope take.
    const noActive = await recording([2, 8], 'conflict');
    await take('no-active-verse', noActive, 1, 'verse', null, T0);
    await take('no-active-pericope', noActive, 2, 'pericope', [2, 8, 2, 8], T1);

    for (const statement of migrationStatements('0044_verse_audio_per_granularity.sql')) {
      await client.exec(statement);
    }
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  it('splits a row that holds both types into a verse recording and a pericope recording', async () => {
    const rows = await rowsAt(1, 1);

    expect(rows.map((r) => r.granularity)).toEqual(['verse', 'pericope']);
    const [verse, pericope] = rows;
    expect(verse).toMatchObject({
      id: recordingAt['1:1'],
      activeTakeId: takeIds['mixed-verse'],
    });
    expect(verse.takeIds).toEqual([takeIds['mixed-verse']]);
    expect(pericope.id).not.toBe(recordingAt['1:1']);
    expect(pericope).toMatchObject({
      activeTakeId: takeIds['mixed-pericope'],
      startChapter: 1,
      startVerse: 1,
      endChapter: 1,
      endVerse: 4,
      uploadedBy: 2,
    });
    expect(pericope.takeIds).toEqual([takeIds['mixed-pericope']]);
  });

  it('clears the conflict that only the type difference caused', async () => {
    expect(await statesAt(1, 1)).toEqual(['verse:clean', 'pericope:clean']);
  });

  it('keeps a conflict between two takes of the same verse', async () => {
    const [row] = await rowsAt(1, 3);
    expect(row.conflictStatus).toBe('conflict');
    expect(row.takeIds).toHaveLength(2);
  });

  it('keeps a conflict between two overlapping pericopes', async () => {
    expect(await statesAt(1, 5)).toEqual(['pericope:conflict']);
    expect(await statesAt(1, 6)).toEqual(['pericope:conflict']);
  });

  it('keeps the dispute on the pericope recording when it holds several takes', async () => {
    const [verse, pericope] = await rowsAt(1, 10);

    expect(verse.conflictStatus).toBe('clean');
    expect(pericope.conflictStatus).toBe('conflict');
    expect(pericope.takeIds).toEqual([
      takeIds['several-pericope-a'],
      takeIds['several-pericope-b'],
    ]);
    // The newest take of the type is its primary until the PM picks.
    expect(pericope.activeTakeId).toBe(takeIds['several-pericope-b']);
  });

  it('keeps a single-take conflict when no recording of the other type overlaps it', async () => {
    expect(await statesAt(1, 12)).toEqual(['verse:conflict']);
  });

  it('puts two overlapping pericopes that both came out of the split in conflict', async () => {
    expect(await statesAt(1, 13)).toEqual(['verse:clean', 'pericope:conflict']);
    expect(await statesAt(1, 15)).toEqual(['verse:clean', 'pericope:conflict']);
  });

  it('flags both sides when a split-off pericope overlaps a clean pericope of its own row', async () => {
    expect(await statesAt(1, 18)).toEqual(['verse:clean', 'pericope:conflict']);
    // The neighbour was `clean` only because the hidden alternate was never seen.
    expect(await statesAt(1, 19)).toEqual(['pericope:conflict']);
  });

  it('flags a pericope that crosses a chapter, and the pericope it overlaps in the next one', async () => {
    expect(await statesAt(1, 23)).toEqual(['verse:clean', 'pericope:conflict']);
    expect(await statesAt(2, 1)).toEqual(['pericope:conflict']);
    const [, pericope] = await rowsAt(1, 23);
    expect(pericope).toMatchObject({ startChapter: 1, startVerse: 23, endChapter: 2, endVerse: 1 });
  });

  it('never reopens a resolved recording, whichever side it is on', async () => {
    // The split-off pericope overlaps the resolved 2:6-2:7: it is flagged, the resolved one is not.
    expect(await statesAt(2, 5)).toEqual(['verse:clean', 'pericope:conflict']);
    expect(await statesAt(2, 6)).toEqual(['pericope:resolved']);
    // A resolved row stays resolved; its split-off pericope takes the PM's decision only when it
    // holds several takes, otherwise it starts `clean`.
    expect(await statesAt(1, 21)).toEqual(['verse:resolved', 'pericope:clean']);
    expect(await statesAt(1, 22)).toEqual(['verse:resolved', 'pericope:resolved']);
  });

  it('splits a row whose primary is the pericope and clears its type-only conflict', async () => {
    const [verse, pericope] = await rowsAt(2, 3);

    expect(verse).toMatchObject({ conflictStatus: 'clean', activeTakeId: takeIds['pp-verse'] });
    expect(pericope).toMatchObject({
      id: recordingAt['2:3'],
      conflictStatus: 'clean',
      activeTakeId: takeIds['pp-pericope'],
    });
    expect(verse.takeIds).toEqual([takeIds['pp-verse']]);
    expect(pericope.takeIds).toEqual([takeIds['pp-pericope']]);
  });

  it('splits a row with no primary take and leaves it without one', async () => {
    const [verse, pericope] = await rowsAt(2, 8);

    expect(verse).toMatchObject({ id: recordingAt['2:8'], activeTakeId: null });
    expect(verse.takeIds).toEqual([takeIds['no-active-verse']]);
    expect(pericope.activeTakeId).toBe(takeIds['no-active-pericope']);
    expect([verse.conflictStatus, pericope.conflictStatus]).toEqual(['clean', 'clean']);
  });

  it('moves the chapters forward through the 0043 trigger when it changes a conflict', async () => {
    const chapters = await database
      .select({
        chapterNumber: schema.chapter_assignments.chapterNumber,
        updatedAt: schema.chapter_assignments.updatedAt,
      })
      .from(schema.chapter_assignments)
      .orderBy(asc(schema.chapter_assignments.chapterNumber));

    expect(chapters.map((c) => c.chapterNumber)).toEqual([1, 2]);
    for (const chapter of chapters) {
      expect((chapter.updatedAt?.getTime() ?? 0) > BEFORE.getTime()).toBe(true);
    }
  });

  it('leaves clean recordings alone and enforces one recording per verse and type', async () => {
    const [row] = await rowsAt(1, 2);
    expect(row).toMatchObject({ id: recordingAt['1:2'], conflictStatus: 'clean' });

    await expect(
      database.insert(schema.verse_audio_recordings).values({
        projectUnitId: UNIT,
        bibleTextId: textId['1:2'],
        uploadedBy: 1,
        contentType: 'audio/mp4',
        sizeBytes: 1,
        granularity: 'verse',
      })
    ).rejects.toThrow();
  });

  it('leaves no temporary object and no recording with takes of two types', async () => {
    const leftovers = await client.query(`SELECT relname FROM pg_class WHERE relname LIKE '%0044'`);
    expect(leftovers.rows).toEqual([]);

    const mixed = await client.query(
      `SELECT r.id FROM verse_audio_recordings r
       JOIN verse_audio_takes t ON t.recording_id = r.id
       GROUP BY r.id HAVING count(DISTINCT t.granularity) > 1`
    );
    expect(mixed.rows).toEqual([]);
  });
});
