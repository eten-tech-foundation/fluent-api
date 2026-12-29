-- #553: a verse audio conflict opening or closing is a change to its chapter.
-- GET /self/chapter-assignments/all only returns chapters whose updated_at is newer than
-- the client's cursor, so without this a phone never re-fetches a chapter whose only change
-- is a conflict. A trigger covers every writer of conflict_status (the upload rule, the
-- token rule, coverage scans, resolve, delete) instead of each call site remembering to.
-- The chapter is the one holding the recording's bible text: same key as the conflict
-- rollup (project unit, bible, book, chapter). Touching the row also locks it, which is
-- what lets submitChapterAssignment read the rollup without racing a conflict opening.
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
  SET updated_at = now()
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
EXECUTE FUNCTION touch_chapter_on_verse_audio_conflict_change();
