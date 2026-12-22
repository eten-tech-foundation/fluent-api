import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppPolicyUser } from '@/lib/types';

import { db } from '@/db';
import * as schema from '@/db/schema';
import { getChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import { reclaimOrphanedStorageObjects } from '@/domains/verse-audio/verse-audio.service';
import { deleteVerseAudio } from '@/lib/audio-storage';
import { err, ErrorCode } from '@/lib/types';
import { server } from '@/server/server';

import * as commentsService from './comments.service';
import { seedCommentChapters } from './comments.test-fixtures';
import {
  chapterCommentsResponseSchema,
  chapterCommentSummaryResponseSchema,
  commentThreadResponseSchema,
} from './comments.types';
import './comments.route';

const { client, database } = await vi.hoisted(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { client, database: drizzle(client) };
});

let session: AppPolicyUser | undefined;
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() }, handler: vi.fn() } }));
vi.mock('@/middlewares/authenticate', async () => {
  const { createMiddleware } = await import('hono/factory');
  return {
    authenticate: createMiddleware(async (c, next) => {
      if (session) c.set('user', { ...session, status: 'verified' });
      await next();
    }),
  };
});
vi.mock('@/db', () => ({ db: database }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/env', () => ({
  default: {
    AUDIO_RECLAIM_GRACE_MS: 1000,
    AUDIO_TAKE_RETENTION_MS: 1000,
  },
}));
vi.mock('@/lib/audio-storage', () => ({
  isAudioStorageAvailable: vi.fn(() => true),
  audioBucket: vi.fn(() => 'test-bucket'),
  uploadVerseAudio: vi.fn(async () => {}),
  deleteVerseAudio: vi.fn(async () => {}),
  generateAudioDownloadUrl: vi.fn(async (key: string) => `https://cdn.example.com/${key}`),
}));

describe('comments.service PGlite integration', () => {
  let ch4Id: number;
  let ch5Id: number;
  let translatorUser: AppPolicyUser;
  let observerUser: AppPolicyUser;
  let pmUser: AppPolicyUser;

  beforeAll(async () => {
    await migrate(database, {
      migrationsFolder: fileURLToPath(new URL('../../db/migrations', import.meta.url)),
    });
  }, 60000);

  beforeEach(async () => {
    vi.clearAllMocks();
    session = undefined;
    await database.execute(
      `TRUNCATE TABLE comments, comment_threads, storage_objects, chapter_assignment_status_history, chapter_assignments, project_unit_bible_books, pericope_verses, pericope_sets, project_workflow_stages, project_units, bible_texts, bible_books, bibles, books, projects, user_roles, roles, users, organizations, languages RESTART IDENTITY CASCADE`
    );

    ({ ch4Id, ch5Id, translatorUser, observerUser, pmUser } = await seedCommentChapters(database));
  });

  it('enforces the same permissions and counts over HTTP as in chapter responses', async () => {
    const path = `/chapter-assignments/${ch4Id}/comments`;
    const post = (url: string, body?: object) =>
      server.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    expect((await server.request(path)).status).toBe(401);
    session = observerUser;
    const payload = { targetType: 'verse', verseNumber: 3, body: 'Check the wording' };
    expect(
      (await post(`/chapter-assignments/${ch5Id}/comments`, { ...payload, verseNumber: 1 })).status
    ).toBe(409);
    const created = await post(path, { ...payload, expectedStage: 'community_review' });
    expect(created.status).toBe(201);
    const root = commentThreadResponseSchema.parse(await created.json());
    expect(root).toMatchObject({ canReply: true, canResolve: false, canDeleteThread: false });
    const threadPath = `/comments/threads/${root.id}`;
    expect((await post(`${threadPath}/resolve`)).status).toBe(403);

    session = translatorUser;
    expect((await post(`${threadPath}/replies`, { body: 'I agree' })).status).toBe(201);
    const list = chapterCommentsResponseSchema.parse(await (await server.request(path)).json());
    expect(list.threads[0]).toMatchObject({ canResolve: true, canDeleteThread: true });
    expect(list.threads[0]?.replies).toHaveLength(1);
    const summary = async () =>
      chapterCommentSummaryResponseSchema.parse(
        await (await server.request(`${path}/summary`)).json()
      );
    expect((await summary()).openThreadCount).toBe(1);
    expect((await post(`${threadPath}/resolve`)).status).toBe(200);
    expect((await summary()).openThreadCount).toBe(0);
    session = pmUser;
    expect((await post(`${threadPath}/reopen`)).status).toBe(403);
    session = observerUser;
    expect((await post(`${threadPath}/reopen`)).status).toBe(200);
    expect(
      (await server.request(`/comments/${root.topLevelComment.id}`, { method: 'DELETE' })).status
    ).toBe(409);
    session = pmUser;
    expect((await server.request(threadPath, { method: 'DELETE' })).status).toBe(200);
    expect((await summary()).openThreadCount).toBe(0);
  });

  it('aggregates multiple open threads per target while excluding unrelated neighboring targets', async () => {
    const owner = await getChapterAssignmentWithAuthContext(ch4Id, observerUser.id);
    const neighbor = await getChapterAssignmentWithAuthContext(ch5Id, observerUser.id);
    if (!owner.ok || !neighbor.ok) throw new Error('Expected both assignments');
    for (const verseNumber of [3, 44, 44]) {
      const thread = await commentsService.createCommentThread(owner.data, observerUser, {
        targetType: 'verse',
        verseNumber,
        body: 'Review verse',
      });
      expect(thread.ok).toBe(true);
    }
    const own = await commentsService.getChapterCommentSummary(owner.data, observerUser);
    const other = await commentsService.getChapterCommentSummary(neighbor.data, observerUser);
    expect(own).toMatchObject({ ok: true, data: { openThreadCount: 3, byVerse: { 3: 1, 44: 2 } } });
    if (other.ok) expect(other.data.byAdjacentVerse).not.toHaveProperty('4:3');
    const list = await commentsService.listChapterComments(neighbor.data, observerUser);
    if (!list.ok) throw new Error(list.error.message);
    expect(list.data.adjacentThreads.map((thread) => thread.startVerseNumber)).toEqual([44, 44]);
    expect(list.data.adjacentThreads.every((thread) => thread.canReply)).toBe(true);
    expect(other).toMatchObject({
      ok: true,
      data: { openThreadCount: 0, byAdjacentVerse: { '4:44': 2 } },
    });
  });

  it('supports verse + cross-chapter pericope lifecycle, stage scoping, and read-only ending chapter view', async () => {
    const ch4Ctx = await getChapterAssignmentWithAuthContext(ch4Id, observerUser.id);
    const ch5Ctx = await getChapterAssignmentWithAuthContext(ch5Id, observerUser.id);
    if (!ch4Ctx.ok || !ch5Ctx.ok) throw new Error('Expected both assignments');

    // Chapter 5 is in Draft. Its neighbor is already open for review.
    const draftNote = { targetType: 'verse' as const, verseNumber: 1, body: 'Too early' };
    expect(await commentsService.createCommentThread(ch5Ctx.data, observerUser, draftNote)).toEqual(
      err(ErrorCode.COMMENT_STAGE_READ_ONLY)
    );

    // Observer creates a verse comment in chapter 4 (4:44) while viewing chapter 5 pericope mode
    const v444Thread = await commentsService.createCommentThread(ch5Ctx.data, observerUser, {
      targetType: 'verse',
      targetChapterNumber: 4,
      verseNumber: 44,
      body: 'Cross-chapter verse note',
    });
    if (!v444Thread.ok) throw new Error(v444Thread.error.message);
    expect(v444Thread.data.chapterAssignmentId).toBe(ch4Id);
    expect(v444Thread.data.workflowStage).toBe('community_review');

    // Observer creates a pericope comment on p4_38 (4:44-5:1) -> anchored to ch4 at community_review
    const pericopeThread = await commentsService.createCommentThread(ch5Ctx.data, observerUser, {
      targetType: 'pericope',
      pericopeNumber: 'p4_38',
      body: 'Pericope level feedback',
    });
    if (!pericopeThread.ok) throw new Error(pericopeThread.error.message);
    expect(pericopeThread.data.chapterAssignmentId).toBe(ch4Id);

    // Chapter 5 summary excludes ch4-owned open threads from openThreadCount,
    // exposes p4_38 as isOwnedByCurrentChapter: false, and exposes 4:44 in byAdjacentVerse
    const ch5Summary = await commentsService.getChapterCommentSummary(ch5Ctx.data, observerUser);
    if (!ch5Summary.ok) throw new Error(ch5Summary.error.message);
    expect(ch5Summary.data.canComment).toBe(false);
    expect(ch5Summary.data.openThreadCount).toBe(0);
    expect(ch5Summary.data.byPericope.p4_38).toEqual({
      openThreadCount: 1,
      isOwnedByCurrentChapter: false,
      startChapterNumber: 4,
    });
    expect(ch5Summary.data.byAdjacentVerse['4:44']).toBe(1);

    // Chapter 5 list renders ending cross-chapter pericope read-only with "Started in Luke 4" metadata
    const ch5Comments = await commentsService.listChapterComments(ch5Ctx.data, pmUser);
    if (!ch5Comments.ok) throw new Error(ch5Comments.error.message);
    expect(ch5Comments.data.canComment).toBe(false);
    expect(ch5Comments.data.chapterCommentability).toMatchObject({ 4: true, 5: false });
    expect(ch5Comments.data.threads).toHaveLength(1);
    expect(ch5Comments.data.threads[0]?.isReadOnly).toBe(true);
    expect(ch5Comments.data.threads[0]?.startedInChapterNumber).toBe(4);
    expect(ch5Comments.data.threads[0]?.startedInBookName).toBe('Luke');
    expect(ch5Comments.data.adjacentThreads).toHaveLength(1);
    expect(ch5Comments.data.adjacentThreads[0]?.startVerseNumber).toBe(44);

    // Chapter 4 list includes both owned threads
    const ch4Comments = await commentsService.listChapterComments(ch4Ctx.data, translatorUser);
    if (!ch4Comments.ok) throw new Error(ch4Comments.error.message);
    expect(ch4Comments.data.openThreadCount).toBe(2);

    // Simulate stage advancement on chapter 4 -> 'complete'
    await db
      .update(schema.chapter_assignments)
      .set({ status: 'complete' })
      .where(eq(schema.chapter_assignments.id, ch4Id));

    const ch4CompleteCtx = await getChapterAssignmentWithAuthContext(ch4Id, translatorUser.id);
    if (!ch4CompleteCtx.ok) throw new Error(ch4CompleteCtx.error.message);

    const currentAfterAdvance = await commentsService.listChapterComments(
      ch4CompleteCtx.data,
      translatorUser
    );
    if (!currentAfterAdvance.ok) throw new Error(currentAfterAdvance.error.message);
    expect(currentAfterAdvance.data.openThreadCount).toBe(0);
    expect(currentAfterAdvance.data.threads).toEqual([]);

    // Earlier stage remains inspectable read-only with left_open status
    const earlierView = await commentsService.listChapterComments(
      ch4CompleteCtx.data,
      translatorUser,
      'community_review'
    );
    if (!earlierView.ok) throw new Error(earlierView.error.message);
    expect(earlierView.data.threads).toHaveLength(2);
    expect(earlierView.data.threads.every((t) => t.status === 'left_open' && t.isReadOnly)).toBe(
      true
    );
  });

  it('enforces the lifecycle for an Observer, the translator and a nonparticipating manager', async () => {
    const ctx = await getChapterAssignmentWithAuthContext(ch4Id, observerUser.id);
    if (!ctx.ok) throw new Error(ctx.error.message);
    const created = await commentsService.createCommentThread(ctx.data, observerUser, {
      targetType: 'verse',
      verseNumber: 3,
      body: 'First line\nSecond line',
    });
    if (!created.ok) throw new Error(created.error.message);
    const { id, topLevelComment } = created.data;
    expect(topLevelComment.author.role).toBe('observer');
    expect(await commentsService.resolveThread(id, observerUser)).toEqual(err(ErrorCode.FORBIDDEN));
    expect(await commentsService.deleteThread(id, observerUser)).toEqual(err(ErrorCode.FORBIDDEN));
    const reply = await commentsService.replyToThread(id, translatorUser, 'Thanks');
    if (!reply.ok) throw new Error(reply.error.message);
    expect(await commentsService.deleteComment(topLevelComment.id, observerUser)).toEqual(
      err(ErrorCode.COMMENT_HAS_REPLIES)
    );
    expect(await commentsService.deleteComment(reply.data.id, pmUser)).toEqual(
      err(ErrorCode.FORBIDDEN)
    );
    const readMessages = () =>
      db
        .select()
        .from(schema.comments)
        .where(eq(schema.comments.threadId, id))
        .orderBy(schema.comments.id);
    const originalMessages = await readMessages();
    const closed = await commentsService.resolveThread(id, pmUser);
    expect(closed).toMatchObject({
      ok: true,
      data: {
        status: 'resolved',
        canReply: false,
        canReopen: false,
        resolvedAt: expect.any(String),
        resolvedBy: { id: pmUser.id },
      },
    });
    expect(await readMessages()).toEqual(originalMessages);
    expect(await commentsService.replyToThread(id, observerUser, 'Too late')).toEqual(
      err(ErrorCode.COMMENT_STATUS_CONFLICT)
    );
    expect(await commentsService.reopenThread(id, pmUser)).toEqual(err(ErrorCode.FORBIDDEN));
    expect(await commentsService.reopenThread(id, translatorUser)).toMatchObject({
      ok: true,
      data: { status: 'open', resolvedAt: null, resolvedBy: null },
    });
    expect(await readMessages()).toEqual(originalMessages);
    const list = await commentsService.listChapterComments(ctx.data, observerUser);
    expect(list).toMatchObject({
      ok: true,
      data: {
        openThreadCount: 1,
        stages: expect.arrayContaining([
          expect.objectContaining({ isCurrent: true, threadCount: 1, commentCount: 2 }),
        ]),
      },
    });
    expect(await commentsService.deleteComment(reply.data.id, translatorUser)).toMatchObject({
      ok: true,
      data: { threadDeleted: false },
    });
    expect(await commentsService.deleteComment(topLevelComment.id, observerUser)).toMatchObject({
      ok: true,
      data: { threadDeleted: true },
    });
    expect(await commentsService.getChapterCommentSummary(ctx.data, observerUser)).toMatchObject({
      ok: true,
      data: { openThreadCount: 0, byVerse: {} },
    });
  });

  it('keeps text and mobile audio replies on one pericope thread and counts its root once', async () => {
    const owner = await getChapterAssignmentWithAuthContext(ch4Id, observerUser.id);
    if (!owner.ok) throw new Error(owner.error.message);
    const root = await commentsService.createCommentThread(owner.data, observerUser, {
      targetType: 'pericope',
      pericopeNumber: 'p4_38',
      body: 'Listen to this section',
    });
    if (!root.ok) throw new Error(root.error.message);
    const threadId = root.data.id;
    const audio = await commentsService.uploadAudioComment(owner.data, translatorUser, {
      threadId,
      contentType: 'audio/webm',
      data: Buffer.from('audio reply'),
    });
    expect(audio).toMatchObject({
      ok: true,
      data: { id: threadId, replies: [{ threadId, isTopLevel: false, mediaType: 'audio' }] },
    });
    const text = await commentsService.replyToThread(threadId, observerUser, 'Thanks');
    expect(text).toMatchObject({
      ok: true,
      data: { threadId, isTopLevel: false, mediaType: 'text' },
    });
    const summary = await commentsService.getChapterCommentSummary(owner.data, observerUser);
    expect(summary).toMatchObject({
      ok: true,
      data: { openThreadCount: 1, byPericope: { p4_38: { openThreadCount: 1 } } },
    });
    if (summary.ok) expect(summary.data.byVerse).toEqual({});
  });

  it('rejects future stages, stale targets and audio replies sent to the wrong chapter', async () => {
    const ctx = await getChapterAssignmentWithAuthContext(ch4Id, observerUser.id);
    const other = await getChapterAssignmentWithAuthContext(ch5Id, observerUser.id);
    if (!ctx.ok || !other.ok) throw new Error('Missing assignment');
    expect(
      await commentsService.listChapterComments(other.data, observerUser, 'peer_check')
    ).toEqual(err(ErrorCode.COMMENT_TARGET_INVALID));
    const input = { targetType: 'verse' as const, verseNumber: 3, body: 'Draft note' };
    const thread = await commentsService.createCommentThread(ctx.data, observerUser, input);
    if (!thread.ok) throw new Error(thread.error.message);
    expect(
      await commentsService.uploadAudioComment(other.data, observerUser, {
        threadId: thread.data.id,
        contentType: 'audio/webm',
        data: Buffer.from('note'),
      })
    ).toEqual(err(ErrorCode.COMMENT_THREAD_NOT_FOUND));
    const conflict = err(ErrorCode.COMMENT_STAGE_READ_ONLY);
    expect(
      await commentsService.createCommentThread(ctx.data, observerUser, {
        ...input,
        expectedStage: 'draft',
      })
    ).toEqual(conflict);
    await db
      .update(schema.chapter_assignments)
      .set({ status: 'complete' })
      .where(eq(schema.chapter_assignments.id, ch4Id));
    expect(await commentsService.createCommentThread(ctx.data, observerUser, input)).toEqual(
      conflict
    );
    expect(await commentsService.replyToThread(thread.data.id, observerUser, 'Reply')).toEqual(
      conflict
    );
    expect(await commentsService.deleteThread(thread.data.id, pmUser)).toEqual(conflict);
  });

  it('protects storage_objects referenced by audio comments from orphan reclaim until deleted', async () => {
    const ch4Ctx = await getChapterAssignmentWithAuthContext(ch4Id, observerUser.id);
    if (!ch4Ctx.ok) throw new Error(ch4Ctx.error.message);

    const uploaded = await commentsService.uploadAudioComment(ch4Ctx.data, observerUser, {
      targetType: 'verse',
      verseNumber: 3,
      contentType: 'audio/webm',
      data: Buffer.from('fake-audio-payload'),
      durationSeconds: 3.2,
    });
    if (!uploaded.ok) throw new Error(uploaded.error.message);

    // Age storage_objects row beyond grace period
    await db.update(schema.storage_objects).set({ createdAt: new Date(Date.now() - 60_000) });

    // Live audio comment must NOT be reclaimed
    const firstSweep = await reclaimOrphanedStorageObjects();
    if (!firstSweep.ok) throw new Error(firstSweep.error.message);
    expect(firstSweep.data).toBe(0);
    expect(vi.mocked(deleteVerseAudio)).not.toHaveBeenCalled();

    // After thread is deleted, orphan sweep reclaims the unreferenced storage object
    const deleted = await commentsService.deleteThread(uploaded.data.id, translatorUser);
    expect(deleted.ok).toBe(true);

    const secondSweep = await reclaimOrphanedStorageObjects();
    if (!secondSweep.ok) throw new Error(secondSweep.error.message);
    expect(secondSweep.data).toBe(1);
    expect(vi.mocked(deleteVerseAudio)).toHaveBeenCalledTimes(1);
  });

  afterAll(async () => {
    await client.close();
  });
});
