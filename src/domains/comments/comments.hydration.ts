import type { ChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import type { AppPolicyUser } from '@/lib/types';

import { formatUserDisplayName, getUsersByIds } from '@/domains/users/users.service';
import { getStorageObjectsByIds } from '@/domains/verse-audio/verse-audio.service';
import { generateAudioDownloadUrl, isAudioStorageAvailable } from '@/lib/audio-storage';
import { logger } from '@/lib/logger';

import type {
  CommentItemResponse,
  CommentRow,
  CommentThreadResponse,
  CommentThreadRow,
  CommentThreadStatus,
} from './comments.types';

import { CommentPolicy } from './comments.policy';
import {
  COMMENT_AUTHOR_ROLE_LABELS,
  COMMENT_MEDIA_TYPE,
  COMMENT_THREAD_STATUS,
} from './comments.types';

export async function hydrateThreads(params: {
  threads: CommentThreadRow[];
  comments: CommentRow[];
  viewedAssignment: ChapterAssignmentWithAuthContext;
  adjacentAssignments?: ChapterAssignmentWithAuthContext[];
  policyUser: AppPolicyUser;
  book: { name: string; code: string };
  isSelectedStageCurrent: boolean;
}): Promise<CommentThreadResponse[]> {
  if (params.threads.length === 0) return [];

  const commentsByThread = new Map<number, CommentRow[]>();
  const userIds = new Set<number>();
  const storageIds = new Set<number>();

  for (const thread of params.threads) {
    if (thread.resolvedBy !== null) userIds.add(thread.resolvedBy);
  }
  for (const comment of params.comments) {
    userIds.add(comment.authorId);
    if (comment.storageObjectId !== null) storageIds.add(comment.storageObjectId);
    const list = commentsByThread.get(comment.threadId) ?? [];
    list.push(comment);
    commentsByThread.set(comment.threadId, list);
  }

  const [usersResult, storageResult] = await Promise.all([
    getUsersByIds([...userIds]),
    storageIds.size && isAudioStorageAvailable()
      ? getStorageObjectsByIds([...storageIds])
      : undefined,
  ]);
  const userNameMap = new Map<number, string>();
  if (usersResult.ok) {
    for (const user of usersResult.data) userNameMap.set(user.id, formatUserDisplayName(user));
  } else {
    logger.warn({ message: 'Could not load comment authors', cause: usersResult.error });
  }
  const audioUrlMap = new Map<number, string | null>();
  if (storageResult?.ok) {
    const urlPairs = await Promise.all(
      storageResult.data.map(async (obj) => {
        try {
          const url = await generateAudioDownloadUrl(obj.key);
          return [obj.id, url] as const;
        } catch (error) {
          logger.warn({
            cause: error,
            message: 'Failed to generate audio download URL for comment',
            context: { storageObjectId: obj.id },
          });
          return [obj.id, null] as const;
        }
      })
    );
    for (const [id, url] of urlPairs) {
      audioUrlMap.set(id, url);
    }
  } else if (storageResult) {
    logger.warn({ message: 'Could not load comment audio metadata', cause: storageResult.error });
  }

  const { policyUser } = params;
  const owners = new Map(params.adjacentAssignments?.map((a) => [a.id, a]));

  const hydrated: CommentThreadResponse[] = [];
  for (const thread of params.threads) {
    const threadComments = commentsByThread.get(thread.id) ?? [];
    const topLevel = threadComments.find((c) => c.isTopLevel);
    if (!topLevel) {
      logger.warn({
        message: 'Comment thread no longer has a root message',
        context: { threadId: thread.id },
      });
      continue;
    }

    const replies = threadComments.filter((c) => !c.isTopLevel);
    // Shared verses use their own chapter's permissions. A crossing pericope
    // remains read-only when displayed outside its starting chapter.
    const owner = owners.get(thread.chapterAssignmentId) ?? params.viewedAssignment;
    const isCrossChapterEnding =
      thread.targetType === 'pericope' && thread.chapterAssignmentId !== params.viewedAssignment.id;
    const isReadOnly =
      !params.isSelectedStageCurrent ||
      isCrossChapterEnding ||
      thread.chapterAssignmentId !== owner.id ||
      thread.workflowStage !== owner.status ||
      !CommentPolicy.canCommentInChapter(policyUser, owner, owner.isProjectMember);

    const hasCommented = threadComments.some((c) => c.authorId === policyUser.id);
    const status: CommentThreadStatus =
      thread.resolvedAt !== null
        ? COMMENT_THREAD_STATUS.RESOLVED
        : params.isSelectedStageCurrent
          ? COMMENT_THREAD_STATUS.OPEN
          : COMMENT_THREAD_STATUS.LEFT_OPEN;

    const mapComment = (row: CommentRow): CommentItemResponse => {
      const canDelete =
        !isReadOnly &&
        CommentPolicy.deleteComment(
          policyUser,
          owner,
          owner.isProjectMember,
          row,
          thread.workflowStage,
          replies.length
        );
      const deleteDisabledReason =
        !isReadOnly && row.isTopLevel && row.authorId === policyUser.id && replies.length > 0
          ? "Comments with replies can't be deleted."
          : null;

      return {
        id: row.id,
        threadId: row.threadId,
        isTopLevel: row.isTopLevel,
        author: {
          id: row.authorId,
          displayName: userNameMap.get(row.authorId) ?? 'Unknown User',
          role: row.authorRole,
          roleLabel: COMMENT_AUTHOR_ROLE_LABELS[row.authorRole],
        },
        mediaType: row.mediaType,
        body: row.body,
        audio:
          row.mediaType === COMMENT_MEDIA_TYPE.AUDIO
            ? {
                contentType: row.contentType,
                sizeBytes: row.sizeBytes,
                durationSeconds: row.durationSeconds,
                downloadUrl:
                  row.storageObjectId !== null
                    ? (audioUrlMap.get(row.storageObjectId) ?? null)
                    : null,
              }
            : null,
        createdAt: row.createdAt.toISOString(),
        canDelete,
        deleteDisabledReason,
      };
    };

    const canReply =
      !isReadOnly &&
      thread.resolvedAt === null &&
      CommentPolicy.reply(policyUser, owner, owner.isProjectMember, thread.workflowStage);
    const canResolve =
      !isReadOnly &&
      thread.resolvedAt === null &&
      CommentPolicy.resolve(policyUser, owner, owner.isProjectMember, thread.workflowStage);
    const canReopen =
      !isReadOnly &&
      thread.resolvedAt !== null &&
      CommentPolicy.reopen(
        policyUser,
        owner,
        owner.isProjectMember,
        thread.workflowStage,
        hasCommented
      );
    const canDeleteThread =
      !isReadOnly &&
      CommentPolicy.deleteThread(policyUser, owner, owner.isProjectMember, thread.workflowStage);

    hydrated.push({
      id: thread.id,
      projectUnitId: owner.projectUnitId,
      chapterAssignmentId: thread.chapterAssignmentId,
      workflowStage: thread.workflowStage,
      targetType: thread.targetType,
      bibleTextId: thread.bibleTextId,
      bookId: owner.bookId,
      bookName: params.book.name,
      bookCode: params.book.code,
      pericopeNumber: thread.pericopeNumber,
      startChapterNumber: thread.startChapterNumber,
      startVerseNumber: thread.startVerseNumber,
      endChapterNumber: thread.endChapterNumber,
      endVerseNumber: thread.endVerseNumber,
      status,
      resolvedAt: thread.resolvedAt ? thread.resolvedAt.toISOString() : null,
      resolvedBy:
        thread.resolvedBy !== null
          ? {
              id: thread.resolvedBy,
              displayName: userNameMap.get(thread.resolvedBy) ?? 'Unknown User',
            }
          : null,
      createdAt: thread.createdAt.toISOString(),
      isReadOnly,
      startedInChapterNumber: isCrossChapterEnding ? thread.startChapterNumber : null,
      startedInBookName: isCrossChapterEnding ? params.book.name : null,
      canReply,
      canResolve,
      canReopen,
      canDeleteThread,
      topLevelComment: mapComment(topLevel),
      replies: replies.map(mapComment),
    });
  }

  return hydrated;
}
