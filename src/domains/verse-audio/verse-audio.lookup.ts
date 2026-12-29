import type { Result } from '@/lib/types';

import { ErrorCode } from '@/lib/types';

import type { VerseAudioGranularity, VerseAudioRecord } from './verse-audio.types';

import * as repo from './verse-audio.repository';
import { VERSE_AUDIO_GRANULARITY } from './verse-audio.types';

/**
 * Finds the recording a request names (#554). With `granularity` it is exactly that row.
 * Without it (the older identity: just the verse) it is the verse recording, or the
 * pericope recording when the verse has none, so a caller that doesn't know the type keeps
 * working.
 */
export async function findRecording(
  projectUnitId: number,
  bibleTextId: number,
  granularity?: VerseAudioGranularity
): Promise<Result<VerseAudioRecord>> {
  if (granularity !== undefined) {
    return repo.get(projectUnitId, bibleTextId, granularity);
  }
  const verse = await repo.get(projectUnitId, bibleTextId, VERSE_AUDIO_GRANULARITY.VERSE);
  if (verse.ok || verse.error.code !== ErrorCode.VERSE_AUDIO_NOT_FOUND) {
    return verse;
  }
  return repo.get(projectUnitId, bibleTextId, VERSE_AUDIO_GRANULARITY.PERICOPE);
}
