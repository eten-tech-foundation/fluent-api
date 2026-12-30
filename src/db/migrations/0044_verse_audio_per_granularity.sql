-- #554 (D18): a verse and a pericope are different types, so each gets its own recording,
-- primary take and conflict state. A pericope is anchored at its first verse, so a verse
-- recorded there used to share one row with it and only one of them could be primary.
--
-- What this migration does, in order:
--   1. Swaps the unique index (project unit, verse) for (project unit, verse, granularity).
--   2. Splits every row that holds takes of both types. The row keeps the type of its primary take;
--      the takes of the other type move to a new recording, primary = the newest of them.
--   3. Re-marks the conflicts the old code could not see. The old scan only looked at the primary
--      take's coverage, so a pericope hidden as an alternate in a verse row never flagged, or was
--      flagged by, a pericope it overlapped. After the split that pericope is a recording of its own:
--      every pair of overlapping recordings of the SAME type, where at least one was created by the
--      split, is put in conflict on both sides. Same contract as markIntersectingCoverageConflicts:
--      a `resolved` recording is never reopened (it still counts as the neighbour of a flagged one).
--   4. Clears a single-take `conflict` only when a recording of the OTHER type overlaps it and none
--      of its own type does: that is the conflict the type difference caused. A single-take
--      conflict with no recording of the other type overlapping it is kept.
--
-- Deploy assumptions. Read before shipping:
--   * Same release as the upload rule (#552) and the chapter conflict rollup (#553). Step 4 reads a
--     single-take `conflict` as "flagged by the type difference", which holds for data written by
--     the old upload code. After #552 a single take can also be a legitimate "not your turn"
--     conflict. One case stays ambiguous: the verse of someone who lost their turn, sitting inside a
--     pericope. Step 4 clears it. So do not apply this migration to a database that has already
--     run #552 on its own.
--   * Deploy window. .github/workflows/deploy.yml runs `db:migrate` BEFORE the new app is live, and
--     the old app keeps serving for about 2.5 minutes. In that window the old code still:
--       - inserts with ON CONFLICT (project_unit_id, bible_text_id), the index step 1 drops, so the
--         first upload of a verse that has no recording yet fails;
--       - reads a recording by (project unit, verse) with no type, so when the verse and the pericope
--         both exist it can attach a new take to the recording of the other type.
--     This migration cannot fix that afterwards: it has already run. The deploy order stays as it is.
--   * Check after the deploy: takes whose type differs from their recording's. Expect 0 rows.
--
--       SELECT t.id AS take_id, t.recording_id, t.granularity AS take_granularity,
--              r.granularity AS recording_granularity, r.project_unit_id, r.bible_text_id
--       FROM verse_audio_takes t
--       JOIN verse_audio_recordings r ON r.id = t.recording_id
--       WHERE t.granularity <> r.granularity;
--
--   * Repair, only if the check returns rows. Text only: db:migrate never runs it, and it needs a
--     decision first. When a recording of the take's own type already exists at the same
--     (project unit, verse), move the take into it:
--
--       UPDATE verse_audio_takes t
--       SET recording_id = r2.id
--       FROM verse_audio_recordings r, verse_audio_recordings r2
--       WHERE t.recording_id = r.id AND t.granularity <> r.granularity
--         AND r2.project_unit_id = r.project_unit_id AND r2.bible_text_id = r.bible_text_id
--         AND r2.granularity = t.granularity;
--
--     When no recording of that type exists, the split in step 2 can be run again as it is. Review
--     active_take_id, version_token and conflict_status of the recordings it touches afterwards.
DROP INDEX "uq_verse_audio_per_bible_text";--> statement-breakpoint
CREATE UNIQUE INDEX "uq_verse_audio_per_bible_text_granularity" ON "verse_audio_recordings" USING btree ("project_unit_id","bible_text_id","granularity");--> statement-breakpoint
-- Where each recording sits on the chapter's verse line, as the API computes it: a pericope uses
-- its persisted range, a verse its own anchor. Same project unit and book, inclusive
-- (chapter, verse) ranges. Temporary: dropped at the end of this migration.
CREATE TEMP VIEW verse_audio_coverage_0044 AS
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
INNER JOIN bible_texts bt ON bt.id = r.bible_text_id;--> statement-breakpoint
-- The recordings the split below creates.
CREATE TEMP TABLE verse_audio_split_0044 (id integer PRIMARY KEY);--> statement-breakpoint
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

    INSERT INTO verse_audio_split_0044 (id) VALUES (new_recording);

    UPDATE verse_audio_takes
    SET recording_id = new_recording
    WHERE recording_id = mixed.recording_id AND granularity = mixed.other_granularity;
  END LOOP;
END $$;--> statement-breakpoint
-- Step 3: every overlap of two recordings of the same type where one of them came out of the
-- split is a conflict on both sides. A recording already in conflict stays; a `resolved` one stays.
UPDATE verse_audio_recordings rec
SET conflict_status = 'conflict'
FROM verse_audio_coverage_0044 c
WHERE c.id = rec.id
  AND rec.conflict_status = 'clean'
  AND EXISTS (
    SELECT 1
    FROM verse_audio_coverage_0044 o
    WHERE o.project_unit_id = c.project_unit_id
      AND o.id <> c.id
      AND o.granularity = c.granularity
      AND o.book_id = c.book_id
      AND (c.id IN (SELECT id FROM verse_audio_split_0044) OR o.id IN (SELECT id FROM verse_audio_split_0044))
      AND (c.start_chapter, c.start_verse) <= (o.end_chapter, o.end_verse)
      AND (o.start_chapter, o.start_verse) <= (c.end_chapter, c.end_verse)
  );--> statement-breakpoint
-- Step 4: clear the conflict only the type difference caused. A recording with a single take that
-- is in conflict, with a recording of the OTHER type overlapping it and none of its own type.
UPDATE verse_audio_recordings rec
SET conflict_status = 'clean'
FROM verse_audio_coverage_0044 c
WHERE c.id = rec.id
  AND rec.conflict_status = 'conflict'
  AND (SELECT count(*) FROM verse_audio_takes t WHERE t.recording_id = rec.id) <= 1
  AND EXISTS (
    SELECT 1
    FROM verse_audio_coverage_0044 o
    WHERE o.project_unit_id = c.project_unit_id
      AND o.id <> c.id
      AND o.granularity <> c.granularity
      AND o.book_id = c.book_id
      AND (c.start_chapter, c.start_verse) <= (o.end_chapter, o.end_verse)
      AND (o.start_chapter, o.start_verse) <= (c.end_chapter, c.end_verse)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM verse_audio_coverage_0044 o
    WHERE o.project_unit_id = c.project_unit_id
      AND o.id <> c.id
      AND o.granularity = c.granularity
      AND o.book_id = c.book_id
      AND (c.start_chapter, c.start_verse) <= (o.end_chapter, o.end_verse)
      AND (o.start_chapter, o.start_verse) <= (c.end_chapter, c.end_verse)
  );--> statement-breakpoint
DROP VIEW verse_audio_coverage_0044;--> statement-breakpoint
DROP TABLE verse_audio_split_0044;
