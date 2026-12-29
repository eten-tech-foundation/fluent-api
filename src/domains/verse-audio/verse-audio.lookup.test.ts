import { beforeEach, describe, expect, it, vi } from 'vitest';

import { err, ErrorCode, ok } from '@/lib/types';

import { findRecording } from './verse-audio.lookup';
import * as repo from './verse-audio.repository';
import { record } from './verse-audio.test-fixtures';

vi.mock('./verse-audio.repository', () => ({ get: vi.fn() }));

describe('findRecording (#554)', () => {
  const notFound = err(ErrorCode.VERSE_AUDIO_NOT_FOUND);
  const verseRecord = { ...record, id: 1, granularity: 'verse' as const };
  const pericopeRecord = { ...record, id: 2, granularity: 'pericope' as const };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('asks for exactly the type it is given', async () => {
    vi.mocked(repo.get).mockResolvedValue(ok(pericopeRecord));

    const result = await findRecording(7, 99, 'pericope');

    expect(result).toEqual(ok(pericopeRecord));
    expect(repo.get).toHaveBeenCalledTimes(1);
    expect(repo.get).toHaveBeenCalledWith(7, 99, 'pericope');
  });

  it('does not fall back when a type was asked for and is missing', async () => {
    vi.mocked(repo.get).mockResolvedValue(notFound);

    const result = await findRecording(7, 99, 'verse');

    expect(result).toEqual(notFound);
    expect(repo.get).toHaveBeenCalledTimes(1);
  });

  it('without a type, the verse recording answers when it exists', async () => {
    vi.mocked(repo.get).mockResolvedValueOnce(ok(verseRecord));

    const result = await findRecording(7, 99);

    expect(result).toEqual(ok(verseRecord));
    expect(repo.get).toHaveBeenCalledTimes(1);
    expect(repo.get).toHaveBeenCalledWith(7, 99, 'verse');
  });

  it('without a type, the pericope recording answers when the verse has none', async () => {
    vi.mocked(repo.get).mockResolvedValueOnce(notFound).mockResolvedValueOnce(ok(pericopeRecord));

    const result = await findRecording(7, 99);

    expect(result).toEqual(ok(pericopeRecord));
    expect(repo.get).toHaveBeenNthCalledWith(1, 7, 99, 'verse');
    expect(repo.get).toHaveBeenNthCalledWith(2, 7, 99, 'pericope');
  });

  it('without a type, a real error from the verse lookup is returned, not hidden by the fallback', async () => {
    const failure = err(ErrorCode.INTERNAL_ERROR);
    vi.mocked(repo.get).mockResolvedValueOnce(failure);

    const result = await findRecording(7, 99);

    expect(result).toEqual(failure);
    expect(repo.get).toHaveBeenCalledTimes(1);
  });
});
