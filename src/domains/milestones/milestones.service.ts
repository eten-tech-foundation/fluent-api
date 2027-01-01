import type { Result } from '@/lib/types';

import { db } from '@/db';
import { runInTransaction } from '@/db/transaction';
import * as biblesService from '@/domains/bibles/bibles.service';
import * as chapterAssignmentsService from '@/domains/chapter-assignments/chapter-assignments.service';
import * as projectsService from '@/domains/projects/projects.service';
import { logger } from '@/lib/logger';
import { getQueue, QUEUE_NAMES } from '@/lib/queue';
import { err, ErrorCode, ok } from '@/lib/types';

import type {
  CreateMilestoneInput,
  MilestoneRow,
  MilestoneSummaryRow,
  UpdateMilestoneInput,
} from './milestones.types';

import * as repo from './milestones.repository';

export async function createMilestone(
  projectId: number,
  sourceBibleId: number,
  input: CreateMilestoneInput
): Promise<Result<MilestoneRow>> {
  try {
    const validBookIds = await repo.getValidBookIdsForBible(sourceBibleId, input.bookIds);
    if (validBookIds.length !== input.bookIds.length) {
      return err(ErrorCode.INVALID_BIBLE_BOOKS);
    }

    const source = await biblesService.getBibleRecordById(sourceBibleId);
    if (!source.ok) return source;

    const result = await runInTransaction(async (tx) => {
      await projectsService.lockProjectById(projectId, tx);

      const milestone = await repo.insertMilestoneRecord(
        projectId,
        {
          name: input.name,
          type: input.type,
          status: input.status,
          connectivityProfile: input.connectivityProfile,
        },
        tx
      );

      const existingAssignments = await repo.getExistingBookAssignmentsForProject(
        projectId,
        input.bookIds,
        tx
      );
      const activeAssignments = existingAssignments.filter((a) => !a.deletedAt);
      if (activeAssignments.length > 0) {
        return err(ErrorCode.VALIDATION_ERROR);
      }

      const softDeletedAssignments = existingAssignments.filter((a) => a.deletedAt);
      const softDeletedBookIds = new Set(softDeletedAssignments.map((a) => a.bookId));

      const newBooks = input.bookIds.filter((id) => !softDeletedBookIds.has(id));

      if (newBooks.length > 0) {
        const links = newBooks.map((bookId) => ({
          projectUnitId: milestone.id,
          bibleId: sourceBibleId,
          bookId,
        }));
        await repo.insertBibleBookLinks(links, tx);
      }

      if (softDeletedAssignments.length > 0) {
        await Promise.all(
          softDeletedAssignments.map((assignment) =>
            repo.moveBookToMilestone(assignment.bookId, assignment.projectUnitId, milestone.id, tx)
          )
        );
      }

      let booksToIngest: number[] = [];
      if (newBooks.length > 0) {
        const chapterAssignmentsResult =
          await chapterAssignmentsService.createChapterAssignmentForProjectUnit(
            milestone.id,
            sourceBibleId,
            newBooks,
            tx
          );

        if (!chapterAssignmentsResult.ok) return chapterAssignmentsResult;

        const assignedBookIds = new Set(chapterAssignmentsResult.data.map((a) => a.bookId));
        booksToIngest = newBooks.filter((id) => !assignedBookIds.has(id));
      }

      return ok({ milestone, booksToIngest });
    });
    if (!result.ok) return result;

    if (result.data.booksToIngest.length > 0) {
      if (source.data.provider !== 'dbl') {
        logger.warn({
          message: 'Unsupported text ingestion provider; no DBL job queued',
          context: { bibleId: sourceBibleId, provider: source.data?.provider },
        });
      }
      const bookRecords =
        source.data.provider === 'dbl' ? await repo.getBooksByIds(result.data.booksToIngest) : [];

      let boss;
      try {
        if (bookRecords.length > 0) boss = await getQueue();
      } catch (e) {
        logger.error({
          message: 'Failed to get queue for DBL ingest',
          context: { bibleId: sourceBibleId, error: e },
        });
      }
      if (boss) {
        for (const book of bookRecords) {
          try {
            await boss.send(
              QUEUE_NAMES.DBL_INGEST_TEXT_PRIORITY,
              {
                bibleId: sourceBibleId,
                bookCodes: [book.code],
                projectUnitId: result.data.milestone.id,
              },
              { priority: 10 }
            );
          } catch (e) {
            logger.error({
              message: 'Failed to enqueue DBL ingest job',
              context: { bibleId: sourceBibleId, bookCode: book.code, error: e },
            });
          }
        }
      }
    } else {
      logger.info({
        message: 'No valid books found for Bible, skipping text ingestion',
        context: { bibleId: sourceBibleId },
      });
    }

    const enrichedMilestone = await repo.getByIdForProject(projectId, result.data.milestone.id);
    if (!enrichedMilestone) return err(ErrorCode.NOT_FOUND);

    return ok(enrichedMilestone);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to create milestone',
      context: { projectId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function listMilestonesForProject(projectId: number): Promise<Result<MilestoneRow[]>> {
  try {
    const milestones = await repo.listByProjectId(projectId);
    return ok(milestones);
  } catch (error) {
    logger.error({ cause: error, message: 'Failed to list milestones', context: { projectId } });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function listMilestonesForProjects(
  projectIds: number[]
): Promise<Result<MilestoneSummaryRow[]>> {
  try {
    const milestones = await repo.listSummariesByProjectIds(projectIds);
    return ok(milestones);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to list milestones for projects',
      context: { projectIds },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function getMilestone(
  projectId: number,
  milestoneId: number
): Promise<Result<MilestoneRow>> {
  try {
    const milestone = await repo.getByIdForProject(projectId, milestoneId);
    if (!milestone) return err(ErrorCode.NOT_FOUND);
    return ok(milestone);
  } catch (error) {
    logger.error({ cause: error, message: 'Failed to get milestone', context: { milestoneId } });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function updateMilestone(
  projectId: number,
  milestoneId: number,
  input: UpdateMilestoneInput,
  sourceBibleId: number | null
): Promise<Result<MilestoneRow>> {
  try {
    const existing = await repo.getByIdForProject(projectId, milestoneId);
    if (!existing) return err(ErrorCode.NOT_FOUND);

    const { moveBooks, addBooks, removeBooks, ...updates } = input;

    if (addBooks && addBooks.length > 0 && !sourceBibleId) {
      return err(ErrorCode.VALIDATION_ERROR);
    }

    const source =
      addBooks?.length && sourceBibleId
        ? await biblesService.getBibleRecordById(sourceBibleId)
        : ok(null);
    if (!source.ok) return source;

    let booksToIngestIds: number[] = [];

    const result = await runInTransaction(async (tx) => {
      await projectsService.lockProjectById(projectId, tx);
      const current = await repo.getByIdForProject(projectId, milestoneId, tx);
      if (!current) return err(ErrorCode.NOT_FOUND);

      await repo.updateMilestoneRecord(milestoneId, updates, tx);

      if (moveBooks && moveBooks.length > 0) {
        // Authorization: verify all target milestones belong to the same project
        const sourceBookIds = new Set(current.bookIds);
        for (const move of moveBooks) {
          if (!sourceBookIds.has(move.bookId)) {
            return err(ErrorCode.INVALID_BIBLE_BOOKS);
          }
          const targetMilestone = await repo.getMilestoneById(move.targetMilestoneId, tx);
          if (!targetMilestone || targetMilestone.projectId !== projectId) {
            return err(ErrorCode.FORBIDDEN);
          }
        }

        await Promise.all(
          moveBooks.map((move) =>
            repo.moveBookToMilestone(move.bookId, milestoneId, move.targetMilestoneId, tx)
          )
        );
      }

      if (addBooks && addBooks.length > 0 && sourceBibleId) {
        const validBookIds = await repo.getValidBookIdsForBible(sourceBibleId, addBooks, tx);
        if (validBookIds.length !== addBooks.length) {
          return err(ErrorCode.INVALID_BIBLE_BOOKS);
        }

        const existingAssignments = await repo.getExistingBookAssignmentsForProject(
          projectId,
          addBooks,
          tx
        );
        const activeAssignments = existingAssignments.filter((a) => !a.deletedAt);
        if (activeAssignments.length > 0) {
          return err(ErrorCode.VALIDATION_ERROR);
        }

        const softDeletedAssignments = existingAssignments.filter((a) => a.deletedAt);
        const softDeletedBookIds = new Set(softDeletedAssignments.map((a) => a.bookId));

        // Restore soft-deleted books by moving them to the current milestone
        if (softDeletedAssignments.length > 0) {
          await Promise.all(
            softDeletedAssignments.map((assignment) =>
              repo.moveBookToMilestone(assignment.bookId, assignment.projectUnitId, milestoneId, tx)
            )
          );
        }

        const trulyNewBooks = addBooks.filter((id) => !softDeletedBookIds.has(id));

        if (trulyNewBooks.length > 0) {
          const links = trulyNewBooks.map((bookId) => ({
            projectUnitId: milestoneId,
            bibleId: sourceBibleId,
            bookId,
          }));
          await repo.insertBibleBookLinks(links, tx);

          const chapterAssignmentsResult =
            await chapterAssignmentsService.createChapterAssignmentForProjectUnit(
              milestoneId,
              sourceBibleId,
              trulyNewBooks,
              tx
            );
          if (!chapterAssignmentsResult.ok) return chapterAssignmentsResult;

          const assignedBookIds = new Set(chapterAssignmentsResult.data.map((a) => a.bookId));
          booksToIngestIds = trulyNewBooks.filter((id) => !assignedBookIds.has(id));
        }
      }

      if (removeBooks && removeBooks.length > 0) {
        // Soft delete the book links, retaining translated data and chapter assignments
        await repo.deleteBibleBookLinks(milestoneId, removeBooks, tx);
      }

      return ok(undefined);
    });
    if (!result.ok) return result;

    if (booksToIngestIds.length > 0) {
      const enqueueBooksForIngestion = await repo.getBooksByIds(booksToIngestIds);

      if (enqueueBooksForIngestion.length > 0 && sourceBibleId) {
        if (source.data?.provider !== 'dbl') {
          logger.warn({
            message: 'Unsupported text ingestion provider; no DBL job queued',
            context: { bibleId: sourceBibleId, provider: source.data?.provider },
          });
        }
        let boss;
        try {
          if (source.data?.provider === 'dbl') boss = await getQueue();
        } catch (e) {
          logger.error({ message: 'Failed to get queue for DBL ingest', context: { error: e } });
        }
        if (boss) {
          for (const book of enqueueBooksForIngestion) {
            try {
              await boss.send(
                QUEUE_NAMES.DBL_INGEST_TEXT_PRIORITY,
                {
                  bibleId: sourceBibleId,
                  bookCodes: [book.code],
                  projectUnitId: milestoneId,
                },
                { priority: 10 }
              );
            } catch (e) {
              logger.error({
                message: 'Failed to enqueue DBL ingest job',
                context: { bibleId: sourceBibleId, bookCode: book.code, error: e },
              });
            }
          }
        }
      }
    }

    const updated = await repo.getByIdForProject(projectId, milestoneId);
    if (!updated) return err(ErrorCode.NOT_FOUND);
    return ok(updated);
  } catch (error) {
    logger.error({
      cause: error,
      message: 'Failed to update milestone',
      context: { milestoneId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}

export async function deleteMilestone(
  projectId: number,
  milestoneId: number
): Promise<Result<void>> {
  try {
    const existing = await repo.getByIdForProject(projectId, milestoneId);
    if (!existing) return err(ErrorCode.NOT_FOUND);

    await db.transaction(async (tx) => {
      await projectsService.lockProjectById(projectId, tx);
      await repo.deleteMilestoneRecord(milestoneId, tx);
    });

    return ok(undefined);
  } catch (error: any) {
    logger.error({
      cause: error,
      message: 'Failed to delete milestone',
      context: { milestoneId },
    });
    return err(ErrorCode.INTERNAL_ERROR);
  }
}
