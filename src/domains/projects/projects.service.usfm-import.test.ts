import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/db';
import * as biblesService from '@/domains/bibles/bibles.service';
import { createChapterAssignmentForProjectUnit } from '@/domains/chapter-assignments/chapter-assignments.service';
import { logger } from '@/lib/logger';
import { getQueue } from '@/lib/queue';
import { err, ErrorCode, ok } from '@/lib/types';
import { makeBible } from '@/test/utils/test-helpers';

import * as repo from './projects.repository';
import { createProject } from './projects.service';
import { createProjectSchema } from './projects.types';
import * as usfmImportService from './usfm-import.service';

const mockTx = { _isMockTx: true };

vi.mock('@/db', () => {
  const chain = (rows: unknown[]) =>
    vi.fn(() => ({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      then: (resolve: (rows: unknown[]) => void) => resolve(rows),
    }));
  return {
    db: {
      transaction: vi.fn(),
      selectDistinct: chain([]),
      select: chain([]),
      query: { books: { findMany: vi.fn().mockResolvedValue([]) } },
    },
  };
});

vi.mock('@/domains/bibles/bibles.service', () => ({ getBibleRecordById: vi.fn() }));

vi.mock('@/lib/queue', () => ({
  getQueue: vi.fn(),
  QUEUE_NAMES: {
    DBL_INGEST_TEXT: 'dbl-ingest-text',
    DBL_INGEST_TEXT_PRIORITY: 'dbl-ingest-text-priority',
    USFM_IMPORT_MATERIALIZE: 'usfm-import-materialize',
  },
}));

vi.mock('./projects.repository', () => ({
  getValidBookIdsForBible: vi.fn(),
  getBookDisplayNames: vi.fn(),
  insertProjectRecord: vi.fn(),
  insertProjectUnitRecord: vi.fn(),
  insertBibleBookLinks: vi.fn(),
  insertUsfmImports: vi.fn(),
}));

vi.mock('./usfm-import.service', () => ({
  parseUsfmFiles: vi.fn(),
  materializePendingUsfmImports: vi.fn(),
}));

vi.mock('@/domains/chapter-assignments/chapter-assignments.service', () => ({
  createChapterAssignmentForProjectUnit: vi.fn(),
}));

vi.mock('./workflow-stages/workflow-stages.service', () => ({
  seedDefaultStages: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const FILES = [
  { fileName: 'gen.usfm', bookCode: 'GEN', usfm: '\\id GEN\n\\c 1\n\\v 1 x' },
  { fileName: 'mat.usfm', bookCode: 'MAT', usfm: '\\id MAT\n\\c 1\n\\v 1 y' },
];

const PARSED = FILES.map((file, index) => ({
  ...file,
  bookId: index === 0 ? 1 : 40,
  verses: [{ chapterNumber: 1, verseNumber: 1, text: 'x' }],
}));

const BASE = {
  name: 'Imported',
  isActive: true,
  sourceLanguage: 1,
  targetLanguage: 2,
  bibleId: 3,
  // The client's book list is deliberately wrong here: the files decide.
  bookId: [99],
  projectUnitStatus: 'not_started' as const,
  connectivityProfile: null,
  pericopeSetId: null,
  organization: 7,
  createdBy: 11,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(biblesService.getBibleRecordById).mockResolvedValue(ok(makeBible()));
  vi.mocked(db.transaction).mockImplementation(async (cb) => cb(mockTx as never));
  vi.mocked(repo.getValidBookIdsForBible).mockResolvedValue([1, 40, 99]);
  vi.mocked(repo.getBookDisplayNames).mockResolvedValue(['Genesis', 'Matthew']);
  vi.mocked(repo.insertProjectRecord).mockResolvedValue({ id: 500 } as never);
  vi.mocked(repo.insertProjectUnitRecord).mockResolvedValue({ id: 600 } as never);
  vi.mocked(createChapterAssignmentForProjectUnit).mockResolvedValue(ok([]));
  vi.mocked(getQueue).mockResolvedValue({ send: vi.fn() } as never);
  vi.mocked(usfmImportService.parseUsfmFiles).mockResolvedValue(ok(PARSED));
  vi.mocked(usfmImportService.materializePendingUsfmImports).mockResolvedValue(
    ok({ materialized: 2, pending: 0 })
  );
});

describe('createProject from USFM files (#419)', () => {
  it.each(['aquifer', 'youversion'] as const)(
    'does not queue missing %s source text for a blank project',
    async (provider) => {
      vi.mocked(biblesService.getBibleRecordById).mockResolvedValue(ok(makeBible({ provider })));
      vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
        { id: 99, code: 'GEN', eng_display_name: 'Genesis', createdAt: null, updatedAt: null },
      ]);
      const result = await createProject(BASE);
      expect(result.ok).toBe(true);
      expect(getQueue).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Unsupported text ingestion provider; no DBL job queued',
          context: { bibleId: 3, provider },
        })
      );
    }
  );

  it.each(['aquifer', 'youversion'] as const)(
    'aborts an import needing unsupported %s ingestion',
    async (provider) => {
      vi.mocked(biblesService.getBibleRecordById).mockResolvedValue(ok(makeBible({ provider })));
      vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
        { id: 1, code: 'GEN', eng_display_name: 'Genesis', createdAt: null, updatedAt: null },
      ]);
      expect(await createProject({ ...BASE, usfmFiles: FILES })).toEqual(
        err(ErrorCode.UNSUPPORTED_BIBLE_PROVIDER)
      );
      expect(getQueue).not.toHaveBeenCalled();
      expect(usfmImportService.materializePendingUsfmImports).not.toHaveBeenCalled();
    }
  );

  it('queues imported books until source ingestion is explicitly complete', async () => {
    vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
      { id: 1, code: 'GEN' },
      { id: 40, code: 'MAT' },
    ] as never);
    const send = vi.fn();
    vi.mocked(getQueue).mockResolvedValue({ send } as never);

    await createProject({ ...BASE, usfmFiles: FILES });

    expect(db.selectDistinct).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      'dbl-ingest-text-priority',
      { projectId: 500, bibleId: 3, bookCodes: ['GEN', 'MAT'] },
      { priority: 10 }
    );
  });

  it('does not requeue an imported book whose source ingestion is complete', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ bookId: 1 }]) }),
    } as never);
    vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
      { id: 1, code: 'GEN' },
      { id: 40, code: 'MAT' },
    ] as never);
    const send = vi.fn();
    vi.mocked(getQueue).mockResolvedValue({ send } as never);

    await createProject({ ...BASE, usfmFiles: FILES });

    expect(send).toHaveBeenCalledWith(
      'dbl-ingest-text-priority',
      { projectId: 500, bibleId: 3, bookCodes: ['MAT'] },
      { priority: 10 }
    );
  });

  it('materializes completed imports without an available queue', async () => {
    let sourceComplete = false;
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn(async () => {
          sourceComplete = true;
          return [{ bookId: 1 }, { bookId: 40 }];
        }),
      }),
    } as never);
    vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
      { id: 1, code: 'GEN' },
      { id: 40, code: 'MAT' },
    ] as never);
    vi.mocked(usfmImportService.materializePendingUsfmImports).mockImplementationOnce(async () =>
      ok({ materialized: sourceComplete ? 2 : 0, pending: sourceComplete ? 0 : 2 })
    );
    vi.mocked(getQueue).mockRejectedValue(new Error('queue unavailable'));

    const result = await createProject({ ...BASE, usfmFiles: FILES });

    expect(result).toEqual(ok({ id: 500 }));
    expect(getQueue).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('Imported USFM materialised at project creation', {
      projectId: 500,
      materialized: 2,
      pending: 0,
    });
  });

  it('creates the project for the books the files carry, not the ones the client listed', async () => {
    const result = await createProject({ ...BASE, usfmFiles: FILES });

    expect(result.ok).toBe(true);
    expect(repo.insertBibleBookLinks).toHaveBeenCalledWith(
      [
        { projectUnitId: 600, bibleId: 3, bookId: 1 },
        { projectUnitId: 600, bibleId: 3, bookId: 40 },
      ],
      mockTx
    );
    expect(createChapterAssignmentForProjectUnit).toHaveBeenCalledWith(600, 3, [1, 40], mockTx);
  });

  it('stores every file verbatim inside the creating transaction', async () => {
    await createProject({ ...BASE, usfmFiles: FILES });

    expect(repo.insertUsfmImports).toHaveBeenCalledWith(
      [
        { projectUnitId: 600, bookId: 1, fileName: 'gen.usfm', usfm: FILES[0].usfm },
        { projectUnitId: 600, bookId: 40, fileName: 'mat.usfm', usfm: FILES[1].usfm },
      ],
      mockTx
    );
  });

  it('materialises the verses after the transaction, for the imported books only', async () => {
    await createProject({ ...BASE, usfmFiles: FILES });

    expect(usfmImportService.materializePendingUsfmImports).toHaveBeenCalledWith(
      600,
      3,
      [1, 40],
      PARSED
    );
  });

  it('logs materialisation failures without failing a committed project creation', async () => {
    const failure = err(ErrorCode.USFM_INVALID);
    vi.mocked(usfmImportService.materializePendingUsfmImports).mockResolvedValue(failure);

    const result = await createProject({ ...BASE, usfmFiles: FILES });

    expect(result).toEqual(ok({ id: 500 }));
    expect(logger.error).toHaveBeenCalledWith({
      message: 'Failed to materialise imported USFM at project creation',
      context: { projectId: 500, projectUnitId: 600, error: failure.error },
    });
  });

  it('fails the creation when the ingestion job cannot be queued, instead of leaving the import stranded', async () => {
    vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
      { id: 1, code: 'GEN' },
      { id: 40, code: 'MAT' },
    ] as never);
    vi.mocked(getQueue).mockResolvedValue({
      send: vi.fn().mockRejectedValue(new Error('queue unavailable')),
    } as never);

    const result = await createProject({ ...BASE, usfmFiles: FILES });

    // The enqueue runs inside the creating transaction, so the failure rolls the project back.
    expect(result).toMatchObject({ ok: false, error: { code: ErrorCode.INTERNAL_ERROR } });
    expect(usfmImportService.materializePendingUsfmImports).not.toHaveBeenCalled();
  });

  it('still creates a blank project when the ingestion job cannot be queued', async () => {
    vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
      { id: 1, code: 'GEN', eng_display_name: 'Genesis', createdAt: null, updatedAt: null },
    ]);
    vi.mocked(getQueue).mockResolvedValue({
      send: vi.fn().mockRejectedValue(new Error('queue unavailable')),
    } as never);

    const result = await createProject({ ...BASE, bookId: [1] });

    expect(result).toEqual(ok({ id: 500 }));
    expect(logger.error).toHaveBeenCalledWith('Failed to enqueue text ingestion job', {
      error: expect.any(Error),
    });
  });

  it('writes nothing when a file fails to parse', async () => {
    vi.mocked(usfmImportService.parseUsfmFiles).mockResolvedValue(err(ErrorCode.USFM_INVALID));

    const result = await createProject({ ...BASE, usfmFiles: FILES });

    expect(result).toMatchObject({ ok: false, error: { code: ErrorCode.USFM_INVALID } });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(repo.insertUsfmImports).not.toHaveBeenCalled();
  });

  it('leaves the blank-project flow exactly alone when no files are sent', async () => {
    await createProject({ ...BASE, bookId: [1] });

    expect(usfmImportService.parseUsfmFiles).not.toHaveBeenCalled();
    expect(repo.insertUsfmImports).not.toHaveBeenCalled();
    expect(usfmImportService.materializePendingUsfmImports).not.toHaveBeenCalled();
    expect(repo.insertBibleBookLinks).toHaveBeenCalledWith(
      [{ projectUnitId: 600, bibleId: 3, bookId: 1 }],
      mockTx
    );
  });
});

describe('uSFM creation retry and milestone compatibility', () => {
  function completedBooks() {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi
        .fn()
        .mockReturnValue({ where: vi.fn().mockResolvedValue([{ bookId: 1 }, { bookId: 40 }]) }),
    } as never);
    vi.mocked(db.query.books.findMany).mockResolvedValueOnce([
      { id: 1, code: 'GEN' },
      { id: 40, code: 'MAT' },
    ] as never);
  }

  it('queues one materialization retry per completed book after an immediate failure', async () => {
    completedBooks();
    vi.mocked(usfmImportService.materializePendingUsfmImports).mockResolvedValue(
      err(ErrorCode.INTERNAL_ERROR)
    );
    const send = vi.fn().mockResolvedValue('retry-id');
    vi.mocked(getQueue).mockResolvedValue({ send } as never);

    expect(await createProject({ ...BASE, usfmFiles: FILES })).toEqual(ok({ id: 500 }));
    expect(send.mock.calls).toEqual([
      ['usfm-import-materialize', { bibleId: 3, bookId: 1 }, { singletonKey: '3:1' }],
      ['usfm-import-materialize', { bibleId: 3, bookId: 40 }, { singletonKey: '3:40' }],
    ]);
  });

  it('logs a failed retry enqueue and still attempts the remaining imported books', async () => {
    completedBooks();
    vi.mocked(usfmImportService.materializePendingUsfmImports).mockResolvedValue(
      err(ErrorCode.INTERNAL_ERROR)
    );
    const failure = new Error('queue unavailable');
    const send = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce('retry-id');
    vi.mocked(getQueue).mockResolvedValue({ send } as never);

    expect(await createProject({ ...BASE, usfmFiles: FILES })).toEqual(ok({ id: 500 }));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      'usfm-import-materialize',
      { bibleId: 3, bookId: 40 },
      { singletonKey: '3:40' }
    );
    expect(logger.error).toHaveBeenCalledWith('Failed to queue USFM materialisation retry', {
      projectId: 500,
      bibleId: 3,
      bookId: 1,
      error: failure,
    });
  });

  it('preserves project-only creation for the current sourceBibleId contract', async () => {
    const { bibleId, bookId: _bookId, projectUnitStatus: _status, ...project } = BASE;
    const input = { ...project, sourceBibleId: bibleId };
    expect(createProjectSchema.safeParse(input).success).toBe(true);
    expect(await createProject(input)).toEqual(ok({ id: 500 }));
    expect(repo.insertProjectRecord).toHaveBeenCalledWith(
      expect.objectContaining({ sourceBibleId: 3 }),
      mockTx
    );
    expect(repo.insertProjectUnitRecord).not.toHaveBeenCalled();
    expect(repo.insertBibleBookLinks).not.toHaveBeenCalled();
    expect(getQueue).not.toHaveBeenCalled();
  });

  it.each(['getQueue', 'send'])(
    'preserves the committed pending import when immediate materialization and %s fail',
    async (failurePoint) => {
      completedBooks();
      vi.mocked(usfmImportService.materializePendingUsfmImports).mockResolvedValue(
        err(ErrorCode.INTERNAL_ERROR)
      );
      const failure = new Error('queue unavailable');
      if (failurePoint === 'getQueue') vi.mocked(getQueue).mockRejectedValue(failure);
      else
        vi.mocked(getQueue).mockResolvedValue({
          send: vi.fn().mockRejectedValue(failure),
        } as never);

      expect(await createProject({ ...BASE, usfmFiles: FILES })).toEqual(ok({ id: 500 }));
      expect(repo.insertUsfmImports).toHaveBeenCalledWith(
        [
          { projectUnitId: 600, bookId: 1, fileName: 'gen.usfm', usfm: FILES[0].usfm },
          { projectUnitId: 600, bookId: 40, fileName: 'mat.usfm', usfm: FILES[1].usfm },
        ],
        mockTx
      );
      expect(logger.error).toHaveBeenCalledWith('Failed to queue USFM materialisation retry', {
        projectId: 500,
        bibleId: 3,
        bookId: 1,
        error: failure,
      });
      expect(logger.error).toHaveBeenCalledWith('Failed to queue USFM materialisation retry', {
        projectId: 500,
        bibleId: 3,
        bookId: 40,
        error: failure,
      });
    }
  );

  it('accepts imported files with sourceBibleId and persists their source Bible', async () => {
    const { bibleId, bookId: _bookId, ...project } = BASE;
    const input = { ...project, sourceBibleId: bibleId, usfmFiles: FILES };
    expect(createProjectSchema.safeParse(input).success).toBe(true);
    expect(await createProject(input)).toEqual(ok({ id: 500 }));
    expect(repo.insertProjectRecord).toHaveBeenCalledWith(
      expect.objectContaining({ sourceBibleId: 3 }),
      mockTx
    );
    expect(repo.insertProjectUnitRecord).toHaveBeenCalledTimes(1);
    expect(usfmImportService.materializePendingUsfmImports).toHaveBeenCalledWith(
      600,
      3,
      [1, 40],
      PARSED
    );
  });

  it('accepts the legacy Bible and book payload without changing its initial-unit flow', async () => {
    expect(createProjectSchema.safeParse(BASE).success).toBe(true);
    expect(await createProject(BASE)).toEqual(ok({ id: 500 }));
    expect(repo.insertProjectRecord).toHaveBeenCalledWith(
      expect.objectContaining({ sourceBibleId: 3 }),
      mockTx
    );
    expect(repo.insertProjectUnitRecord).toHaveBeenCalledTimes(1);
    expect(repo.insertBibleBookLinks).toHaveBeenCalledWith(
      [{ projectUnitId: 600, bibleId: 3, bookId: 99 }],
      mockTx
    );
  });

  it('rejects conflicting source Bible IDs before writing', async () => {
    const input = { ...BASE, sourceBibleId: 4, usfmFiles: FILES };
    expect(createProjectSchema.safeParse(input).success).toBe(false);
    expect(await createProject(input)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.VALIDATION_ERROR },
    });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(usfmImportService.parseUsfmFiles).not.toHaveBeenCalled();
  });

  it('names the imported milestone after the books in the files', async () => {
    expect(await createProject({ ...BASE, usfmFiles: FILES })).toEqual(ok({ id: 500 }));
    expect(repo.getBookDisplayNames).toHaveBeenCalledWith([1, 40], mockTx);
    expect(repo.insertProjectUnitRecord).toHaveBeenCalledWith(
      { projectId: 500, status: 'not_started', name: 'Genesis, Matthew' },
      mockTx
    );
  });

  it('names the legacy initial milestone after its requested books', async () => {
    vi.mocked(repo.getBookDisplayNames).mockResolvedValue(['Psalms']);
    expect(await createProject(BASE)).toEqual(ok({ id: 500 }));
    expect(repo.getBookDisplayNames).toHaveBeenCalledWith([99], mockTx);
    expect(repo.insertProjectUnitRecord).toHaveBeenCalledWith(
      { projectId: 500, status: 'not_started', name: 'Psalms' },
      mockTx
    );
  });
});

describe('the initial milestone name', () => {
  async function initialMilestoneNameFor(bookNames: string[]) {
    vi.mocked(repo.getBookDisplayNames).mockResolvedValue(bookNames);
    expect(await createProject(BASE)).toEqual(ok({ id: 500 }));
    return vi.mocked(repo.insertProjectUnitRecord).mock.lastCall?.[0].name ?? '';
  }

  it('lists the books when they fit the column', async () => {
    expect(await initialMilestoneNameFor(['Mark'])).toBe('Mark');
    expect(await initialMilestoneNameFor(['Genesis', 'Exodus', 'Leviticus'])).toBe(
      'Genesis, Exodus, Leviticus'
    );
  });

  it('collapses a list too long for the column to its first and last book', async () => {
    const books = Array.from({ length: 40 }, (_, index) => `Book number ${index + 1}`);
    const name = await initialMilestoneNameFor(books);
    expect(name).toBe('Book number 1 – Book number 40 (40 books)');
    expect(name.length).toBeLessThanOrEqual(255);
  });

  it('shortens the first and last names when even the collapsed form would not fit', async () => {
    const books = ['A'.repeat(200), 'Mark', 'Luke', 'Z'.repeat(200)];
    const name = await initialMilestoneNameFor(books);
    expect(name.length).toBeLessThanOrEqual(255);
    expect(name).toMatch(/^A+… – Z+… \(4 books\)$/);
  });

  it('shortens a single book name that does not fit', async () => {
    const name = await initialMilestoneNameFor(['B'.repeat(300)]);
    expect(name).toHaveLength(255);
    expect(name.endsWith('…')).toBe(true);
  });

  // 𝔸 and 𝔹 sit outside the Basic Multilingual Plane, so each is two UTF-16 code units. The odd
  // leading character puts a code-unit cut in the middle of a pair.
  it('counts characters rather than code units, so it never splits a surrogate pair', async () => {
    expect(await initialMilestoneNameFor([`x${'𝔸'.repeat(300)}`])).toBe(`x${'𝔸'.repeat(253)}…`);
    expect(
      await initialMilestoneNameFor([`x${'𝔸'.repeat(200)}`, 'Mark', 'Luke', `y${'𝔹'.repeat(200)}`])
    ).toBe(`x${'𝔸'.repeat(119)}… – y${'𝔹'.repeat(119)}… (4 books)`);
  });
});
