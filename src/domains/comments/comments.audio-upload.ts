import { createHash } from 'node:crypto';

import type { ChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import type { AppPolicyUser, Result } from '@/lib/types';

import { claimStorageObject } from '@/domains/verse-audio/verse-audio.service';
import {
  ALLOWED_AUDIO_CONTENT_TYPES,
  MAX_AUDIO_BYTES,
} from '@/domains/verse-audio/verse-audio.types';
import { audioBucket, isAudioStorageAvailable, uploadVerseAudio } from '@/lib/audio-storage';
import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type { ResolvedCommentTarget } from './comments.target-resolver';
import type { CommentThreadResponse, UploadAudioCommentInput } from './comments.types';

import { saveNewThread, saveReply } from './comments.mutations';
import { CommentPolicy } from './comments.policy';
import * as repo from './comments.repository';
import { resolveCommentTarget } from './comments.target-resolver';

export async function uploadAudioComment(
  assignment: ChapterAssignmentWithAuthContext,
  user: AppPolicyUser,
  input: UploadAudioCommentInput
): Promise<Result<CommentThreadResponse>> {
  try {
    if (
      !isAudioStorageAvailable() ||
      !ALLOWED_AUDIO_CONTENT_TYPES.has(input.contentType) ||
      input.data.length === 0 ||
      input.data.length > MAX_AUDIO_BYTES
    ) {
      return err(ErrorCode.COMMENT_AUDIO_NOT_ALLOWED);
    }

    let target: ResolvedCommentTarget | undefined;
    if (input.threadId !== undefined) {
      const thread = await repo.findThreadById(input.threadId);
      if (
        !thread ||
        thread.chapterAssignmentId !== assignment.id ||
        !CommentPolicy.view(user, assignment, assignment.isProjectMember)
      ) {
        return err(ErrorCode.COMMENT_THREAD_NOT_FOUND);
      }
      if (!CommentPolicy.reply(user, assignment, assignment.isProjectMember, thread.workflowStage))
        return err(ErrorCode.COMMENT_STAGE_READ_ONLY);
      if (thread.resolvedAt !== null) return err(ErrorCode.COMMENT_STATUS_CONFLICT);
    } else {
      if (!input.targetType) return err(ErrorCode.COMMENT_TARGET_INVALID);
      const resolved = await resolveCommentTarget(assignment, user, {
        ...input,
        targetType: input.targetType,
      });
      if (!resolved.ok) return resolved;
      target = resolved.data;
    }

    const hash = createHash('sha256').update(input.data).digest('hex');
    const key = `comments/unit-${assignment.projectUnitId}/book-${assignment.bookId}/${hash}`;
    // As with verse audio, claim before uploading. A failed write leaves a
    // tracked orphan for the existing sweep instead of an untracked blob.
    const claim = await claimStorageObject(audioBucket(), key);
    if (!claim.ok) return claim;
    await uploadVerseAudio(key, input.data, input.contentType);
    const payload = {
      mediaType: 'audio' as const,
      body: null,
      storageObjectId: claim.data.id,
      contentType: input.contentType,
      sizeBytes: input.data.length,
      durationSeconds: input.durationSeconds ?? null,
    };
    if (target) return await saveNewThread(target, user, payload, input.expectedStage);
    const result = await saveReply(input.threadId!, user, payload);
    return result.ok ? ok(result.data.thread) : result;
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to upload audio comment',
      context: { chapterAssignmentId: assignment.id, userId: user.id },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
