import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppPolicyUser } from '@/lib/types';

import * as schema from '@/db/schema';
import { createTestSchema, migrationStatements } from '@/db/testing/create-catalogue-schema';
import {
  deleteRecording,
  deleteTake,
  resolveConflict,
} from '@/domains/verse-audio/verse-audio.service';
import { VERSE_AUDIO_CONFLICT_STATUS } from '@/domains/verse-audio/verse-audio.types';
import { ErrorCode } from '@/lib/types';

import { submitChapterAssignment } from '../chapter-assignments.service';
import { CHAPTER_ASSIGNMENT_STATUS } from '../chapter-assignments.types';
import { LOSER, OWNER, seedChapterWorld, UNIT } from './chapter-assignments-conflict.test-fixtures';

// Deleting the last take of a passage in conflict (#553): nobody is left to resolve it, so
// the conflict ends with the take and the chapter unlocks. Real services, repositories and
// the real migration 0043 trigger, over PGlite.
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

const SCOPE = { orgId: 1, projectId: 1 };

function actorFor(id: number): AppPolicyUser {
  return { id, grants: [{ orgId: 1, projectId: 1, permissions: new Set() }] };
}

describe('deleting the last take of a passage in conflict (PGlite)', () => {
  let chapterId: number;
  let verseOne: number;
  let verseTwo: number;

  async function chapter() {
    const [row] = await database
      .select()
      .from(schema.chapter_assignments)
      .where(eq(schema.chapter_assignments.id, chapterId));
    return row!;
  }

  async function recordingOf(bibleTextId: number) {
    const [row] = await database
      .select()
      .from(schema.verse_audio_recordings)
      .where(eq(schema.verse_audio_recordings.bibleTextId, bibleTextId));
    return row!;
  }

  async function takesOf(recordingId: number) {
    return database
      .select()
      .from(schema.verse_audio_takes)
      .where(eq(schema.verse_audio_takes.recordingId, recordingId));
  }

  /**
   * A passage in conflict. `uploaders` are the people who have a take in it, in order; the
   * first one's take is the primary unless `withPrimary` is false (the loser's lone take
   * of S3, stored with no primary).
   */
  async function seedConflict(bibleTextId: number, uploaders: number[], withPrimary = true) {
    const [recording] = await database
      .insert(schema.verse_audio_recordings)
      .values({
        projectUnitId: UNIT,
        bibleTextId,
        uploadedBy: uploaders[0]!,
        contentType: 'audio/mp4',
        sizeBytes: 3,
        conflictStatus: VERSE_AUDIO_CONFLICT_STATUS.CONFLICT,
      })
      .returning();
    const takes = await database
      .insert(schema.verse_audio_takes)
      .values(
        uploaders.map((uploadedBy) => ({
          recordingId: recording!.id,
          uploadedBy,
          contentType: 'audio/mp4',
          sizeBytes: 3,
          contentHash: `${bibleTextId}-${uploadedBy}`.padEnd(64, '0'),
        }))
      )
      .returning();
    await database
      .update(schema.verse_audio_recordings)
      .set({ activeTakeId: withPrimary ? takes[0]!.id : null })
      .where(eq(schema.verse_audio_recordings.id, recording!.id));
    return { recordingId: recording!.id, takes };
  }

  function remove(takeId: number, bibleTextId: number, uploadedBy: number) {
    return deleteTake({
      projectUnitId: UNIT,
      bibleTextId,
      takeId,
      actor: actorFor(uploadedBy),
      scope: SCOPE,
    });
  }

  beforeAll(async () => {
    await createTestSchema(client, schema);
    for (const statement of migrationStatements('0043_chapter_updated_at_on_verse_conflict.sql')) {
      await client.exec(statement);
    }
    ({ verseOne, verseTwo } = await seedChapterWorld(database));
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
    chapterId = row!.id;
  });

  afterAll(async () => {
    await client.close();
  });

  it('settles a loser who deleted the only take of a passage that has no primary (S3)', async () => {
    const seeded = await seedConflict(verseOne, [LOSER], false);
    expect(await submitChapterAssignment(chapterId, OWNER)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT },
    });

    const result = await remove(seeded.takes[0]!.id, verseOne, LOSER);

    expect(result.ok).toBe(true);
    const after = await recordingOf(verseOne);
    expect(after.conflictStatus).toBe(VERSE_AUDIO_CONFLICT_STATUS.CLEAN);
    expect(after.activeTakeId).toBeNull();
    expect(after.versionToken).toBeGreaterThan(1);
    expect(await takesOf(seeded.recordingId)).toHaveLength(0);
    const settled = await chapter();
    expect(settled.hasClaimConflict).toBe(false);
    expect(settled.claimConflictUserId).toBeNull();
    expect((await submitChapterAssignment(chapterId, OWNER)).ok).toBe(true);
    expect((await chapter()).status).toBe(CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK);
  });

  it('settles the chapter when the last primary take is deleted', async () => {
    const seeded = await seedConflict(verseOne, [OWNER]);

    const result = await remove(seeded.takes[0]!.id, verseOne, OWNER);

    expect(result.ok).toBe(true);
    const after = await recordingOf(verseOne);
    expect(after.conflictStatus).toBe(VERSE_AUDIO_CONFLICT_STATUS.CLEAN);
    expect(after.activeTakeId).toBeNull();
    expect((await chapter()).hasClaimConflict).toBe(false);
    expect((await submitChapterAssignment(chapterId, OWNER)).ok).toBe(true);
  });

  it('keeps the conflict and the lock when an alternate is deleted and another take remains', async () => {
    const seeded = await seedConflict(verseOne, [OWNER, LOSER]);

    const result = await remove(seeded.takes[1]!.id, verseOne, LOSER);

    expect(result.ok).toBe(true);
    const after = await recordingOf(verseOne);
    expect(after.conflictStatus).toBe(VERSE_AUDIO_CONFLICT_STATUS.CONFLICT);
    expect(after.activeTakeId).toBe(seeded.takes[0]!.id);
    expect((await chapter()).hasClaimConflict).toBe(true);
    expect(await submitChapterAssignment(chapterId, OWNER)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT },
    });
  });

  it('keeps the claim flags and the lock while another passage is still in conflict', async () => {
    const lone = await seedConflict(verseOne, [OWNER]);
    await seedConflict(verseTwo, [OWNER, LOSER]);

    await remove(lone.takes[0]!.id, verseOne, OWNER);

    expect((await recordingOf(verseOne)).conflictStatus).toBe(VERSE_AUDIO_CONFLICT_STATUS.CLEAN);
    expect((await chapter()).hasClaimConflict).toBe(true);
    expect(await submitChapterAssignment(chapterId, OWNER)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.CHAPTER_ASSIGNMENT_HAS_CONFLICT },
    });
  });

  describe('when the chapter cannot be settled, the passage is not changed either', () => {
    // A trigger that fails the moment the claim flags are cleared stands in for any database
    // error in the chapter step. The passage write and the chapter write share one transaction,
    // so the passage has to come back untouched.
    beforeAll(async () => {
      await client.exec(`
        CREATE FUNCTION fail_claim_flag_clear() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'chapter settle failed'; END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_claim_flag_clear
        BEFORE UPDATE OF has_claim_conflict ON chapter_assignments
        FOR EACH ROW WHEN (OLD.has_claim_conflict AND NOT NEW.has_claim_conflict)
        EXECUTE FUNCTION fail_claim_flag_clear();
      `);
    });

    afterAll(async () => {
      await client.exec(`
        DROP TRIGGER trg_fail_claim_flag_clear ON chapter_assignments;
        DROP FUNCTION fail_claim_flag_clear();
      `);
    });

    it('keeps the last take and the conflict when deleting the take fails to settle the chapter', async () => {
      const seeded = await seedConflict(verseOne, [OWNER]);

      const result = await remove(seeded.takes[0]!.id, verseOne, OWNER);

      expect(result.ok).toBe(false);
      expect((await recordingOf(verseOne)).conflictStatus).toBe(
        VERSE_AUDIO_CONFLICT_STATUS.CONFLICT
      );
      expect(await takesOf(seeded.recordingId)).toHaveLength(1);
      expect((await chapter()).hasClaimConflict).toBe(true);
    });

    it('keeps the recording when deleting it fails to settle the chapter', async () => {
      const seeded = await seedConflict(verseOne, [OWNER, LOSER]);

      const result = await deleteRecording(UNIT, verseOne);

      expect(result.ok).toBe(false);
      expect((await recordingOf(verseOne)).conflictStatus).toBe(
        VERSE_AUDIO_CONFLICT_STATUS.CONFLICT
      );
      expect(await takesOf(seeded.recordingId)).toHaveLength(2);
    });

    it('keeps the conflict open when resolving it fails to settle the chapter', async () => {
      const seeded = await seedConflict(verseOne, [OWNER, LOSER]);
      const before = await recordingOf(verseOne);

      const result = await resolveConflict({
        projectUnitId: UNIT,
        bibleTextId: verseOne,
        takeId: seeded.takes[1]!.id,
      });

      expect(result.ok).toBe(false);
      const after = await recordingOf(verseOne);
      expect(after.conflictStatus).toBe(VERSE_AUDIO_CONFLICT_STATUS.CONFLICT);
      expect(after.activeTakeId).toBe(before.activeTakeId);
      expect(after.versionToken).toBe(before.versionToken);
    });
  });
});
