import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import * as schema from './schema';
import { editorStateResourcesSchema } from './schema';

async function seedMinimalHierarchy(db: ReturnType<typeof drizzle<typeof schema>>) {
  const [language] = await db
    .insert(schema.languages)
    .values({ langName: 'English', langCodeIso6393: 'eng' })
    .returning();
  const [user] = await db
    .insert(schema.users)
    .values({ username: 'tester', email: 'tester@example.com' })
    .returning();
  const [org] = await db.insert(schema.organizations).values({ name: 'Org One' }).returning();
  const [book] = await db
    .insert(schema.books)
    .values({ code: 'LUK', eng_display_name: 'Luke' })
    .returning();
  const [bible] = await db
    .insert(schema.bibles)
    .values({ languageId: language.id, name: 'Source Bible', abbreviation: 'SRC' })
    .returning();
  const [pericopeSet] = await db
    .insert(schema.pericope_sets)
    .values({ name: 'Default Pericopes' })
    .returning();
  const [project] = await db
    .insert(schema.projects)
    .values({
      name: 'Luke Project',
      sourceLanguage: language.id,
      targetLanguage: language.id,
      organization: org.id,
      sourceBibleId: bible.id,
      pericopeSetId: pericopeSet.id,
      createdBy: user.id,
    })
    .returning();
  const [unit] = await db
    .insert(schema.project_units)
    .values({ projectId: project.id, name: 'Unit 1' })
    .returning();
  const [verse] = await db
    .insert(schema.bible_texts)
    .values({ bibleId: bible.id, bookId: book.id, chapterNumber: 4, verseNumber: 3, text: 'Verse' })
    .returning();
  await db.insert(schema.bible_books).values({ bibleId: bible.id, bookId: book.id });
  await db
    .insert(schema.project_unit_bible_books)
    .values({ projectUnitId: unit.id, bibleId: bible.id, bookId: book.id });
  const [assignment] = await db
    .insert(schema.chapter_assignments)
    .values({
      projectUnitId: unit.id,
      bibleId: bible.id,
      bookId: book.id,
      chapterNumber: 4,
      status: 'community_check',
      assignedUserId: user.id,
    })
    .returning();
  const [storageObject] = await db
    .insert(schema.storage_objects)
    .values({ bucket: 'test-bucket', key: 'comments/unit-1/audio.webm' })
    .returning();

  return { assignment, pericopeSet, storageObject, user, verse };
}

describe('comment_threads and comments schema', () => {
  it('accepts comments as activeLeftTab in editorStateResourcesSchema', () => {
    const parsed = editorStateResourcesSchema.safeParse({
      activeResource: 'dbl',
      bookCode: 'LUK',
      chapterNumber: 4,
      verseNumber: 3,
      languageCode: 'eng',
      tabStatus: true,
      activeLeftTab: 'comments',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data?.activeLeftTab).toBe('comments');
    }
  });

  it('applies full migrations including 0043_add_verse_comments and enforces constraints', async () => {
    const client = new PGlite();
    try {
      const database = drizzle(client, { schema });
      await migrate(database, {
        migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
      });
      const seeded = await seedMinimalHierarchy(database);

      await client.exec("SET TIME ZONE 'Asia/Kolkata'");
      const before = Date.now();
      const [thread] = await database
        .insert(schema.comment_threads)
        .values({
          chapterAssignmentId: seeded.assignment.id,
          workflowStage: 'community_check',
          targetType: 'verse',
          bibleTextId: seeded.verse.id,
          startChapterNumber: 4,
          startVerseNumber: 3,
          endChapterNumber: 4,
          endVerseNumber: 3,
        })
        .returning();

      await database.insert(schema.comments).values({
        threadId: thread.id,
        isTopLevel: true,
        authorId: seeded.user.id,
        authorRole: 'translator',
        mediaType: 'text',
        body: 'First feedback',
      });

      // Second top-level comment on same thread must violate partial unique index
      await expect(
        database.insert(schema.comments).values({
          threadId: thread.id,
          isTopLevel: true,
          authorId: seeded.user.id,
          authorRole: 'observer',
          mediaType: 'text',
          body: 'Duplicate top-level',
        })
      ).rejects.toThrow();

      // Blank text comment must violate media payload check constraint
      await expect(
        database.insert(schema.comments).values({
          threadId: thread.id,
          isTopLevel: false,
          authorId: seeded.user.id,
          authorRole: 'observer',
          mediaType: 'text',
          body: '   ',
        })
      ).rejects.toThrow();

      // Pericope thread without pericope_number must violate target check constraint
      await expect(
        database.insert(schema.comment_threads).values({
          chapterAssignmentId: seeded.assignment.id,
          workflowStage: 'community_check',
          targetType: 'pericope',
          pericopeSetId: seeded.pericopeSet.id,
          startChapterNumber: 4,
          startVerseNumber: 38,
          endChapterNumber: 4,
          endVerseNumber: 44,
        })
      ).rejects.toThrow();

      for (const values of [
        { startVerseNumber: 0 },
        { endVerseNumber: 5 },
        { endChapterNumber: 3 },
        { resolvedAt: new Date() },
        { resolvedBy: seeded.user.id },
      ]) {
        const { id: _id, ...valid } = thread;
        await expect(
          database.insert(schema.comment_threads).values({ ...valid, ...values })
        ).rejects.toThrow();
      }
      for (const body of ['\n\t ', '']) {
        await expect(
          database.insert(schema.comments).values({
            threadId: thread.id,
            authorId: seeded.user.id,
            authorRole: 'observer',
            body,
          })
        ).rejects.toThrow();
      }

      // Audio comment referencing storage_object_id succeeds
      await database.insert(schema.comments).values({
        threadId: thread.id,
        isTopLevel: false,
        authorId: seeded.user.id,
        authorRole: 'peer_checker',
        mediaType: 'audio',
        storageObjectId: seeded.storageObject.id,
        contentType: 'audio/webm',
        sizeBytes: 1024,
        durationSeconds: 4.5,
      });

      await client.exec("SET TIME ZONE 'America/New_York'");
      const rows = await database.select().from(schema.comments).orderBy(schema.comments.id);
      expect(rows.map((row) => [row.threadId, row.isTopLevel, row.mediaType])).toEqual([
        [thread.id, true, 'text'],
        [thread.id, false, 'audio'],
      ]);
      for (const row of [thread, ...rows]) {
        expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(row.createdAt.getTime()).toBeLessThanOrEqual(Date.now());
      }
      const reply = rows[1]!;
      const { id: _id, ...audio } = reply;
      for (const invalid of [
        { body: 'mixed' },
        { sizeBytes: null },
        { contentType: null },
        { durationSeconds: 0 },
      ]) {
        await expect(
          database.insert(schema.comments).values({ ...audio, ...invalid })
        ).rejects.toThrow();
      }
      const resolvedAt = new Date('2026-10-28T13:00:00Z');
      await database.update(schema.comment_threads).set({ resolvedAt, resolvedBy: seeded.user.id });
      await client.exec("SET TIME ZONE 'UTC'");
      const [resolved] = await database.select().from(schema.comment_threads);
      expect(resolved.createdAt).toEqual(thread.createdAt);
      expect(resolved.resolvedAt).toEqual(resolvedAt);

      await database.delete(schema.comment_threads);
      expect(await database.select().from(schema.comments)).toHaveLength(0);
      await expect(database.insert(schema.comments).values(audio)).rejects.toThrow();
    } finally {
      await client.close();
    }
  }, 60000);
});
