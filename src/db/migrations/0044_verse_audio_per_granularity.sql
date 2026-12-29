-- #554 (D18): a verse and a pericope are different types, so each gets its own recording,
-- primary take and conflict state. A pericope is anchored at its first verse, so a verse
-- recorded there used to share one row with it and only one of them could be primary.
DROP INDEX "uq_verse_audio_per_bible_text";--> statement-breakpoint
CREATE UNIQUE INDEX "uq_verse_audio_per_bible_text_granularity" ON "verse_audio_recordings" USING btree ("project_unit_id","bible_text_id","granularity");--> statement-breakpoint
-- Split the rows that hold takes of both types. The row keeps the type of its primary take;
-- the takes of the other type move to a new recording whose primary is the newest of them.
-- That new recording is `clean` unless it holds several takes, then it keeps the conflict
-- (or the PM's decision) of the row it came from so nobody loses the choice.
DO $$
DECLARE
  mixed RECORD;
  moved_primary integer;
  moved_count integer;
  new_recording integer;
BEGIN
  FOR mixed IN
    SELECT rec.id AS recording_id,
           rec.conflict_status AS conflict_status,
           other.granularity AS other_granularity
    FROM verse_audio_recordings rec
    LEFT JOIN verse_audio_takes active ON active.id = rec.active_take_id
    INNER JOIN verse_audio_takes other
      ON other.recording_id = rec.id
     AND other.granularity <> COALESCE(active.granularity, rec.granularity)
    GROUP BY rec.id, rec.conflict_status, other.granularity
  LOOP
    SELECT t.id INTO moved_primary
    FROM verse_audio_takes t
    WHERE t.recording_id = mixed.recording_id AND t.granularity = mixed.other_granularity
    ORDER BY t.created_at DESC, t.id DESC
    LIMIT 1;

    SELECT count(*) INTO moved_count
    FROM verse_audio_takes t
    WHERE t.recording_id = mixed.recording_id AND t.granularity = mixed.other_granularity;

    INSERT INTO verse_audio_recordings (
      project_unit_id, bible_text_id, uploaded_by, storage_object_id, content_type, size_bytes,
      duration_seconds, version_token, conflict_status, granularity, start_chapter, start_verse,
      end_chapter, end_verse, active_take_id
    )
    SELECT rec.project_unit_id, rec.bible_text_id, t.uploaded_by, t.storage_object_id,
           t.content_type, t.size_bytes, t.duration_seconds, 2,
           CASE
             WHEN moved_count > 1 AND mixed.conflict_status = 'conflict' THEN 'conflict'::verse_audio_conflict_status
             WHEN moved_count > 1 AND mixed.conflict_status = 'resolved' THEN 'resolved'::verse_audio_conflict_status
             ELSE 'clean'::verse_audio_conflict_status
           END,
           t.granularity, t.start_chapter, t.start_verse, t.end_chapter, t.end_verse, t.id
    FROM verse_audio_recordings rec
    INNER JOIN verse_audio_takes t ON t.id = moved_primary
    WHERE rec.id = mixed.recording_id
    RETURNING id INTO new_recording;

    UPDATE verse_audio_takes
    SET recording_id = new_recording
    WHERE recording_id = mixed.recording_id AND granularity = mixed.other_granularity;
  END LOOP;
END $$;--> statement-breakpoint
-- Clear the conflicts that only the type difference caused. A conflict from two takes of the
-- same passage keeps at least two takes, so a recording with a single take and no recording
-- of its own type overlapping it can only have been flagged for the other type. Same overlap
-- test as the API: same project unit and book, inclusive (chapter, verse) ranges.
WITH coverage AS (
  SELECT r.id,
         r.project_unit_id,
         r.granularity,
         bt.book_id,
         CASE WHEN r.granularity = 'pericope' AND r.start_chapter IS NOT NULL AND r.start_verse IS NOT NULL
                   AND r.end_chapter IS NOT NULL AND r.end_verse IS NOT NULL
              THEN r.start_chapter ELSE bt.chapter_number END AS start_chapter,
         CASE WHEN r.granularity = 'pericope' AND r.start_chapter IS NOT NULL AND r.start_verse IS NOT NULL
                   AND r.end_chapter IS NOT NULL AND r.end_verse IS NOT NULL
              THEN r.start_verse ELSE bt.verse_number END AS start_verse,
         CASE WHEN r.granularity = 'pericope' AND r.start_chapter IS NOT NULL AND r.start_verse IS NOT NULL
                   AND r.end_chapter IS NOT NULL AND r.end_verse IS NOT NULL
              THEN r.end_chapter ELSE bt.chapter_number END AS end_chapter,
         CASE WHEN r.granularity = 'pericope' AND r.start_chapter IS NOT NULL AND r.start_verse IS NOT NULL
                   AND r.end_chapter IS NOT NULL AND r.end_verse IS NOT NULL
              THEN r.end_verse ELSE bt.verse_number END AS end_verse
  FROM verse_audio_recordings r
  INNER JOIN bible_texts bt ON bt.id = r.bible_text_id
)
UPDATE verse_audio_recordings rec
SET conflict_status = 'clean'
FROM coverage c
WHERE c.id = rec.id
  AND rec.conflict_status = 'conflict'
  AND (SELECT count(*) FROM verse_audio_takes t WHERE t.recording_id = rec.id) <= 1
  AND NOT EXISTS (
    SELECT 1
    FROM coverage o
    WHERE o.project_unit_id = c.project_unit_id
      AND o.id <> c.id
      AND o.granularity = c.granularity
      AND o.book_id = c.book_id
      AND (c.start_chapter, c.start_verse) <= (o.end_chapter, o.end_verse)
      AND (o.start_chapter, o.start_verse) <= (c.end_chapter, c.end_verse)
  );
