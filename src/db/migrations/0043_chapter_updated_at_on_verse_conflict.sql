-- #553: a verse audio conflict opening or closing is a change to its chapter.
-- GET /self/chapter-assignments/all only returns chapters whose updated_at is newer than
-- the client's cursor, so without this a phone never re-fetches a chapter whose only change
-- is a conflict. A trigger covers every writer of conflict_status (the upload rule, the
-- token rule, coverage scans, resolve, delete) instead of each call site remembering to.
-- The chapter is the one holding the recording's bible text: same key as the conflict
-- rollup (project unit, bible, book, chapter). Touching the row also locks it, which is
-- what lets submitChapterAssignment read the rollup without racing a conflict opening.
-- updated_at is the sync cursor, so it must move forward in commit order. now() is the
-- start of the transaction: an upload that began first and waited for the chapter lock would
-- write an older time than a commit that already happened, and a phone that synced from the
-- later one would never see it. Same fix as the catalogue allocator (0038): the clock when
-- the row is written, in UTC, never behind the previous value.
CREATE OR REPLACE FUNCTION touch_chapter_on_verse_audio_conflict_change()
RETURNS trigger AS $$
DECLARE
  changed verse_audio_recordings%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    changed := OLD;
  ELSE
    changed := NEW;
  END IF;

  UPDATE chapter_assignments ca
  SET updated_at = GREATEST(
    date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'),
    ca.updated_at + interval '1 millisecond'
  )
  FROM bible_texts bt
  WHERE bt.id = changed.bible_text_id
    AND ca.project_unit_id = changed.project_unit_id
    AND ca.bible_id = bt.bible_id
    AND ca.book_id = bt.book_id
    AND ca.chapter_number = bt.chapter_number;

  RETURN changed;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_touch_chapter_on_verse_conflict_insert ON verse_audio_recordings;--> statement-breakpoint
CREATE TRIGGER trg_touch_chapter_on_verse_conflict_insert
AFTER INSERT ON verse_audio_recordings
FOR EACH ROW
WHEN (NEW.conflict_status = 'conflict')
EXECUTE FUNCTION touch_chapter_on_verse_audio_conflict_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_touch_chapter_on_verse_conflict_update ON verse_audio_recordings;--> statement-breakpoint
CREATE TRIGGER trg_touch_chapter_on_verse_conflict_update
AFTER UPDATE OF conflict_status ON verse_audio_recordings
FOR EACH ROW
WHEN (OLD.conflict_status IS DISTINCT FROM NEW.conflict_status)
EXECUTE FUNCTION touch_chapter_on_verse_audio_conflict_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_touch_chapter_on_verse_conflict_delete ON verse_audio_recordings;--> statement-breakpoint
CREATE TRIGGER trg_touch_chapter_on_verse_conflict_delete
AFTER DELETE ON verse_audio_recordings
FOR EACH ROW
WHEN (OLD.conflict_status = 'conflict')
EXECUTE FUNCTION touch_chapter_on_verse_audio_conflict_change();--> statement-breakpoint
-- Backfill: the triggers only act from now on. A chapter that already has a passage in
-- conflict keeps an old updated_at, so the incremental sync would never send its hasConflict.
UPDATE chapter_assignments ca
SET updated_at = GREATEST(
  date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'),
  ca.updated_at + interval '1 millisecond'
)
WHERE EXISTS (
  SELECT 1
  FROM verse_audio_recordings r
  JOIN bible_texts bt ON bt.id = r.bible_text_id
  WHERE r.project_unit_id = ca.project_unit_id
    AND bt.bible_id = ca.bible_id
    AND bt.book_id = ca.book_id
    AND bt.chapter_number = ca.chapter_number
    AND r.conflict_status = 'conflict'
);--> statement-breakpoint
-- Backfill: a chapter whose passages the PM already resolved still has the claim flags the
-- resolve used to leave behind. Only a chapter with no passage in conflict and at least one
-- resolved passage is cleared: a claim conflict with no recording involved stays as it is.
-- updated_at moves with it, so the phones that hold the flag read the chapter again.
UPDATE chapter_assignments ca
SET has_claim_conflict = false,
    claim_conflict_user_id = NULL,
    updated_at = GREATEST(
      date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'),
      ca.updated_at + interval '1 millisecond'
    )
WHERE (ca.has_claim_conflict OR ca.claim_conflict_user_id IS NOT NULL)
  AND EXISTS (
    SELECT 1
    FROM verse_audio_recordings r
    JOIN bible_texts bt ON bt.id = r.bible_text_id
    WHERE r.project_unit_id = ca.project_unit_id
      AND bt.bible_id = ca.bible_id
      AND bt.book_id = ca.book_id
      AND bt.chapter_number = ca.chapter_number
      AND r.conflict_status = 'resolved'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM verse_audio_recordings r
    JOIN bible_texts bt ON bt.id = r.bible_text_id
    WHERE r.project_unit_id = ca.project_unit_id
      AND bt.bible_id = ca.bible_id
      AND bt.book_id = ca.book_id
      AND bt.chapter_number = ca.chapter_number
      AND r.conflict_status = 'conflict'
  );
