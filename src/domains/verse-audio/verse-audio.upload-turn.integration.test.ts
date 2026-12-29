import { and, eq } from 'drizzle-orm';
import { Buffer } from 'node:buffer';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PolicyChapterAssignment } from '@/domains/chapter-assignments/chapter-assignments.policy';

import { db } from '@/db';
import * as schema from '@/db/schema';
import { createTestSchema } from '@/db/testing/create-catalogue-schema';
import { ChapterAssignmentPolicy } from '@/domains/chapter-assignments/chapter-assignments.policy';
import { CHAPTER_ASSIGNMENT_STATUS } from '@/domains/chapter-assignments/chapter-assignments.types';
import { PERMISSIONS } from '@/lib/permissions';
import { ok } from '@/lib/types';

import type { UploadTurnContext, VerseAudioConflictStatus } from './verse-audio.types';

import { uploadRangeRecording } from './verse-audio.range.service';
import { resolveConflict, uploadRecording } from './verse-audio.service';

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
// Every user in these scenarios is a Project Translator on the project. Grants and
// membership come from other domains, so they are stubbed at their service.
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

describe('upload rule (#552, production service on PGlite)', () => {
  let orgId: number;
  let projectId: number;
  let projectUnitId: number;
  let bibleTextId: number;
  let bibleId: number;
  let bookId: number;
  let maria: number;
  let joao: number;
  let reviewer: number;

  const translatorGrants = () => [
    { orgId, projectId, permissions: new Set([PERMISSIONS.CONTENT_UPDATE]) },
  ];

  function chapter(overrides: Partial<PolicyChapterAssignment>): PolicyChapterAssignment {
    return {
      organizationId: orgId,
      projectId,
      assignedUserId: maria,
      peerCheckerId: null,
      status: CHAPTER_ASSIGNMENT_STATUS.DRAFT,
      ...overrides,
    };
  }

  function turnFor(userId: number, assignment: PolicyChapterAssignment): UploadTurnContext {
    const uploaderHasTurn = ChapterAssignmentPolicy.edit(
      { id: userId, grants: translatorGrants() },
      assignment,
      true,
      STAGES
    );
    return { assignment, stages: STAGES, uploaderHasTurn };
  }

  /**
   * The upload reads the chapter from the database on every attempt, so the row has to say
   * what the scenario says. Only owner, peer checker and stage change here; flags stay as they are.
   */
  async function setChapter(assignment: PolicyChapterAssignment) {
    await db
      .insert(schema.project_unit_bible_books)
      .values({ projectUnitId, bibleId, bookId })
      .onConflictDoNothing();
    const chapterKey = and(
      eq(schema.chapter_assignments.projectUnitId, projectUnitId),
      eq(schema.chapter_assignments.bibleId, bibleId),
      eq(schema.chapter_assignments.bookId, bookId),
      eq(schema.chapter_assignments.chapterNumber, 1)
    );
    const fields = {
      assignedUserId: assignment.assignedUserId ?? null,
      peerCheckerId: assignment.peerCheckerId ?? null,
      status: assignment.status as (typeof schema.chapter_assignments.$inferInsert)['status'],
    };
    const [existing] = await db.select().from(schema.chapter_assignments).where(chapterKey);
    if (existing) {
      await db.update(schema.chapter_assignments).set(fields).where(chapterKey);
      return existing.id;
    }
    const [created] = await db
      .insert(schema.chapter_assignments)
      .values({ projectUnitId, bibleId, bookId, chapterNumber: 1, ...fields })
      .returning();
    return created.id;
  }

  /**
   * `assignment` is what the chapter is in the database. `gate` is what the middleware read
   * before the file arrived; it differs when the PM moved the chapter during a slow upload.
   */
  async function upload(
    userId: number,
    audio: string,
    assignment: PolicyChapterAssignment,
    extra: { baseVersionToken?: number; activate?: boolean; gate?: PolicyChapterAssignment } = {}
  ) {
    await setChapter(assignment);
    const { gate, ...options } = extra;
    const result = await uploadRecording({
      projectUnitId,
      bibleTextId,
      uploadedBy: userId,
      contentType: 'audio/mp4',
      data: Buffer.from(audio),
      durationSeconds: 1,
      turn: turnFor(userId, gate ?? assignment),
      ...options,
    });
    if (!result.ok) throw new Error(`upload failed: ${result.error.code}`);
    return result.data;
  }

  /** The chapter row Maria owns, with João's lost claim still flagged. */
  async function insertMariasChapter() {
    const id = await setChapter(chapter({ assignedUserId: maria }));
    await db
      .update(schema.chapter_assignments)
      .set({ hasClaimConflict: true, claimConflictUserId: joao })
      .where(eq(schema.chapter_assignments.id, id));
    return id;
  }

  async function readChapter(id: number) {
    const [row] = await db
      .select()
      .from(schema.chapter_assignments)
      .where(eq(schema.chapter_assignments.id, id));
    return row;
  }

  async function takeCount() {
    const rows = await db.select().from(schema.verse_audio_takes);
    return rows.length;
  }

  async function resolveTo(takeId: number) {
    const result = await resolveConflict({ projectUnitId, bibleTextId, takeId });
    if (!result.ok) throw new Error(`resolve failed: ${result.error.code}`);
    return result.data;
  }

  function expectState(
    data: { activeTakeId: number | null; conflictStatus: VerseAudioConflictStatus },
    activeTakeId: number,
    conflictStatus: VerseAudioConflictStatus
  ) {
    expect({ activeTakeId: data.activeTakeId, conflictStatus: data.conflictStatus }).toEqual({
      activeTakeId,
      conflictStatus,
    });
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
        ['maria', 'joao', 'reviewer'].map((name) => ({
          username: `${name}-${suffix}`,
          email: `${name}-${suffix}@example.test`,
        }))
      )
      .returning();
    [maria, joao, reviewer] = users.map((u) => u.id);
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
    const [text] = await db
      .insert(schema.bible_texts)
      .values({
        bibleId: bible.id,
        bookId: book.id,
        chapterNumber: 1,
        verseNumber: 3,
        text: 'Source verse',
      })
      .returning();
    bibleTextId = text.id;
    bibleId = bible.id;
    bookId = book.id;
  });

  afterAll(async () => {
    await client.close();
  });

  describe('two claims on the same chapter (S2, S3)', () => {
    // Maria won the claim; João lost it and recorded offline.
    const draft = () => chapter({ assignedUserId: maria });

    it("keeps the winner's take and stores the loser's as an alternate, with a conflict (S2)", async () => {
      const mariaTake = await upload(maria, 'maria-1', draft());
      const joaoTake = await upload(joao, 'joao-1', draft());

      expectState(joaoTake, mariaTake.takeId!, 'conflict');
      expect(joaoTake.takeId).not.toBe(mariaTake.takeId);
      expect(joaoTake.versionToken).toBe(mariaTake.versionToken);
      expect(joaoTake.takes.map((t) => t.id)).toContain(joaoTake.takeId);
    });

    it("makes the loser's take primary when it arrives first, and the owner's waits for the PM (S2 reversed, S3, S5)", async () => {
      const joaoTake = await upload(joao, 'joao-1', draft());
      expectState(joaoTake, joaoTake.takeId!, 'conflict');

      const mariaTake = await upload(maria, 'maria-1', draft());
      expectState(mariaTake, joaoTake.takeId!, 'conflict');

      const resolved = await resolveTo(mariaTake.takeId!);
      expectState(resolved, mariaTake.takeId!, 'resolved');
    });

    it('stores an upload without the turn as an alternate with no conflict once the PM resolved', async () => {
      const mariaTake = await upload(maria, 'maria-1', draft());
      await upload(joao, 'joao-1', draft());
      await resolveTo(mariaTake.takeId!);

      const late = await upload(joao, 'joao-2', draft());

      expectState(late, mariaTake.takeId!, 'resolved');
    });

    it("keeps the PM's pick when the owner records again after it", async () => {
      await upload(maria, 'maria-1', draft());
      const joaoTake = await upload(joao, 'joao-1', draft());
      await resolveTo(joaoTake.takeId!);

      const again = await upload(maria, 'maria-2', draft());

      expectState(again, joaoTake.takeId!, 'resolved');
    });

    it("keeps Maria as the chapter owner when the PM picks João's take", async () => {
      const chapterId = await insertMariasChapter();
      await upload(maria, 'maria-1', draft());
      const joaoTake = await upload(joao, 'joao-1', draft());
      const before = await readChapter(chapterId);

      const resolved = await resolveTo(joaoTake.takeId!);

      expectState(resolved, joaoTake.takeId!, 'resolved');
      const after = await readChapter(chapterId);
      // Resolving settles the claim flags (#553) but never the owner or the stage.
      expect(after).toEqual({
        ...before,
        hasClaimConflict: false,
        claimConflictUserId: null,
        updatedAt: after.updatedAt,
      });
      expect(after.assignedUserId).toBe(maria);
    });

    it('stores a non-selected take from the loser without flagging a conflict', async () => {
      const mariaTake = await upload(maria, 'maria-1', draft());

      const joaoTake = await upload(joao, 'joao-1', draft(), { activate: false });

      expectState(joaoTake, mariaTake.takeId!, 'clean');
    });
  });

  describe('reassignment while the former owner was offline', () => {
    it('stores the late take from the former owner as an alternate, with a conflict', async () => {
      const reassigned = chapter({ assignedUserId: maria });
      const mariaTake = await upload(maria, 'maria-1', reassigned);

      const late = await upload(joao, 'joao-1', reassigned);

      expectState(late, mariaTake.takeId!, 'conflict');
    });

    it("lets the new owner record over the former owner's take, with no conflict", async () => {
      const joaoTake = await upload(joao, 'joao-1', chapter({ assignedUserId: joao }));
      const reassigned = chapter({ assignedUserId: maria });

      const mariaTake = await upload(maria, 'maria-1', reassigned);

      expectState(mariaTake, mariaTake.takeId!, 'clean');
      expect(mariaTake.takeId).not.toBe(joaoTake.takeId);
    });

    it('stores the new owner as an alternate with no conflict in a passage the PM resolved', async () => {
      const joaoTake = await upload(joao, 'joao-1', chapter({ assignedUserId: joao }));
      await upload(maria, 'maria-1', chapter({ assignedUserId: joao }));
      await resolveTo(joaoTake.takeId!);

      const mariaTake = await upload(maria, 'maria-2', chapter({ assignedUserId: maria }));

      expectState(mariaTake, joaoTake.takeId!, 'resolved');
    });
  });

  describe('the same account on two devices (S1, S7)', () => {
    it.each([
      ['a current', (token: number) => token],
      ['an old', () => 1],
      ['a missing', () => undefined],
    ])('makes each take primary with %s token, with no conflict', async (_label, tokenFor) => {
      const first = await upload(maria, 'phone-a', chapter({}));

      const second = await upload(maria, 'phone-b', chapter({}), {
        baseVersionToken: tokenFor(first.versionToken),
      });

      expectState(second, second.takeId!, 'clean');
      expect(second.takeId).not.toBe(first.takeId);
    });
  });

  describe('two reviewers in an open Peer Check (S9)', () => {
    const openPeerCheck = () =>
      chapter({ assignedUserId: maria, status: CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK });

    it("lets the first reviewer replace the drafter's take and flags the second", async () => {
      await upload(maria, 'drafter', chapter({}));

      const first = await upload(joao, 'reviewer-1', openPeerCheck());
      expectState(first, first.takeId!, 'clean');

      const second = await upload(reviewer, 'reviewer-2', openPeerCheck());
      expectState(second, first.takeId!, 'conflict');
    });
  });

  describe('the chapter moves while a slow upload is in flight', () => {
    it("keeps the new owner's primary when the chapter moves after the gate", async () => {
      // João's gate ran while the chapter was still his. The PM then gave it to Maria, and her
      // take became primary before João's file landed.
      const mariaTake = await upload(maria, 'maria-1', chapter({ assignedUserId: maria }));

      const joaoTake = await upload(joao, 'joao-1', chapter({ assignedUserId: maria }), {
        gate: chapter({ assignedUserId: joao }),
      });

      expectState(joaoTake, mariaTake.takeId!, 'conflict');
      expect(joaoTake.takeId).not.toBe(mariaTake.takeId);
    });

    it('treats the same upload as a hand-off when the gate was right', async () => {
      const joaoTake = await upload(joao, 'joao-1', chapter({ assignedUserId: joao }));

      const mariaTake = await upload(maria, 'maria-1', chapter({ assignedUserId: maria }), {
        gate: chapter({ assignedUserId: maria }),
      });

      expectState(mariaTake, mariaTake.takeId!, 'clean');
      expect(mariaTake.takeId).not.toBe(joaoTake.takeId);
    });
  });

  describe('an alternate in a resolved passage', () => {
    async function textAt(verseNumber: number) {
      const [text] = await db
        .insert(schema.bible_texts)
        .values({ bibleId, bookId, chapterNumber: 1, verseNumber, text: `Verse ${verseNumber}` })
        .returning();
      return text.id;
    }

    async function conflictOf(textId: number) {
      const [row] = await db
        .select()
        .from(schema.verse_audio_recordings)
        .where(eq(schema.verse_audio_recordings.bibleTextId, textId));
      return row.conflictStatus;
    }

    it('does not flag a neighbouring passage when an alternate lands in a resolved one', async () => {
      const anchorA = await textAt(1);
      const anchorB = await textAt(4);
      const owner = chapter({ assignedUserId: maria });
      const pericope = async (
        userId: number,
        audio: string,
        anchor: { textId: number; startVerse: number },
        endVerse: number
      ) => {
        await setChapter(owner);
        const result = await uploadRangeRecording({
          projectUnitId,
          bibleTextId: anchor.textId,
          uploadedBy: userId,
          contentType: 'audio/mp4',
          data: Buffer.from(audio),
          durationSeconds: 1,
          turn: turnFor(userId, owner),
          granularity: 'pericope',
          startChapter: 1,
          startVerse: anchor.startVerse,
          endChapter: 1,
          endVerse,
        });
        if (!result.ok) throw new Error(`upload failed: ${result.error.code}`);
        return result.data;
      };
      const a = { textId: anchorA, startVerse: 1 };
      const b = { textId: anchorB, startVerse: 4 };

      // A covers 1-3 and the PM resolved it; B covers 4-6 and is clean.
      const aTake = await pericope(maria, 'a-maria', a, 3);
      await pericope(joao, 'a-joao', a, 3);
      const resolved = await resolveConflict({
        projectUnitId,
        bibleTextId: anchorA,
        takeId: aTake.takeId!,
      });
      expect(resolved.ok && resolved.data.conflictStatus).toBe('resolved');
      await pericope(maria, 'b-maria', b, 6);
      expect(await conflictOf(anchorB)).toBe('clean');

      // João has no turn and sends 1-5 into A. It is an alternate in a resolved passage.
      await pericope(joao, 'a-joao-long', a, 5);

      expect(await conflictOf(anchorA)).toBe('resolved');
      expect(await conflictOf(anchorB)).toBe('clean');
    });
  });

  it('does not duplicate a take that is sent again', async () => {
    const first = await upload(joao, 'joao-1', chapter({ assignedUserId: maria }));
    const again = await upload(joao, 'joao-1', chapter({ assignedUserId: maria }));

    expect(again.takeId).toBe(first.takeId);
    expect(await takeCount()).toBe(1);
  });
});
