import { eq } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PolicyChapterAssignment } from '@/domains/chapter-assignments/chapter-assignments.policy';

import { db } from '@/db';
import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import { ChapterAssignmentPolicy } from '@/domains/chapter-assignments/chapter-assignments.policy';
import { CHAPTER_ASSIGNMENT_STATUS } from '@/domains/chapter-assignments/chapter-assignments.types';
import { PERMISSIONS } from '@/lib/permissions';
import { ErrorCode, ok } from '@/lib/types';

import type { UploadTurnContext, VerseAudioGranularity } from './verse-audio.types';

import { uploadRangeRecording } from './verse-audio.range.service';
import {
  deleteRecording,
  deleteTake,
  getRecording,
  listChapterRecordings,
  resolveConflict,
  uploadRecording,
} from './verse-audio.service';

// A verse and a pericope are different types (#554, S4): both are kept, each is primary
// in its own recording, and only takes of the same type conflict. Runs the production
// services and repositories on PGlite, with the unique index the schema defines.
const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/audio-storage', () => ({
  audioBlobName: vi.fn(
    (unitId: number, textId: number, hash: string) => `unit-${unitId}/text-${textId}/${hash}`
  ),
  audioBucket: vi.fn(() => 'verse-audio'),
  deleteVerseAudio: vi.fn(async () => {}),
  generateAudioDownloadUrl: vi.fn(async (key: string) => `https://r2.example/${key}?sig=x`),
  uploadVerseAudio: vi.fn(async () => {}),
}));
vi.mock('@/domains/user-roles/user-roles.service', () => ({ getGrantsByUserId: vi.fn() }));
vi.mock('@/domains/projects/users/project-users.service', () => ({
  resolveIsProjectMember: vi.fn(async () => true),
}));

const { getGrantsByUserId } = await import('@/domains/user-roles/user-roles.service');

const STAGES = [
  { defaultName: 'not_started' },
  { defaultName: 'draft' },
  { defaultName: 'peer_check' },
  { defaultName: 'community_review' },
  { defaultName: 'complete' },
];

describe('verse and pericope are kept side by side (#554, PGlite)', () => {
  let orgId: number;
  let projectId: number;
  let projectUnitId: number;
  let bibleId: number;
  let bookId: number;
  let maria: number;
  let joao: number;
  const verseId: Record<number, number> = {};

  const translatorGrants = () => [
    { orgId, projectId, permissions: new Set([PERMISSIONS.CONTENT_UPDATE]) },
  ];

  // Maria owns the chapter in Draft: it is her turn, not João's.
  const draft = (): PolicyChapterAssignment => ({
    organizationId: orgId,
    projectId,
    assignedUserId: maria,
    peerCheckerId: null,
    status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
  });

  function turnFor(userId: number): UploadTurnContext {
    const assignment = draft();
    const uploaderHasTurn = ChapterAssignmentPolicy.edit(
      { id: userId, grants: translatorGrants() },
      assignment,
      true,
      STAGES
    );
    return { assignment, stages: STAGES, uploaderHasTurn };
  }

  async function uploadVerse(userId: number, verse: number, audio: string) {
    const result = await uploadRecording({
      projectUnitId,
      bibleTextId: verseId[verse],
      uploadedBy: userId,
      contentType: 'audio/mp4',
      data: Buffer.from(audio),
      durationSeconds: 1,
      turn: turnFor(userId),
    });
    if (!result.ok) throw new Error(`verse upload failed: ${result.error.code}`);
    return result.data;
  }

  async function uploadPericope(userId: number, start: number, end: number, audio: string) {
    const result = await uploadRangeRecording({
      projectUnitId,
      bibleTextId: verseId[start],
      uploadedBy: userId,
      contentType: 'audio/mp4',
      data: Buffer.from(audio),
      durationSeconds: 1,
      turn: turnFor(userId),
      granularity: 'pericope',
      startChapter: 1,
      startVerse: start,
      endChapter: 1,
      endVerse: end,
    });
    if (!result.ok) throw new Error(`pericope upload failed: ${result.error.code}`);
    return result.data;
  }

  async function listItems() {
    const listed = await listChapterRecordings(projectUnitId, bibleId, bookId, 1);
    if (!listed.ok) throw new Error('list failed');
    return listed.data;
  }

  function stateOf(
    item: {
      granularity: VerseAudioGranularity;
      conflictStatus: string;
      activeTakeId: number | null;
    },
    expected: { granularity: VerseAudioGranularity; conflictStatus: string; activeTakeId: number }
  ) {
    expect({
      granularity: item.granularity,
      conflictStatus: item.conflictStatus,
      activeTakeId: item.activeTakeId,
    }).toEqual(expected);
  }

  beforeAll(async () => {
    await createTestSchema(client, {
      organizations: schema.organizations,
      languages: schema.languages,
      authUser: schema.authUser,
      authSession: schema.authSession,
      users: schema.users,
      pericope_sets: schema.pericope_sets,
      projects: schema.projects,
      project_units: schema.project_units,
      books: schema.books,
      bibles: schema.bibles,
      bible_texts: schema.bible_texts,
      project_unit_bible_books: schema.project_unit_bible_books,
      chapter_assignments: schema.chapter_assignments,
      bible_provider_resources: schema.bible_provider_resources,
      storage_objects: schema.storage_objects,
      verse_audio_recordings: schema.verse_audio_recordings,
      verse_audio_takes: schema.verse_audio_takes,
      bibleProviderEnum: schema.bibleProviderEnum,
      resourceProviderEnum: schema.resourceProviderEnum,
      ttsLicenseStatusEnum: schema.ttsLicenseStatusEnum,
      projectStatusEnum: schema.projectStatusEnum,
      projectAssignmentStatusEnum: schema.projectAssignmentStatusEnum,
      milestoneTypeEnum: schema.milestoneTypeEnum,
      scriptDirectionEnum: schema.scriptDirectionEnum,
      userStatusEnum: schema.userStatusEnum,
      verseAudioConflictStatusEnum: schema.verseAudioConflictStatusEnum,
      verseAudioGranularityEnum: schema.verseAudioGranularityEnum,
    });
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(getGrantsByUserId).mockImplementation(async () => ok(translatorGrants()));

    await database.delete(schema.verse_audio_takes);
    await database.delete(schema.verse_audio_recordings);
    await database.delete(schema.chapter_assignments);
    await database.delete(schema.project_unit_bible_books);
    await database.delete(schema.storage_objects);
    await database.delete(schema.bible_texts);
    await database.delete(schema.bibles);
    await database.delete(schema.books);
    await database.delete(schema.project_units);
    await database.delete(schema.projects);
    await database.delete(schema.users);
    await database.delete(schema.languages);
    await database.delete(schema.organizations);

    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `ut-org-${suffix}` })
      .returning();
    orgId = org.id;
    const [language] = await db
      .insert(schema.languages)
      .values({ langName: `ut-lang-${suffix}` })
      .returning();
    const users = await db
      .insert(schema.users)
      .values(
        ['maria', 'joao'].map((name) => ({
          username: `${name}-${suffix}`,
          email: `${name}-${suffix}@example.test`,
        }))
      )
      .returning();
    [maria, joao] = users.map((u) => u.id);
    const [project] = await db
      .insert(schema.projects)
      .values({
        name: `ut-project-${suffix}`,
        sourceLanguage: language.id,
        targetLanguage: language.id,
        organization: org.id,
      })
      .returning();
    projectId = project.id;
    const [unit] = await db
      .insert(schema.project_units)
      .values({ projectId: project.id })
      .returning();
    projectUnitId = unit.id;
    await db.insert(schema.books).values({ code: 'MAT', eng_display_name: 'Matthew' });
    const [book] = await db.select().from(schema.books).where(eq(schema.books.code, 'MAT'));
    const [bible] = await db
      .insert(schema.bibles)
      .values({
        languageId: language.id,
        name: `ut-bible-${suffix}`,
        abbreviation: `u${suffix.slice(0, 8)}`,
      })
      .returning();
    bibleId = bible.id;
    bookId = book.id;
    for (const verse of [1, 2, 3, 4, 5, 6]) {
      const [text] = await db
        .insert(schema.bible_texts)
        .values({
          bibleId: bible.id,
          bookId: book.id,
          chapterNumber: 1,
          verseNumber: verse,
          text: `Source verse ${verse}`,
        })
        .returning();
      verseId[verse] = text.id;
    }
    // The upload re-reads the chapter's turn (#552), so the chapter must exist: Maria owns it in Draft.
    await db.insert(schema.project_unit_bible_books).values({
      projectUnitId: unit.id,
      bibleId: bible.id,
      bookId: book.id,
    });
    await db.insert(schema.chapter_assignments).values({
      projectUnitId: unit.id,
      bibleId: bible.id,
      bookId: book.id,
      chapterNumber: 1,
      assignedUserId: maria,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
    });
  });

  afterAll(async () => {
    await client.close();
  });

  it('keeps both as primary when the verse is the first verse of the pericope, verse first', async () => {
    const verse = await uploadVerse(maria, 1, 'maria-verse-1');
    const pericope = await uploadPericope(joao, 1, 5, 'joao-pericope-1-5');

    // Same project unit and bible text, two recordings: one per type.
    expect(pericope.id).not.toBe(verse.id);
    const items = await listItems();
    expect(items.items).toHaveLength(2);
    const byType = Object.fromEntries(items.items.map((i) => [i.granularity, i]));
    stateOf(byType.verse, {
      granularity: 'verse',
      conflictStatus: 'clean',
      activeTakeId: verse.takeId!,
    });
    // João has no turn, so his pericope opens its own conflict under the #552 rule; the
    // verse is not dragged into it by the type difference.
    stateOf(byType.pericope, {
      granularity: 'pericope',
      conflictStatus: 'conflict',
      activeTakeId: pericope.takeId!,
    });
    expect(items.hasConflict).toBe(true);
  });

  it('keeps both as primary when the pericope arrives first, and each stays clean for the owner', async () => {
    const pericope = await uploadPericope(maria, 1, 5, 'maria-pericope-1-5');
    const verse = await uploadVerse(maria, 1, 'maria-verse-1');

    const items = (await listItems()).items;
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.granularity === 'pericope')).toMatchObject({
      conflictStatus: 'clean',
      activeTakeId: pericope.takeId,
    });
    expect(items.find((i) => i.granularity === 'verse')).toMatchObject({
      conflictStatus: 'clean',
      activeTakeId: verse.takeId,
    });
    // Neither upload turned the other take into an alternate of its own recording.
    expect(items.every((i) => i.takes.length === 1)).toBe(true);
  });

  it('does not flag a verse inside a pericope, in either order', async () => {
    await uploadPericope(maria, 1, 5, 'pericope');
    await uploadVerse(maria, 3, 'verse-3');
    expect((await listItems()).items.map((i) => i.conflictStatus)).toEqual(['clean', 'clean']);

    // The other order: the verse is already there when the pericope covering it arrives.
    await database.delete(schema.verse_audio_takes);
    await database.delete(schema.verse_audio_recordings);
    await uploadVerse(maria, 3, 'verse-3');
    await uploadPericope(maria, 1, 5, 'pericope');
    expect((await listItems()).hasConflict).toBe(false);
  });

  it('keeps one user on two devices clean: the verse and the pericope never fight', async () => {
    await uploadVerse(maria, 1, 'phone-verse');
    await uploadPericope(maria, 1, 5, 'tablet-pericope');
    const items = await listItems();
    expect(items.items.map((i) => i.conflictStatus)).toEqual(['clean', 'clean']);
  });

  it('lists the verse before the pericope that starts on it, whichever was recorded first', async () => {
    // The pericope is written first and the later verse before the earlier one, so neither the
    // insertion order nor the id order can produce the expected list by accident.
    await uploadPericope(maria, 1, 5, 'pericope-1-5');
    await uploadVerse(maria, 2, 'verse-2');
    await uploadVerse(maria, 1, 'verse-1');

    const order = (await listItems()).items.map((i) => [i.bibleTextId, i.granularity]);

    expect(order).toEqual([
      [verseId[1], 'verse'],
      [verseId[1], 'pericope'],
      [verseId[2], 'verse'],
    ]);
  });

  it('still flags two overlapping pericopes', async () => {
    await uploadPericope(maria, 1, 5, 'pericope-1-5');
    await uploadPericope(maria, 3, 6, 'pericope-3-6');

    const pericopes = (await listItems()).items.filter((i) => i.granularity === 'pericope');
    expect(pericopes.map((p) => p.conflictStatus)).toEqual(['conflict', 'conflict']);
  });

  it('still flags two takes of the same verse from different people', async () => {
    const mariaTake = await uploadVerse(maria, 1, 'maria');
    const joaoTake = await uploadVerse(joao, 1, 'joao');

    expect(joaoTake.id).toBe(mariaTake.id);
    expect(joaoTake.conflictStatus).toBe('conflict');
    expect(joaoTake.activeTakeId).toBe(mariaTake.takeId);
  });

  it("flags the loser's verse and leaves the winner's pericope clean (S4, two claims)", async () => {
    const pericope = await uploadPericope(maria, 1, 5, 'maria-pericope');
    const verse = await uploadVerse(joao, 1, 'joao-verse');

    const items = (await listItems()).items;
    stateOf(
      items.find((i) => i.granularity === 'verse')!,
      {
        granularity: 'verse',
        conflictStatus: 'conflict',
        activeTakeId: verse.takeId!,
      }
    );
    stateOf(
      items.find((i) => i.granularity === 'pericope')!,
      {
        granularity: 'pericope',
        conflictStatus: 'clean',
        activeTakeId: pericope.takeId!,
      }
    );
  });

  it("resolves the verse's conflict through its take and leaves the pericope alone", async () => {
    await uploadPericope(maria, 1, 5, 'maria-pericope');
    const verse = await uploadVerse(joao, 1, 'joao-verse');

    const resolved = await resolveConflict({
      projectUnitId,
      bibleTextId: verseId[1],
      takeId: verse.takeId!,
    });
    expect(resolved.ok && resolved.data.granularity).toBe('verse');
    expect(resolved.ok && resolved.data.conflictStatus).toBe('resolved');

    const items = (await listItems()).items;
    expect(items.find((i) => i.granularity === 'pericope')?.conflictStatus).toBe('clean');
    expect((await listItems()).hasConflict).toBe(false);
  });

  it("rejects resolving with another type's take", async () => {
    const pericope = await uploadPericope(maria, 1, 5, 'maria-pericope');
    await uploadVerse(joao, 1, 'joao-verse');

    // The pericope's take belongs to the pericope recording; resolve looks at its own row.
    const result = await resolveConflict({
      projectUnitId,
      bibleTextId: verseId[1],
      takeId: pericope.takeId!,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: ErrorCode.VERSE_AUDIO_NOT_IN_CONFLICT },
    });
  });

  it('keeps the same bytes as a verse and as a pericope in their own recordings', async () => {
    const verse = await uploadVerse(maria, 1, 'same-bytes');
    const pericope = await uploadPericope(maria, 1, 5, 'same-bytes');

    expect(pericope.id).not.toBe(verse.id);
    expect(pericope.takeId).not.toBe(verse.takeId);
    expect((await listItems()).items.every((i) => i.conflictStatus === 'clean')).toBe(true);
  });

  it('reads and deletes one recording at a time', async () => {
    const verse = await uploadVerse(maria, 1, 'verse');
    const pericope = await uploadPericope(maria, 1, 5, 'pericope');

    const asVerse = await getRecording(projectUnitId, verseId[1], 'verse');
    const asPericope = await getRecording(projectUnitId, verseId[1], 'pericope');
    const anyType = await getRecording(projectUnitId, verseId[1]);
    expect([asVerse, asPericope, anyType].map((r) => r.ok && r.data.id)).toEqual([
      verse.id,
      pericope.id,
      verse.id,
    ]);

    expect((await deleteRecording(projectUnitId, verseId[1], 'verse')).ok).toBe(true);
    const left = (await listItems()).items;
    expect(left.map((i) => i.id)).toEqual([pericope.id]);
    // Asking without a type now falls back to the pericope that starts here.
    const fallback = await getRecording(projectUnitId, verseId[1]);
    expect(fallback.ok && fallback.data.id).toBe(pericope.id);
  });

  it('deletes a take from its own recording when the verse has both', async () => {
    const verse = await uploadVerse(maria, 1, 'verse');
    const pericope = await uploadPericope(maria, 1, 5, 'pericope');

    const deleted = await deleteTake({
      projectUnitId,
      bibleTextId: verseId[1],
      takeId: pericope.takeId!,
      actor: { id: maria, grants: translatorGrants() },
      scope: { orgId, projectId },
    });
    expect(deleted.ok && deleted.data.id).toBe(pericope.id);
    expect(deleted.ok && deleted.data.activeTakeId).toBeNull();

    const items = (await listItems()).items;
    expect(items.find((i) => i.granularity === 'verse')?.activeTakeId).toBe(verse.takeId);
  });

  it('keeps one recording per verse and type in the database', async () => {
    await uploadVerse(maria, 1, 'verse');
    await uploadPericope(maria, 1, 5, 'pericope');

    const rows = await database.select().from(schema.verse_audio_recordings);
    expect(rows.map((r) => [r.bibleTextId, r.granularity]).sort()).toEqual(
      [
        [verseId[1], 'pericope'],
        [verseId[1], 'verse'],
      ].sort()
    );
    // The unique index is what makes "one primary per type" hold under concurrency.
    await expect(
      database.insert(schema.verse_audio_recordings).values({
        projectUnitId,
        bibleTextId: verseId[1],
        uploadedBy: maria,
        contentType: 'audio/mp4',
        sizeBytes: 1,
        granularity: 'verse',
      })
    ).rejects.toThrow();
  });
});
