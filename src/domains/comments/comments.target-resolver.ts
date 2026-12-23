import type { ChapterAssignmentWithAuthContext } from '@/domains/chapter-assignments/chapter-assignments.service';
import type { AppPolicyUser, Result } from '@/lib/types';

import { getVerseByReference } from '@/domains/bibles/bible-texts/bible-texts.service';
import { getBookById } from '@/domains/books/books.service';
import { getAssignmentsWithAuthByUnitBookChapters } from '@/domains/chapter-assignments/chapter-assignments.service';
import { getPericopeSpan, listChapterPericopeSpans } from '@/domains/pericopes/pericopes.service';
import { err, ErrorCode, ok } from '@/lib/types';

import type { CommentTargetType } from './comments.types';

import { CommentPolicy } from './comments.policy';
import { COMMENT_TARGET_TYPE } from './comments.types';

export interface ResolvedCommentTarget {
  owningAssignment: ChapterAssignmentWithAuthContext;
  targetType: CommentTargetType;
  bibleTextId: number | null;
  pericopeSetId: number | null;
  pericopeNumber: string | null;
  startChapterNumber: number;
  startVerseNumber: number;
  endChapterNumber: number;
  endVerseNumber: number;
}

export async function resolveBookMeta(bookId: number) {
  const bookResult = await getBookById(bookId);
  if (bookResult.ok) {
    return {
      name: bookResult.data.eng_display_name,
      code: bookResult.data.code,
    };
  }
  return { name: 'Book', code: 'UNK' };
}

async function getWritableAssignment(
  viewedAssignment: ChapterAssignmentWithAuthContext,
  chapterNumber: number,
  user: AppPolicyUser
): Promise<Result<ChapterAssignmentWithAuthContext>> {
  let assignment = viewedAssignment;
  if (chapterNumber !== viewedAssignment.chapterNumber) {
    const result = await getAssignmentsWithAuthByUnitBookChapters(
      viewedAssignment.projectUnitId,
      viewedAssignment.bibleId,
      viewedAssignment.bookId,
      [chapterNumber],
      user.id
    );
    if (!result.ok) return result;
    const [owner] = result.data;
    if (!owner) return err(ErrorCode.COMMENT_TARGET_INVALID);
    assignment = owner;
  }
  if (!CommentPolicy.view(user, assignment, assignment.isProjectMember))
    return err(ErrorCode.CHAPTER_ASSIGNMENT_NOT_FOUND);
  if (!CommentPolicy.create(user, assignment, assignment.isProjectMember))
    return err(ErrorCode.COMMENT_STAGE_READ_ONLY);
  return ok(assignment);
}

export async function resolveCommentTarget(
  viewedAssignment: ChapterAssignmentWithAuthContext,
  policyUser: AppPolicyUser,
  input: {
    targetType: CommentTargetType;
    verseNumber?: number;
    targetChapterNumber?: number;
    pericopeNumber?: string;
  }
): Promise<Result<ResolvedCommentTarget>> {
  if (input.targetType === COMMENT_TARGET_TYPE.VERSE) {
    if (input.verseNumber === undefined) {
      return err(ErrorCode.COMMENT_TARGET_INVALID);
    }
    const targetChapter = input.targetChapterNumber ?? viewedAssignment.chapterNumber;

    if (targetChapter !== viewedAssignment.chapterNumber) {
      const spansResult = await listChapterPericopeSpans(
        viewedAssignment.projectId,
        viewedAssignment.bookId,
        viewedAssignment.chapterNumber
      );
      if (!spansResult.ok) return spansResult;

      const sharedPericope = spansResult.data.some(
        (span) =>
          span.verses.some((v) => v.chapterNumber === viewedAssignment.chapterNumber) &&
          span.verses.some(
            (v) => v.chapterNumber === targetChapter && v.verseNumber === input.verseNumber
          )
      );
      if (!sharedPericope) {
        return err(ErrorCode.COMMENT_TARGET_INVALID);
      }
    }

    const owner = await getWritableAssignment(viewedAssignment, targetChapter, policyUser);
    if (!owner.ok) return owner;
    const targetAssignment = owner.data;
    const verseResult = await getVerseByReference(
      targetAssignment.bibleId,
      targetAssignment.bookId,
      targetChapter,
      input.verseNumber
    );
    if (!verseResult.ok) {
      if (verseResult.error.code !== ErrorCode.NOT_FOUND) return verseResult;
      return err(ErrorCode.COMMENT_TARGET_INVALID);
    }

    return ok({
      owningAssignment: targetAssignment,
      targetType: COMMENT_TARGET_TYPE.VERSE,
      bibleTextId: verseResult.data.id,
      pericopeSetId: null,
      pericopeNumber: null,
      startChapterNumber: targetChapter,
      startVerseNumber: input.verseNumber,
      endChapterNumber: targetChapter,
      endVerseNumber: input.verseNumber,
    });
  }

  if (!input.pericopeNumber) {
    return err(ErrorCode.COMMENT_TARGET_INVALID);
  }
  const spanResult = await getPericopeSpan(
    viewedAssignment.projectId,
    viewedAssignment.bookId,
    viewedAssignment.chapterNumber,
    input.pericopeNumber
  );
  if (!spanResult.ok) {
    if (spanResult.error.code !== ErrorCode.NOT_FOUND) return spanResult;
    return err(ErrorCode.COMMENT_TARGET_INVALID);
  }
  const span = spanResult.data;
  const touchesViewedChapter = span.verses.some(
    (v) => v.chapterNumber === viewedAssignment.chapterNumber
  );
  if (!touchesViewedChapter) {
    return err(ErrorCode.COMMENT_TARGET_INVALID);
  }

  const owner = await getWritableAssignment(viewedAssignment, span.startChapterNumber, policyUser);
  if (!owner.ok) return owner;

  return ok({
    owningAssignment: owner.data,
    targetType: COMMENT_TARGET_TYPE.PERICOPE,
    bibleTextId: null,
    pericopeSetId: span.pericopeSetId,
    pericopeNumber: span.pericopeNumber,
    startChapterNumber: span.startChapterNumber,
    startVerseNumber: span.startVerseNumber,
    endChapterNumber: span.endChapterNumber,
    endVerseNumber: span.endVerseNumber,
  });
}
