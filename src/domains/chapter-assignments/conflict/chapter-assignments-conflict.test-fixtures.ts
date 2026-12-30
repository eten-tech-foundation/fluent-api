import type { PgliteDatabase } from 'drizzle-orm/pglite';

import * as schema from '@/db/schema';

const PROJECT = 1;
export const UNIT = 10;
export const OWNER = 5;
export const LOSER = 6;
const PM = 7;

/**
 * The rows a chapter needs before verse audio can exist: an organisation, a project, a
 * text unit on Genesis, three users and the first two verses of Genesis 1. Returns the ids
 * of the two verses.
 */
export async function seedChapterWorld(database: PgliteDatabase<typeof schema>) {
  await database.insert(schema.organizations).values({ id: 1, name: 'Org' });
  await database.insert(schema.languages).values({ id: 1, langName: 'English' });
  await database.insert(schema.users).values(
    [OWNER, LOSER, PM].map((id) => ({
      id,
      username: `user-${id}`,
      email: `user-${id}@example.com`,
    }))
  );
  await database.insert(schema.books).values({ id: 1, code: 'GEN', eng_display_name: 'Genesis' });
  await database.insert(schema.bibles).values({
    id: 1,
    languageId: 1,
    name: 'Test Bible',
    abbreviation: 'TST',
    provider: 'dbl',
  });
  await database.insert(schema.projects).values({
    id: PROJECT,
    name: 'Project',
    sourceLanguage: 1,
    targetLanguage: 1,
    organization: 1,
  });
  await database
    .insert(schema.project_units)
    .values({ id: UNIT, projectId: PROJECT, name: 'Genesis', type: 'text' });
  await database
    .insert(schema.project_unit_bible_books)
    .values({ projectUnitId: UNIT, bibleId: 1, bookId: 1 });
  const texts = await database
    .insert(schema.bible_texts)
    .values(
      [1, 2].map((verseNumber) => ({
        bibleId: 1,
        bookId: 1,
        chapterNumber: 1,
        verseNumber,
        text: `Verse ${verseNumber}`,
      }))
    )
    .returning();
  return { verseOne: texts[0]!.id, verseTwo: texts[1]!.id };
}
