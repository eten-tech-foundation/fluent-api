import type { Buffer } from 'node:buffer';

import { z } from '@hono/zod-openapi';

import type { comment_threads, comments } from '@/db/schema';

import { MAX_POSTGRES_INT } from '@/lib/constants';

export const COMMENT_TARGET_TYPE = {
  VERSE: 'verse',
  PERICOPE: 'pericope',
} as const;

export type CommentTargetType = (typeof COMMENT_TARGET_TYPE)[keyof typeof COMMENT_TARGET_TYPE];

export const COMMENT_AUTHOR_ROLE = {
  TRANSLATOR: 'translator',
  PEER_CHECKER: 'peer_checker',
  PROJECT_MANAGER: 'project_manager',
  OBSERVER: 'observer',
} as const;

export type CommentAuthorRole = (typeof COMMENT_AUTHOR_ROLE)[keyof typeof COMMENT_AUTHOR_ROLE];

export const COMMENT_AUTHOR_ROLE_LABELS: Record<CommentAuthorRole, string> = {
  translator: 'Translator',
  peer_checker: 'Peer Checker',
  project_manager: 'Project Manager',
  observer: 'Observer',
};

export const COMMENT_MEDIA_TYPE = {
  TEXT: 'text',
  AUDIO: 'audio',
} as const;

export const COMMENT_THREAD_STATUS = {
  OPEN: 'open',
  RESOLVED: 'resolved',
  LEFT_OPEN: 'left_open',
} as const;

export type CommentThreadStatus =
  (typeof COMMENT_THREAD_STATUS)[keyof typeof COMMENT_THREAD_STATUS];

export const COMMENT_ACTIONS = {
  REPLY: 'reply',
  RESOLVE: 'resolve',
  REOPEN: 'reopen',
  DELETE_THREAD: 'delete_thread',
} as const;

export type CommentAction = (typeof COMMENT_ACTIONS)[keyof typeof COMMENT_ACTIONS];

const commentAuthorSchema = z.object({
  id: z.number().int(),
  displayName: z.string(),
  role: z.enum(['translator', 'peer_checker', 'project_manager', 'observer']),
  roleLabel: z.string(),
});

const commentAudioSchema = z.object({
  contentType: z.string().nullable(),
  sizeBytes: z.number().int().nullable(),
  durationSeconds: z.number().nullable(),
  downloadUrl: z.string().nullable(),
});

export const commentItemResponseSchema = z
  .object({
    id: z.number().int(),
    threadId: z.number().int(),
    isTopLevel: z.boolean(),
    author: commentAuthorSchema,
    mediaType: z.enum(['text', 'audio']),
    body: z.string().nullable(),
    audio: commentAudioSchema.nullable(),
    createdAt: z.string(),
    canDelete: z.boolean(),
    deleteDisabledReason: z.string().nullable(),
  })
  .openapi('CommentItemResponse');

export type CommentItemResponse = z.infer<typeof commentItemResponseSchema>;

export const commentThreadResponseSchema = z
  .object({
    id: z.number().int(),
    projectUnitId: z.number().int(),
    chapterAssignmentId: z.number().int(),
    workflowStage: z.string(),
    targetType: z.enum(['verse', 'pericope']),
    bibleTextId: z.number().int().nullable(),
    bookId: z.number().int(),
    bookName: z.string(),
    bookCode: z.string(),
    pericopeNumber: z.string().nullable(),
    startChapterNumber: z.number().int(),
    startVerseNumber: z.number().int(),
    endChapterNumber: z.number().int(),
    endVerseNumber: z.number().int(),
    status: z.enum(['open', 'resolved', 'left_open']),
    resolvedAt: z.string().nullable(),
    resolvedBy: z
      .object({
        id: z.number().int(),
        displayName: z.string(),
      })
      .nullable(),
    createdAt: z.string(),
    isReadOnly: z.boolean(),
    startedInChapterNumber: z.number().int().nullable(),
    startedInBookName: z.string().nullable(),
    canReply: z.boolean(),
    canResolve: z.boolean(),
    canReopen: z.boolean(),
    canDeleteThread: z.boolean(),
    topLevelComment: commentItemResponseSchema,
    replies: z.array(commentItemResponseSchema),
  })
  .openapi('CommentThreadResponse');

export type CommentThreadResponse = z.infer<typeof commentThreadResponseSchema>;

export const commentStageSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  position: z.number().int(),
  isCurrent: z.boolean(),
  threadCount: z.number().int(),
  commentCount: z.number().int(),
  openThreadCount: z.number().int(),
});

export type CommentStageSummary = z.infer<typeof commentStageSummarySchema>;

const stageBadgeSchema = z.object({
  id: z.string(),
  label: z.string(),
});

const pericopeSummaryCountSchema = z.object({
  openThreadCount: z.number().int(),
  isOwnedByCurrentChapter: z.boolean(),
  startChapterNumber: z.number().int(),
});

export const chapterCommentSummaryResponseSchema = z
  .object({
    chapterAssignmentId: z.number().int(),
    projectUnitId: z.number().int(),
    bookId: z.number().int(),
    bookName: z.string(),
    chapterNumber: z.number().int(),
    currentStage: stageBadgeSchema,
    openThreadCount: z.number().int(),
    byVerse: z.record(z.string(), z.number().int()),
    byAdjacentVerse: z.record(z.string(), z.number().int()),
    byPericope: z.record(z.string(), pericopeSummaryCountSchema),
    canComment: z.boolean(),
    adjacentChapterCommentability: z.record(z.string(), z.boolean()),
  })
  .openapi('ChapterCommentSummaryResponse');

export type ChapterCommentSummaryResponse = z.infer<typeof chapterCommentSummaryResponseSchema>;

export const chapterCommentsResponseSchema = z
  .object({
    chapterAssignmentId: z.number().int(),
    projectUnitId: z.number().int(),
    bookId: z.number().int(),
    bookName: z.string(),
    bookCode: z.string(),
    chapterNumber: z.number().int(),
    currentStage: stageBadgeSchema,
    selectedStage: stageBadgeSchema.extend({ isCurrent: z.boolean() }),
    canComment: z.boolean(),
    openThreadCount: z.number().int(),
    stages: z.array(commentStageSummarySchema),
    threads: z.array(commentThreadResponseSchema),
    adjacentThreads: z.array(commentThreadResponseSchema),
    chapterStages: z.record(z.string(), z.string()),
    chapterCommentability: z.record(z.string(), z.boolean()),
  })
  .openapi('ChapterCommentsResponse');

export type ChapterCommentsResponse = z.infer<typeof chapterCommentsResponseSchema>;

export const chapterAssignmentIdParamSchema = z.object({
  chapterAssignmentId: z.coerce.number().int().positive().max(MAX_POSTGRES_INT),
});

export const threadIdParamSchema = z.object({
  threadId: z.coerce.number().int().positive().max(MAX_POSTGRES_INT),
});

export const commentIdParamSchema = z.object({
  commentId: z.coerce.number().int().positive().max(MAX_POSTGRES_INT),
});

export const listChapterCommentsQuerySchema = z.object({
  stage: z.string().trim().min(1).max(50).optional(),
});

const commentBody = z
  .string()
  .max(10000)
  .refine((val) => val.trim().length > 0 && !val.includes('\0'), {
    message: 'Enter non-empty comment text.',
  });
const positiveId = z.number().int().positive().max(MAX_POSTGRES_INT);
const expectedStage = z.string().trim().min(1).max(50).optional();
const pericopeNumber = z.string().trim().min(1).max(50);

export const createCommentThreadBodySchema = z
  .discriminatedUnion('targetType', [
    z
      .object({
        targetType: z.literal('verse'),
        verseNumber: positiveId,
        targetChapterNumber: positiveId.optional(),
        body: commentBody,
        expectedStage,
      })
      .strict(),
    z
      .object({
        targetType: z.literal('pericope'),
        pericopeNumber,
        body: commentBody,
        expectedStage,
      })
      .strict(),
  ])
  .openapi('CreateCommentThreadRequest');
export type CreateTextCommentInput = z.infer<typeof createCommentThreadBodySchema>;

export const createCommentReplyBodySchema = z
  .object({ body: commentBody })
  .strict()
  .openapi('CreateCommentReplyRequest');

const formId = z.coerce.number().int().positive().max(MAX_POSTGRES_INT);
export const audioCommentFormSchema = z
  .object({
    file: z
      .unknown()
      .openapi({ type: 'string', format: 'binary', description: 'Audio comment recording' }),
    targetType: z.enum(['verse', 'pericope']).optional(),
    verseNumber: formId.optional(),
    targetChapterNumber: formId.optional(),
    pericopeNumber: pericopeNumber.optional(),
    threadId: formId.optional(),
    durationSeconds: z.coerce.number().finite().positive().optional(),
    expectedStage,
  })
  .strict()
  .refine(
    (form) =>
      form.threadId !== undefined
        ? !form.targetType && !form.verseNumber && !form.targetChapterNumber && !form.pericopeNumber
        : form.targetType === 'verse'
          ? !!form.verseNumber && !form.pericopeNumber
          : form.targetType === 'pericope' &&
            !!form.pericopeNumber &&
            !form.verseNumber &&
            !form.targetChapterNumber,
    { message: 'Specify a single verse, pericope or reply thread.' }
  );
export type UploadAudioCommentInput = Omit<z.infer<typeof audioCommentFormSchema>, 'file'> & {
  contentType: string;
  data: Buffer;
};

export const deleteThreadResponseSchema = z
  .object({
    deleted: z.boolean(),
    threadId: z.number().int(),
  })
  .openapi('DeleteCommentThreadResponse');

export const deleteCommentResponseSchema = z
  .object({
    deleted: z.boolean(),
    commentId: z.number().int(),
    threadId: z.number().int(),
    threadDeleted: z.boolean(),
  })
  .openapi('DeleteCommentResponse');

export type CommentThreadRow = typeof comment_threads.$inferSelect;
export type CommentRow = typeof comments.$inferSelect;
