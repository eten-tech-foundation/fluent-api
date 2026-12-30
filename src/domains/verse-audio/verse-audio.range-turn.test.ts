import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ok } from '@/lib/types';

import type { UploadTurnContext } from './verse-audio.types';

import { uploadRangeRecording } from './verse-audio.range.service';
import * as repo from './verse-audio.repository';
import { recordWithUrl } from './verse-audio.test-fixtures';
import { VERSE_AUDIO_GRANULARITY } from './verse-audio.types';
import { uploadRecording } from './verse-audio.upload.service';

vi.mock('./verse-audio.repository', () => ({ getBibleTextById: vi.fn() }));
vi.mock('./verse-audio.upload.service', () => ({ uploadRecording: vi.fn() }));

const turn: UploadTurnContext = {
  assignment: {
    organizationId: 1,
    projectId: 1,
    assignedUserId: 7,
    peerCheckerId: null,
    status: 'draft',
  },
  stages: [{ defaultName: 'draft' }],
  uploaderHasTurn: false,
};

const rangeInput = {
  projectUnitId: 12,
  bibleTextId: 3401,
  uploadedBy: 8,
  contentType: 'audio/mp4' as const,
  data: Buffer.from('range-abcd'),
  granularity: VERSE_AUDIO_GRANULARITY.PERICOPE,
  startChapter: 1,
  startVerse: 3,
  endChapter: 1,
  endVerse: 8,
};

describe('uploadRangeRecording turn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(repo.getBibleTextById).mockResolvedValue(
      ok({ id: 3401, bookId: 40, chapterNumber: 1, verseNumber: 3 })
    );
    vi.mocked(uploadRecording).mockResolvedValue(ok(recordWithUrl));
  });

  it('hands the turn to the upload rule, so a pericope follows the same rule as a verse', async () => {
    await uploadRangeRecording({ ...rangeInput, turn });

    expect(uploadRecording).toHaveBeenCalledWith(expect.objectContaining({ turn }));
  });

  it('keeps the token rule for an older mobile build, which has no turn', async () => {
    await uploadRangeRecording({ ...rangeInput, turn: null });

    expect(uploadRecording).toHaveBeenCalledWith(expect.objectContaining({ turn: null }));
  });
});
