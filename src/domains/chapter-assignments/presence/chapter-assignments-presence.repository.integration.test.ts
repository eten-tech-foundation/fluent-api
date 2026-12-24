import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';

import * as presenceRepo from './chapter-assignments-presence.repository';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

describe('chapter-assignments-presence repository (PGlite integration)', () => {
  let chapterAssignmentId: number;
  let linkUserId: number;
  let standardUserId: number;
  let secondUserId: number;

  beforeAll(async () => {
    await createTestSchema(client, schema);

    const [org] = await database
      .insert(schema.organizations)
      .values({ name: 'Test Org' })
      .returning();
    const [lang] = await database
      .insert(schema.languages)
      .values({ langName: 'English', langCodeIso6393: 'eng' })
      .returning();
    // Two editors can arrive in the same millisecond, and the lower id then counts as first,
    // so the person who arrives second has the highest id.
    const [linkUser, standardUser, secondUser] = await database
      .insert(schema.users)
      .values([
        {
          username: 'pl-0123456789ab',
          email: 'pl-0123456789ab@example.com',
          firstName: 'Yohana M',
          kind: schema.USER_KINDS.PROJECT_LEVEL,
        },
        { username: 'standarduser', email: 'standard@example.com', firstName: 'Grace' },
        { username: 'seconduser', email: 'second@example.com' },
      ])
      .returning();
    linkUserId = linkUser.id;
    standardUserId = standardUser.id;
    secondUserId = secondUser.id;

    const [project] = await database
      .insert(schema.projects)
      .values({
        name: 'Test Project',
        organization: org.id,
        sourceLanguage: lang.id,
        targetLanguage: lang.id,
      })
      .returning();
    const [unit] = await database
      .insert(schema.project_units)
      .values({ projectId: project.id })
      .returning();
    const [bible] = await database
      .insert(schema.bibles)
      .values({ name: 'Test Bible', abbreviation: 'TB', languageId: lang.id })
      .returning();
    const [book] = await database
      .insert(schema.books)
      .values({ code: 'JHN', eng_display_name: 'John' })
      .returning();
    await database
      .insert(schema.project_unit_bible_books)
      .values({ projectUnitId: unit.id, bibleId: bible.id, bookId: book.id });
    const [assignment] = await database
      .insert(schema.chapter_assignments)
      .values({ projectUnitId: unit.id, bibleId: bible.id, bookId: book.id, chapterNumber: 1 })
      .returning();
    chapterAssignmentId = assignment.id;
  }, 60_000);

  beforeEach(async () => {
    await database.delete(schema.active_chapter_editors);
  });

  afterAll(async () => {
    await client.close();
  });

  async function secondArrivesAfter(firstUserId: number) {
    await presenceRepo.upsertAndQueryFirstEditor(firstUserId, chapterAssignmentId);
    return presenceRepo.upsertAndQueryFirstEditor(secondUserId, chapterAssignmentId);
  }

  it('names the first editor by display name when they are a Project-Level User', async () => {
    const result = await secondArrivesAfter(linkUserId);

    expect(result).toEqual({
      ok: true,
      data: { isFirstEditor: false, firstEditorName: 'Yohana M' },
    });
  });

  it('names a standard first editor by username', async () => {
    const result = await secondArrivesAfter(standardUserId);

    expect(result).toEqual({
      ok: true,
      data: { isFirstEditor: false, firstEditorName: 'standarduser' },
    });
  });

  it('gives the first editor no name to show', async () => {
    const result = await presenceRepo.upsertAndQueryFirstEditor(linkUserId, chapterAssignmentId);

    expect(result).toEqual({ ok: true, data: { isFirstEditor: true, firstEditorName: null } });
  });
});
