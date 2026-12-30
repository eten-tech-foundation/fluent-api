import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { createTestSchema, migrationStatements } from '@/db/testing/create-catalogue-schema';
import * as projectChapterAssignmentsRepo from '@/domains/projects/chapter-assignments/project-chapter-assignments.repository';
import * as projectChapterAssignmentsService from '@/domains/projects/chapter-assignments/project-chapter-assignments.service';
import * as verseAudioRepo from '@/domains/verse-audio/verse-audio.repository';
import { deleteRecording, resolveConflict } from '@/domains/verse-audio/verse-audio.service';
import { ErrorCode } from '@/lib/types';

import {
  getAssignmentsProgress,
  hasConflictRollupSql,
  submitChapterAssignment,
  updateChapterAssignment,
} from '../chapter-assignments.service';
import { CHAPTER_ASSIGNMENT_STATUS } from '../chapter-assignments.types';

// A conflict at chapter level (#553), on the real services, repositories and the real
// migration 0043 trigger, over PGlite. Verse audio rows are seeded directly: how a
// conflict opens is #552's job and is tested there.
const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const dbSchema = await import('@/db/schema');
  const client = new PGlite();
  return { client, database: drizzle(client, { schema: dbSchema }) };
});

vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/audio-storage', () => ({
  audioBlobName: vi.fn(),
  audioBucket: vi.fn(() => 'verse-audio'),
  deleteVerseAudio: vi.fn(async () => {}),
  generateAudioDownloadUrl: vi.fn(async (key: string) => `https://r2.example/${key}`),
  uploadVerseAudio: vi.fn(async () => {}),
}));
vi.mock('@/domains/ai-suggestions/ai-suggestions.service', () => ({
  handleChapterAssigned: vi.fn(),
}));
vi.mock('@/domains/projects/users/project-users.service', () => ({
  resolveIsProjectMember: vi.fn(),
}));
// Which projects a user belongs to is role plumbing, not what this test is about.
vi.mock('@/domains/users/projects/user-projects.service', () => ({
  getProjectsByUserId: vi.fn(async () => ({ ok: true, data: [{ id: 1 }] })),
}));

const PROJECT = 1;
const UNIT = 10;
const OWNER = 5;
const LOSER = 6;
const PM = 7;
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const SINCE = new Date('2021-01-01T00:00:00Z');

describe('chapter-level conflict (PGlite)', () => {
  let chapterId: number;
  let verseOne: number;
  let verseTwo: number;

  async function chapter() {
    const [row] = await database
      .select()
      .from(schema.chapter_assignments)
      .where(eq(schema.chapter_assignments.id, chapterId));
    return row;
  }

  /** Pushes updatedAt into the past, so the next change is the only thing that moves it. */
  async function ageChapter() {
    await database
      .update(schema.chapter_assignments)
      .set({ updatedAt: LONG_AGO })
      .where(eq(schema.chapter_assignments.id, chapterId));
  }

  /** A recorded passage with the owner's take active and the loser's as an alternate. */
  async function seedRecording(
    bibleTextId: number,
    conflictStatus: 'clean' | 'conflict' | 'resolved'
  ) {
    const [recording] = await database
      .insert(schema.verse_audio_recordings)
      .values({
        projectUnitId: UNIT,
        bibleTextId,
        uploadedBy: OWNER,
        contentType: 'audio/mp4',
        sizeBytes: 3,
        conflictStatus,
      })
      .returning();
    const [ownerTake, loserTake] = await database
      .insert(schema.verse_audio_takes)
      .values(
        [OWNER, LOSER].map((uploadedBy) => ({
          recordingId: recording.id,
          uploadedBy,
          contentType: 'audio/mp4',
          sizeBytes: 3,
          contentHash: `${bibleTextId}-${uploadedBy}`.padEnd(64, '0'),
        }))
      )
      .returning();
    await database
      .update(schema.verse_audio_recordings)
      .set({ activeTakeId: ownerTake.id })
      .where(eq(schema.verse_audio_recordings.id, recording.id));
    return {
      recordingId: recording.id,
      versionToken: recording.versionToken,
      ownerTake,
      loserTake,
    };
  }

  /** The PM picks the loser's take for a passage, the way POST .../resolve does. */
  async function resolveWithLoserTake(
    recording: Awaited<ReturnType<typeof seedRecording>>,
    bibleTextId: number
  ) {
    const result = await resolveConflict({
      projectUnitId: UNIT,
      bibleTextId,
      takeId: recording.loserTake.id,
    });
    if (!result.ok) throw new Error(`resolve failed: ${result.error.code}`);
  }

  async function memberListEntry(updatedAfter?: Date) {
    const result = await projectChapterAssignmentsRepo.getByProjects(
      [PROJECT],
      [],
      updatedAfter,
      hasConflictRollupSql()
    );
    if (!result.ok) throw new Error('member list failed');
    return result.data.find((row) => row.id === chapterId);
  }

  async function ownerListHasConflict() {
    const result = await getAssignmentsProgress({ assignedUserId: OWNER });
    if (!result.ok) throw new Error('progress list failed');
    return result.data.find((row) => row.assignmentId === chapterId)?.hasConflict;
  }

  beforeAll(async () => {
    await createTestSchema(client, schema);
    for (const statement of migrationStatements('0043_chapter_updated_at_on_verse_conflict.sql')) {
      await client.exec(statement);
    }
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
    [verseOne, verseTwo] = texts.map((text) => text.id);
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    await database.delete(schema.verse_audio_takes);
    await database.delete(schema.verse_audio_recordings);
    await database.delete(schema.chapter_assignment_snapshots);
    await database.delete(schema.chapter_assignment_status_history);
    await database.delete(schema.chapter_assignment_assigned_user_history);
    await database.delete(schema.chapter_assignments);
    // Maria's chapter, with the loser's claim flagged, as after a lost self-claim.
    const [row] = await database
      .insert(schema.chapter_assignments)
      .values({
        projectUnitId: UNIT,
        bibleId: 1,
        bookId: 1,
        chapterNumber: 1,
        status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
        assignedUserId: OWNER,
        hasClaimConflict: true,
        claimConflictUserId: LOSER,
      })
      .returning();
    chapterId = row.id;
    await ageChapter();
  });

  afterAll(async () => {
    await client.close();
  });

  describe('the chapter updatedAt follows the conflict (trigger, migration 0043)', () => {
    it('moves when a passage goes into conflict', async () => {
      const recording = await seedRecording(verseOne, 'clean');
      await ageChapter();

      const flagged = await verseAudioRepo.flagConflictKeepingActive(recording.recordingId, {
        expectedVersionToken: recording.versionToken,
      });

      expect(flagged.ok).toBe(true);
      expect((await chapter()).updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });

    it('moves when a recording is first stored already in conflict', async () => {
      await seedRecording(verseOne, 'conflict');

      expect((await chapter()).updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });

    it('moves when a conflicted recording is deleted', async () => {
      await seedRecording(verseOne, 'conflict');
      await ageChapter();

      await database
        .delete(schema.verse_audio_recordings)
        .where(eq(schema.verse_audio_recordings.bibleTextId, verseOne));

      expect((await chapter()).updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });

    it('stays put for writes that leave the conflict status alone', async () => {
      const clean = await seedRecording(verseOne, 'clean');
      await ageChapter();

      await database
        .update(schema.verse_audio_recordings)
        .set({ sizeBytes: 99 })
        .where(eq(schema.verse_audio_recordings.id, clean.recordingId));
      await seedRecording(verseTwo, 'clean');
      await database
        .delete(schema.verse_audio_recordings)
        .where(eq(schema.verse_audio_recordings.id, clean.recordingId));

      expect((await chapter()).updatedAt).toEqual(LONG_AGO);
    });
  });

  describe('resolve clears the claim flags (items 1 and 2)', () => {
    it('clears both flags and moves updatedAt when the last conflicted passage is resolved', async () => {
      const recording = await seedRecording(verseOne, 'conflict');
      await ageChapter();

      await resolveWithLoserTake(recording, verseOne);

      const after = await chapter();
      expect(after.hasClaimConflict).toBe(false);
      expect(after.claimConflictUserId).toBeNull();
      expect(after.updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });

    it('leaves the owner, the peer checker and the stage alone', async () => {
      const recording = await seedRecording(verseOne, 'conflict');

      await resolveWithLoserTake(recording, verseOne);

      const after = await chapter();
      expect(after.assignedUserId).toBe(OWNER);
      expect(after.peerCheckerId).toBeNull();
      expect(after.status).toBe(CHAPTER_ASSIGNMENT_STATUS.DRAFT);
    });

    it('keeps the flags while another passage of the chapter is still in conflict', async () => {
      const first = await seedRecording(verseOne, 'conflict');
      await seedRecording(verseTwo, 'conflict');
      await ageChapter();

      await resolveWithLoserTake(first, verseOne);

      const after = await chapter();
      expect(after.hasClaimConflict).toBe(true);
      expect(after.claimConflictUserId).toBe(LOSER);
      // The passage did change state, so the chapter is still announced as changed.
      expect(after.updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });

    it('clears the flags once the second passage is resolved too', async () => {
      const first = await seedRecording(verseOne, 'conflict');
      const second = await seedRecording(verseTwo, 'conflict');

      await resolveWithLoserTake(first, verseOne);
      await resolveWithLoserTake(second, verseTwo);

      expect((await chapter()).hasClaimConflict).toBe(false);
    });

    it('does not touch the chapter when the passage is not in conflict', async () => {
      const clean = await seedRecording(verseOne, 'clean');

      const result = await resolveConflict({
        projectUnitId: UNIT,
        bibleTextId: verseOne,
        takeId: clean.loserTake.id,
      });

      expect(result.ok).toBe(false);
      expect((await chapter()).hasClaimConflict).toBe(true);
    });
  });

  describe('deleting a conflicted recording ends the conflict like a resolve does', () => {
    it('clears both flags and moves updatedAt when the last conflicted passage is deleted', async () => {
      await seedRecording(verseOne, 'conflict');
      await ageChapter();

      const result = await deleteRecording(UNIT, verseOne);

      expect(result.ok).toBe(true);
      const after = await chapter();
      expect(after.hasClaimConflict).toBe(false);
      expect(after.claimConflictUserId).toBeNull();
      expect(after.updatedAt!.getTime()).toBeGreaterThan(LONG_AGO.getTime());
      expect(await ownerListHasConflict()).toBe(false);
    });

    it('keeps the flags while another passage of the chapter is still in conflict', async () => {
      await seedRecording(verseOne, 'conflict');
      await seedRecording(verseTwo, 'conflict');

      await deleteRecording(UNIT, verseOne);

      const after = await chapter();
      expect(after.hasClaimConflict).toBe(true);
      expect(after.claimConflictUserId).toBe(LOSER);
    });

    it('leaves the flags alone when the deleted passage was not in conflict', async () => {
      await seedRecording(verseOne, 'clean');

      await deleteRecording(UNIT, verseOne);

      const after = await chapter();
      expect(after.hasClaimConflict).toBe(true);
      expect(after.claimConflictUserId).toBe(LOSER);
    });
  });

  it('still clears the flags when the PM reassigns the chapter, with a conflict open', async () => {
    await seedRecording(verseOne, 'conflict');

    const result = await updateChapterAssignment(chapterId, {
      assignedUserId: LOSER,
      peerCheckerId: PM,
    });

    expect(result.ok).toBe(true);
    const after = await chapter();
    expect(after.assignedUserId).toBe(LOSER);
    expect(after.hasClaimConflict).toBe(false);
    expect(after.claimConflictUserId).toBeNull();
  });

  describe('the general list carries the conflict (items 3 and S9)', () => {
    it('answers hasConflict with the same value as the per-user list', async () => {
      expect((await memberListEntry())?.hasConflict).toBe(false);
      expect(await ownerListHasConflict()).toBe(false);

      await seedRecording(verseOne, 'conflict');

      expect((await memberListEntry())?.hasConflict).toBe(true);
      expect(await ownerListHasConflict()).toBe(true);
    });

    it('puts hasConflict on the rows GET /self/chapter-assignments/all returns', async () => {
      const recording = await seedRecording(verseOne, 'conflict');
      const listed = async () => {
        const result = await projectChapterAssignmentsService.getChapterAssignmentsByUserId(PM);
        if (!result.ok) throw new Error('list failed');
        return result.data.find((row) => row.chapterAssignmentId === chapterId);
      };

      expect(await listed()).toMatchObject({ hasConflict: true, hasClaimConflict: true });

      await resolveWithLoserTake(recording, verseOne);

      expect(await listed()).toMatchObject({ hasConflict: false, hasClaimConflict: false });
    });

    it('shows someone who is neither owner nor peer checker the conflict, then its end', async () => {
      const recording = await seedRecording(verseOne, 'clean');
      // The bystander's phone already holds the chapter as of SINCE.
      expect(await memberListEntry(SINCE)).toBeUndefined();

      await verseAudioRepo.flagConflictKeepingActive(recording.recordingId, {
        expectedVersionToken: recording.versionToken,
      });

      const opened = await memberListEntry(SINCE);
      expect(opened?.hasConflict).toBe(true);
      expect(opened?.assignedUserId).toBe(OWNER);

      await ageChapter();
      await resolveWithLoserTake(recording, verseOne);

      const closed = await memberListEntry(SINCE);
      expect(closed?.hasConflict).toBe(false);
      expect(closed?.hasClaimConflict).toBe(false);
    });
  });

  describe('the advance is refused while a passage is in conflict (items 4 and 5)', () => {
    async function stage() {
      return (await chapter()).status;
    }

    it('refuses with CHAPTER_ASSIGNMENT_HAS_CONFLICT and leaves the stage and history alone', async () => {
      await seedRecording(verseOne, 'conflict');

      const result = await submitChapterAssignment(chapterId, OWNER);

      expect(result).toEqual({
        ok: false,
        error: expect.objectContaining({ code: ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT }),
      });
      expect(await stage()).toBe(CHAPTER_ASSIGNMENT_STATUS.DRAFT);
      expect(await database.select().from(schema.chapter_assignment_snapshots)).toHaveLength(0);
      expect(await database.select().from(schema.chapter_assignment_status_history)).toHaveLength(
        0
      );
    });

    it('refuses the PM in Community Review, where the PM can submit', async () => {
      // In Draft and Peer Check the route already answers 403 to the PM, so only a stage
      // after Peer Check shows that the conflict itself is what stops the PM.
      await database
        .update(schema.chapter_assignments)
        .set({ status: CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW })
        .where(eq(schema.chapter_assignments.id, chapterId));
      await seedRecording(verseOne, 'conflict');

      const result = await submitChapterAssignment(chapterId, PM);

      expect(result).toEqual({
        ok: false,
        error: expect.objectContaining({ code: ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT }),
      });
      expect(await stage()).toBe(CHAPTER_ASSIGNMENT_STATUS.COMMUNITY_REVIEW);
    });

    it('refuses a Peer Check submit too', async () => {
      await database
        .update(schema.chapter_assignments)
        .set({ status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK, peerCheckerId: PM })
        .where(eq(schema.chapter_assignments.id, chapterId));
      await seedRecording(verseOne, 'conflict');

      const result = await submitChapterAssignment(chapterId, PM);

      expect(result.ok).toBe(false);
      expect(await stage()).toBe(CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK);
    });

    it('advances after the PM resolves the last conflict', async () => {
      const recording = await seedRecording(verseOne, 'conflict');
      expect((await submitChapterAssignment(chapterId, OWNER)).ok).toBe(false);

      await resolveWithLoserTake(recording, verseOne);
      const result = await submitChapterAssignment(chapterId, OWNER);

      expect(result.ok).toBe(true);
      expect(await stage()).toBe(CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK);
    });

    it('advances a chapter whose flags are set but whose passages are all clean', async () => {
      await seedRecording(verseOne, 'resolved');

      const result = await submitChapterAssignment(chapterId, OWNER);

      expect(result.ok).toBe(true);
    });

    it('lets a conflicted chapter be reset to Not started', async () => {
      await seedRecording(verseOne, 'conflict');

      const result = await projectChapterAssignmentsService.resetSelectedChapters(PROJECT, [
        chapterId,
      ]);

      expect(result.ok).toBe(true);
      expect(await stage()).toBe(CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED);
    });
  });
});
