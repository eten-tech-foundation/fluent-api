CREATE TYPE "public"."comment_author_role" AS ENUM('translator', 'peer_checker', 'project_manager', 'observer');--> statement-breakpoint
CREATE TYPE "public"."comment_media_type" AS ENUM('text', 'audio');--> statement-breakpoint
CREATE TYPE "public"."comment_target_type" AS ENUM('verse', 'pericope');--> statement-breakpoint
CREATE TABLE "comment_threads" (
	"id" serial PRIMARY KEY NOT NULL,
	"chapter_assignment_id" integer NOT NULL,
	"workflow_stage" varchar(50) NOT NULL,
	"target_type" "comment_target_type" NOT NULL,
	"bible_text_id" integer,
	"pericope_set_id" integer,
	"pericope_number" varchar(50),
	"start_chapter_number" integer NOT NULL,
	"start_verse_number" integer NOT NULL,
	"end_chapter_number" integer NOT NULL,
	"end_verse_number" integer NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_comment_thread_target" CHECK (("comment_threads"."target_type" = 'verse' AND "comment_threads"."bible_text_id" IS NOT NULL AND "comment_threads"."pericope_set_id" IS NULL AND "comment_threads"."pericope_number" IS NULL) OR ("comment_threads"."target_type" = 'pericope' AND "comment_threads"."pericope_set_id" IS NOT NULL AND "comment_threads"."pericope_number" IS NOT NULL AND "comment_threads"."bible_text_id" IS NULL)),
	CONSTRAINT "chk_comment_thread_range" CHECK ("comment_threads"."start_chapter_number" > 0 AND "comment_threads"."start_verse_number" > 0 AND "comment_threads"."end_verse_number" > 0
        AND ("comment_threads"."start_chapter_number", "comment_threads"."start_verse_number") <= ("comment_threads"."end_chapter_number", "comment_threads"."end_verse_number")
        AND ("comment_threads"."target_type" <> 'verse' OR
          ("comment_threads"."start_chapter_number" = "comment_threads"."end_chapter_number" AND "comment_threads"."start_verse_number" = "comment_threads"."end_verse_number"))),
	CONSTRAINT "chk_comment_resolution" CHECK (("comment_threads"."resolved_at" IS NULL) = ("comment_threads"."resolved_by" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "comments" (
	"id" serial PRIMARY KEY NOT NULL,
	"thread_id" integer NOT NULL,
	"is_top_level" boolean DEFAULT false NOT NULL,
	"author_id" integer NOT NULL,
	"author_role" "comment_author_role" NOT NULL,
	"media_type" "comment_media_type" DEFAULT 'text' NOT NULL,
	"body" text,
	"storage_object_id" integer,
	"content_type" varchar,
	"size_bytes" integer,
	"duration_seconds" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_comment_media_payload" CHECK (("comments"."media_type" = 'text' AND "comments"."body" IS NOT NULL AND "comments"."body" ~ '[^[:space:]]'
        AND "comments"."storage_object_id" IS NULL AND "comments"."content_type" IS NULL
        AND "comments"."size_bytes" IS NULL AND "comments"."duration_seconds" IS NULL)
        OR ("comments"."media_type" = 'audio' AND "comments"."storage_object_id" IS NOT NULL AND "comments"."body" IS NULL
        AND "comments"."content_type" IS NOT NULL AND "comments"."size_bytes" IS NOT NULL AND "comments"."size_bytes" > 0
        AND ("comments"."duration_seconds" IS NULL OR "comments"."duration_seconds" > 0)))
);
--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_chapter_assignment_id_chapter_assignments_id_fk" FOREIGN KEY ("chapter_assignment_id") REFERENCES "public"."chapter_assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_bible_text_id_bible_texts_id_fk" FOREIGN KEY ("bible_text_id") REFERENCES "public"."bible_texts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_pericope_set_id_pericope_sets_id_fk" FOREIGN KEY ("pericope_set_id") REFERENCES "public"."pericope_sets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_thread_id_comment_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."comment_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_storage_object_id_storage_objects_id_fk" FOREIGN KEY ("storage_object_id") REFERENCES "public"."storage_objects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_comment_threads_assignment_stage" ON "comment_threads" USING btree ("chapter_assignment_id","workflow_stage","resolved_at");--> statement-breakpoint
CREATE INDEX "idx_comment_threads_bible_text" ON "comment_threads" USING btree ("bible_text_id") WHERE "comment_threads"."bible_text_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_comments_one_top_level_per_thread" ON "comments" USING btree ("thread_id") WHERE "comments"."is_top_level" = true;--> statement-breakpoint
CREATE INDEX "idx_comments_thread_created" ON "comments" USING btree ("thread_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_comments_storage_object" ON "comments" USING btree ("storage_object_id") WHERE "comments"."storage_object_id" IS NOT NULL;