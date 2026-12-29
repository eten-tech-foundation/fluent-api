import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema, migrationStatements } from '@/db/testing/create-catalogue-schema';

// Migration 0044 (#554): one recording per verse and type. It splits the rows that hold a
// verse take and a pericope take, and clears the conflicts only the type difference caused.
// The data starts as the old schema left it: one recording per project unit and verse.
const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const dbSchema = await import('@/db/schema');
  const client = new PGlite();
  return { client, database: drizzle(client, { schema: dbSchema }) };
});

vi.mock('@/db', () => ({ db: database }));

type Granularity = 'verse' | 'pericope';

describe('migration 0044: one recording per verse and type', () => {
  const UNIT = 10;
  const verseId: Record<number, number> = {};
  const recordingAt: Record<number, number> = {};
  const takeIds: Record<string, number> = {};

  async function recording(
    verse: number,
    conflictStatus: 'clean' | 'conflict' | 'resolved',
    granularity: Granularity = 'verse',
    bounds: { start: number; end: number } | null = null
  ) {
    const [row] = await database
      .insert(schema.verse_audio_recordings)
      .values({
        projectUnitId: UNIT,
        bibleTextId: verseId[verse],
        uploadedBy: 1,
        contentType: 'audio/mp4',
        sizeBytes: 10,
        conflictStatus,
        granularity,
        ...(bounds
          ? { startChapter: 1, startVerse: bounds.start, endChapter: 1, endVerse: bounds.end }
          : {}),
      })
      .returning();
    recordingAt[verse] = row.id;
    return row.id;
  }

  async function take(
    key: string,
    recordingId: number,
    uploadedBy: number,
    granularity: Granularity,
    bounds: { start: number; end: number } | null,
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
        ...(bounds
          ? { startChapter: 1, startVerse: bounds.start, endChapter: 1, endVerse: bounds.end }
          : {}),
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

  async function rowsAt(verse: number) {
    const rows = await database
      .select()
      .from(schema.verse_audio_recordings)
      .where(eq(schema.verse_audio_recordings.bibleTextId, verseId[verse]))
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

  const T0 = new Date('2026-01-01T00:00:00Z');
  const T1 = new Date('2026-01-02T00:00:00Z');
  const T2 = new Date('2026-01-03T00:00:00Z');

  beforeAll(async () => {
    await createTestSchema(client, schema);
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
    for (let verse = 1; verse <= 12; verse++) {
      const [text] = await database
        .insert(schema.bible_texts)
        .values({ bibleId: 1, bookId: 1, chapterNumber: 1, verseNumber: verse, text: `v${verse}` })
        .returning();
      verseId[verse] = text.id;
    }

    // Verse 1: the verse is primary, the pericope starting there was its alternate, and the
    // whole row was flagged only because of the type difference.
    const mixed = await recording(1, 'conflict');
    const mixedVerse = await take('mixed-verse', mixed, 1, 'verse', null, T0);
    await take('mixed-pericope', mixed, 2, 'pericope', { start: 1, end: 4 }, T1);
    await makeActive(mixed, mixedVerse);

    // Verse 3: two takes of the same verse by two people: a real conflict.
    const real = await recording(3, 'conflict');
    const realA = await take('real-a', real, 1, 'verse', null, T0);
    await take('real-b', real, 2, 'verse', null, T1);
    await makeActive(real, realA);

    // Verses 5 and 6: two overlapping pericopes, one take each: a real conflict.
    const overlapA = await recording(5, 'conflict', 'pericope', { start: 5, end: 7 });
    await makeActive(
      overlapA,
      await take('overlap-a', overlapA, 1, 'pericope', { start: 5, end: 7 }, T0)
    );
    const overlapB = await recording(6, 'conflict', 'pericope', { start: 6, end: 8 });
    await makeActive(
      overlapB,
      await take('overlap-b', overlapB, 2, 'pericope', { start: 6, end: 8 }, T0)
    );

    // Verse 8: a verse and a pericope 8-9, in a row flagged because of the type difference. The
    // pericope overlaps the pericope 6-8 above, which is in conflict: it joins that conflict.
    const joining = await recording(8, 'conflict');
    const joiningVerse = await take('joining-verse', joining, 1, 'verse', null, T0);
    await take('joining-pericope', joining, 2, 'pericope', { start: 8, end: 9 }, T1);
    await makeActive(joining, joiningVerse);

    // Verse 10: a verse and two pericope takes by two people, the PM had not decided.
    const several = await recording(10, 'conflict');
    const severalVerse = await take('several-verse', several, 1, 'verse', null, T0);
    await take('several-pericope-a', several, 1, 'pericope', { start: 10, end: 11 }, T1);
    await take('several-pericope-b', several, 2, 'pericope', { start: 10, end: 11 }, T2);
    await makeActive(several, severalVerse);

    // Verse 12: a single verse take flagged "not their turn", nothing overlapping it. The
    // migration cannot tell that cause from the type one, so it clears it: documented in 0044.
    const single = await recording(12, 'conflict');
    await makeActive(single, await take('single', single, 2, 'verse', null, T0));

    // A clean recording is left alone.
    const clean = await recording(2, 'clean');
    await makeActive(clean, await take('clean', clean, 1, 'verse', null, T0));

    for (const statement of migrationStatements('0044_verse_audio_per_granularity.sql')) {
      await client.exec(statement);
    }
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  it('splits a row that holds both types into a verse recording and a pericope recording', async () => {
    const rows = await rowsAt(1);

    expect(rows.map((r) => r.granularity)).toEqual(['verse', 'pericope']);
    const [verse, pericope] = rows;
    expect(verse).toMatchObject({ id: recordingAt[1], activeTakeId: takeIds['mixed-verse'] });
    expect(verse.takeIds).toEqual([takeIds['mixed-verse']]);
    expect(pericope.id).not.toBe(recordingAt[1]);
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
    expect((await rowsAt(1)).map((r) => r.conflictStatus)).toEqual(['clean', 'clean']);
  });

  it('keeps a conflict between two takes of the same verse', async () => {
    const [row] = await rowsAt(3);
    expect(row.conflictStatus).toBe('conflict');
    expect(row.takeIds).toHaveLength(2);
  });

  it('keeps a conflict between two overlapping pericopes', async () => {
    expect((await rowsAt(5))[0].conflictStatus).toBe('conflict');
    expect((await rowsAt(6))[0].conflictStatus).toBe('conflict');
  });

  it('flags the split-off pericope that overlaps a pericope in conflict', async () => {
    const [verse, pericope] = await rowsAt(8);

    expect(verse.conflictStatus).toBe('clean');
    expect(pericope.granularity).toBe('pericope');
    expect(pericope.takeIds).toEqual([takeIds['joining-pericope']]);
    expect(pericope.conflictStatus).toBe('conflict');
    // The pericope 6-8 it overlaps stays in conflict.
    expect((await rowsAt(6))[0].conflictStatus).toBe('conflict');
  });

  it('keeps the dispute on the pericope recording when it holds several takes', async () => {
    const [verse, pericope] = await rowsAt(10);

    expect(verse.conflictStatus).toBe('clean');
    expect(pericope.conflictStatus).toBe('conflict');
    expect(pericope.takeIds).toEqual([
      takeIds['several-pericope-a'],
      takeIds['several-pericope-b'],
    ]);
    // The newest take of the type is its primary until the PM picks.
    expect(pericope.activeTakeId).toBe(takeIds['several-pericope-b']);
  });

  it('clears a single-take conflict with no overlapping recording of its type', async () => {
    expect((await rowsAt(12))[0].conflictStatus).toBe('clean');
  });

  it('leaves clean recordings alone and enforces one recording per verse and type', async () => {
    const [row] = await rowsAt(2);
    expect(row).toMatchObject({ id: recordingAt[2], conflictStatus: 'clean' });

    await expect(
      database.insert(schema.verse_audio_recordings).values({
        projectUnitId: UNIT,
        bibleTextId: verseId[2],
        uploadedBy: 1,
        contentType: 'audio/mp4',
        sizeBytes: 1,
        granularity: 'verse',
      })
    ).rejects.toThrow();
  });
});
