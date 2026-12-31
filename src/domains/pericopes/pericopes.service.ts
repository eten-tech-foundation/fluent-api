import type { Result } from '@/lib/types';

import { logger } from '@/lib/logger';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  ChapterPericopesResponse,
  PericopeSet,
  PericopeSetResponse,
  PericopeVerseRow,
} from './pericopes.types';

import { groupPericopeVerses } from './pericopes.grouping';
import * as repo from './pericopes.repository';

export async function listPericopeSets(): Promise<Result<PericopeSet[]>> {
  try {
    const sets = await repo.getAllPericopeSets();
    return ok(sets);
  } catch (error) {
    logger.error('Failed to list pericope sets', { error });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function getPericopeSet(
  id: number,
  bookCode?: string
): Promise<Result<PericopeSetResponse>> {
  try {
    const set = await repo.getPericopeSetById(id);
    if (!set) return err(ErrorCode.PERICOPE_SET_NOT_FOUND);

    let bookId: number | undefined;
    if (bookCode !== undefined) {
      const resolvedBookId = await repo.getBookIdByCode(bookCode);
      if (resolvedBookId === null) return err(ErrorCode.BOOK_NOT_FOUND);
      bookId = resolvedBookId;
    }

    const rows = await repo.getPericopeVersesForSet(id, bookId);
    const books = new Map<number, { bookCode: string; rows: PericopeVerseRow[] }>();
    for (const row of rows) {
      if (!books.has(row.bookId)) {
        books.set(row.bookId, { bookCode: row.bookCode, rows: [] });
      }
      books.get(row.bookId)!.rows.push(row);
    }

    return ok(
      Array.from(books.values()).flatMap((book) =>
        groupPericopeVerses(book.rows).map((group) => ({ bookCode: book.bookCode, ...group }))
      )
    );
  } catch (error) {
    logger.error('Failed to get pericope set', { error, id, bookCode });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function getChapterPericopes(
  projectId: number,
  bookCode: string,
  chapter: number,
  includeFullPericopes = false
): Promise<Result<ChapterPericopesResponse>> {
  try {
    // 1. Get project's pericope set — if null, return empty (verse-by-verse fallback)
    const pericopeSetId = await repo.getPericopeSetIdForProject(projectId);
    if (!pericopeSetId) return ok([]);

    // 2. Resolve bookCode to book_id
    const bookId = await repo.getBookIdByCode(bookCode);
    if (!bookId) return err(ErrorCode.BOOK_NOT_FOUND);

    // 3. Optionally include complete references for groups touching this chapter.
    const rows = await repo.getPericopeVersesForChapter(
      pericopeSetId,
      bookId,
      chapter,
      includeFullPericopes
    );

    // 4. No rows = book not covered in this set → verse-by-verse fallback
    if (rows.length === 0) return ok([]);

    return ok(groupPericopeVerses(rows));
  } catch (error) {
    logger.error('Failed to get chapter pericopes', {
      error,
      projectId,
      bookCode,
      chapter,
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

interface PericopeSpan {
  pericopeSetId: number;
  pericopeNumber: string;
  verses: Array<{ chapterNumber: number; verseNumber: number }>;
  startChapterNumber: number;
  startVerseNumber: number;
  endChapterNumber: number;
  endVerseNumber: number;
}

export async function listChapterPericopeSpans(
  projectId: number,
  bookId: number,
  chapterNumber: number
): Promise<Result<PericopeSpan[]>> {
  try {
    const pericopeSetId = await repo.getPericopeSetIdForProject(projectId);
    if (!pericopeSetId) return ok([]);

    const rows = await repo.getPericopeVersesForChapter(pericopeSetId, bookId, chapterNumber, true);
    if (rows.length === 0) return ok([]);

    const groups = groupPericopeVerses(rows);
    const spans: PericopeSpan[] = [];
    for (const group of groups) {
      if (group.verses.length === 0) continue;
      const first = group.verses[0]!;
      const last = group.verses[group.verses.length - 1]!;
      spans.push({
        pericopeSetId,
        pericopeNumber: group.pericopeNumber,
        verses: group.verses,
        startChapterNumber: first.chapterNumber,
        startVerseNumber: first.verseNumber,
        endChapterNumber: last.chapterNumber,
        endVerseNumber: last.verseNumber,
      });
    }
    return ok(spans);
  } catch (error) {
    logger.error('Failed to list chapter pericope spans', { error, projectId, bookId });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function getPericopeSpan(
  projectId: number,
  bookId: number,
  chapterNumber: number,
  pericopeNumber: string
): Promise<Result<PericopeSpan>> {
  const spansResult = await listChapterPericopeSpans(projectId, bookId, chapterNumber);
  if (!spansResult.ok) return spansResult;

  const match = spansResult.data.find((span) => span.pericopeNumber === pericopeNumber);
  if (!match) return err(ErrorCode.NOT_FOUND);
  return ok(match);
}
