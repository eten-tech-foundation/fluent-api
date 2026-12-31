import { and, asc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import type { DbTransaction } from '@/lib/types';

import { db } from '@/db';
import { chapter_assignments, comment_threads, comments } from '@/db/schema';

import type { CommentRow, CommentThreadRow } from './comments.types';

export interface StageCountRow {
  workflowStage: string;
  threadCount: number;
  commentCount: number;
  openThreadCount: number;
}

type CreateCommentThreadValues = Omit<
  CommentThreadRow,
  'id' | 'resolvedBy' | 'resolvedAt' | 'createdAt'
>;
export type CreateCommentValues = Omit<CommentRow, 'id' | 'createdAt'>;

interface ChapterThreadScope {
  assignmentId: number;
  chapterNumber: number;
  neighbors: Array<{ assignmentId: number; verseNumbers: number[] }>;
}

// Both the list and the badges include only verses shared by a crossing
// pericope. Linking each verse list to its assignment avoids mixing chapters.
function chapterTargets(scope: ChapterThreadScope) {
  return or(
    eq(comment_threads.chapterAssignmentId, scope.assignmentId),
    ...scope.neighbors.map(({ assignmentId, verseNumbers }) =>
      and(
        eq(comment_threads.chapterAssignmentId, assignmentId),
        or(
          and(
            eq(comment_threads.targetType, 'verse'),
            inArray(comment_threads.startVerseNumber, verseNumbers)
          ),
          and(
            eq(comment_threads.targetType, 'pericope'),
            lt(comment_threads.startChapterNumber, scope.chapterNumber),
            gte(comment_threads.endChapterNumber, scope.chapterNumber)
          )
        )
      )
    )
  );
}

export async function findChapterThreads(
  scope: ChapterThreadScope,
  earlierStage?: string
): Promise<CommentThreadRow[]> {
  const rows = await db
    .select({ thread: comment_threads })
    .from(comment_threads)
    .innerJoin(chapter_assignments, eq(comment_threads.chapterAssignmentId, chapter_assignments.id))
    .where(
      earlierStage === undefined
        ? and(chapterTargets(scope), eq(comment_threads.workflowStage, chapter_assignments.status))
        : and(
            eq(comment_threads.chapterAssignmentId, scope.assignmentId),
            eq(comment_threads.workflowStage, earlierStage)
          )
    )
    .orderBy(asc(comment_threads.createdAt), asc(comment_threads.id));

  return rows.map((row) => row.thread);
}

export async function getStageThreadCounts(
  chapterAssignmentId: number,
  tx?: DbTransaction
): Promise<StageCountRow[]> {
  const conn = tx ?? db;
  const rows = await conn
    .select({
      workflowStage: comment_threads.workflowStage,
      threadCount: sql<number>`count(*) filter (where ${comments.isTopLevel})::int`,
      commentCount: sql<number>`count(*)::int`,
      openThreadCount: sql<number>`count(*) filter (where ${comments.isTopLevel} and ${comment_threads.resolvedAt} is null)::int`,
    })
    .from(comment_threads)
    .innerJoin(comments, eq(comments.threadId, comment_threads.id))
    .where(eq(comment_threads.chapterAssignmentId, chapterAssignmentId))
    .groupBy(comment_threads.workflowStage);

  return rows.map((row) => ({
    workflowStage: row.workflowStage,
    threadCount: Number(row.threadCount),
    commentCount: Number(row.commentCount),
    openThreadCount: Number(row.openThreadCount),
  }));
}

// One row per target, regardless of the number of replies or threads. Each
// chapter in a crossing pericope can have a different current stage.
export async function countOpenThreadsByTarget(scope: ChapterThreadScope) {
  const targets = {
    chapterAssignmentId: comment_threads.chapterAssignmentId,
    targetType: comment_threads.targetType,
    pericopeNumber: comment_threads.pericopeNumber,
    startChapterNumber: comment_threads.startChapterNumber,
    endChapterNumber: comment_threads.endChapterNumber,
    startVerseNumber: comment_threads.startVerseNumber,
  };
  return db
    .select({ ...targets, count: sql<number>`count(*)::int` })
    .from(comment_threads)
    .innerJoin(chapter_assignments, eq(comment_threads.chapterAssignmentId, chapter_assignments.id))
    .where(
      and(
        chapterTargets(scope),
        eq(comment_threads.workflowStage, chapter_assignments.status),
        isNull(comment_threads.resolvedAt)
      )
    )
    .groupBy(...Object.values(targets));
}

export async function findCommentsByThreadIds(
  threadIds: number[],
  tx?: DbTransaction
): Promise<CommentRow[]> {
  if (threadIds.length === 0) return [];
  const conn = tx ?? db;
  return conn
    .select()
    .from(comments)
    .where(inArray(comments.threadId, threadIds))
    .orderBy(asc(comments.createdAt), asc(comments.id));
}

export async function findThreadById(
  threadId: number,
  tx?: DbTransaction
): Promise<CommentThreadRow | null> {
  const conn = tx ?? db;
  const [thread] = await conn
    .select()
    .from(comment_threads)
    .where(eq(comment_threads.id, threadId));
  return thread ?? null;
}

export async function lockThreadForUpdate(
  threadId: number,
  tx: DbTransaction
): Promise<CommentThreadRow | null> {
  const [thread] = await tx
    .select()
    .from(comment_threads)
    .where(eq(comment_threads.id, threadId))
    .for('update');
  return thread ?? null;
}

export async function findCommentById(
  commentId: number,
  tx?: DbTransaction
): Promise<CommentRow | null> {
  const conn = tx ?? db;
  const [comment] = await conn.select().from(comments).where(eq(comments.id, commentId));
  return comment ?? null;
}

export async function hasUserCommentedInThread(
  threadId: number,
  userId: number,
  tx?: DbTransaction
): Promise<boolean> {
  const conn = tx ?? db;
  const [match] = await conn
    .select({ id: comments.id })
    .from(comments)
    .where(and(eq(comments.threadId, threadId), eq(comments.authorId, userId)))
    .orderBy(comments.id)
    .limit(1);
  return match !== undefined;
}

export async function countRepliesInThread(threadId: number, tx?: DbTransaction): Promise<number> {
  const conn = tx ?? db;
  const [row] = await conn
    .select({ count: sql<number>`count(*)::int` })
    .from(comments)
    .where(and(eq(comments.threadId, threadId), eq(comments.isTopLevel, false)));
  return Number(row?.count ?? 0);
}

export async function createThreadWithTopLevelComment(
  threadValues: CreateCommentThreadValues,
  commentValues: Omit<CreateCommentValues, 'threadId' | 'isTopLevel'>,
  tx: DbTransaction
): Promise<{ thread: CommentThreadRow; comment: CommentRow }> {
  const [thread] = await tx.insert(comment_threads).values(threadValues).returning();
  const [comment] = await tx
    .insert(comments)
    .values({
      ...commentValues,
      threadId: thread.id,
      isTopLevel: true,
    })
    .returning();
  return { thread, comment };
}

export async function insertReply(
  commentValues: Omit<CreateCommentValues, 'isTopLevel'>,
  tx: DbTransaction
): Promise<CommentRow> {
  const [comment] = await tx
    .insert(comments)
    .values({
      ...commentValues,
      isTopLevel: false,
    })
    .returning();
  return comment;
}

export async function markThreadResolved(
  threadId: number,
  resolvedBy: number,
  tx: DbTransaction
): Promise<CommentThreadRow | null> {
  const [updated] = await tx
    .update(comment_threads)
    .set({
      resolvedAt: new Date(),
      resolvedBy,
    })
    .where(eq(comment_threads.id, threadId))
    .returning();
  return updated ?? null;
}

export async function reopenThreadById(
  threadId: number,
  tx: DbTransaction
): Promise<CommentThreadRow | null> {
  const [updated] = await tx
    .update(comment_threads)
    .set({
      resolvedAt: null,
      resolvedBy: null,
    })
    .where(eq(comment_threads.id, threadId))
    .returning();
  return updated ?? null;
}

export async function deleteThreadById(threadId: number, tx: DbTransaction): Promise<boolean> {
  const [deleted] = await tx
    .delete(comment_threads)
    .where(eq(comment_threads.id, threadId))
    .returning({ id: comment_threads.id });
  return deleted !== undefined;
}

export async function deleteSingleCommentById(
  commentId: number,
  tx: DbTransaction
): Promise<boolean> {
  const [deleted] = await tx
    .delete(comments)
    .where(eq(comments.id, commentId))
    .returning({ id: comments.id });
  return deleted !== undefined;
}
