import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Json } from 'drizzle-zod';

import { z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  foreignKey,
  index,
  integer,
  json,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';
import { createSchemaFactory } from 'drizzle-zod';
export const userStatusEnum = pgEnum('user_status', ['invited', 'verified', 'inactive']);
export const scriptDirectionEnum = pgEnum('script_direction', ['ltr', 'rtl']);
export const bibleProviderEnum = pgEnum('bible_provider', ['dbl']);
// Publication license, global to the Bible (not a tenant/user grant). TTS_USE is the RBAC axis.
export const ttsLicenseStatusEnum = pgEnum('tts_license_status', [
  'allowed',
  'forbidden',
  'unknown',
]);
export const projectStatusEnum = pgEnum('project_status', [
  'not_started',
  'in_progress',
  'completed',
]);
export const projectAssignmentStatusEnum = pgEnum('project_assignment_status', [
  'active',
  'not_assigned',
]);
export const milestoneTypeEnum = pgEnum('milestone_type', ['text', 'audio']);

export const assignmentRoleEnum = pgEnum('assignment_role', ['drafter', 'peer_checker']);
export const verseAudioConflictStatusEnum = pgEnum('verse_audio_conflict_status', [
  'clean',
  'conflict',
  'resolved',
]);
export const verseAudioGranularityEnum = pgEnum('verse_audio_granularity', ['verse', 'pericope']);
export const commentTargetTypeEnum = pgEnum('comment_target_type', ['verse', 'pericope']);
export const commentAuthorRoleEnum = pgEnum('comment_author_role', [
  'translator',
  'peer_checker',
  'project_manager',
  'observer',
]);
export const commentMediaTypeEnum = pgEnum('comment_media_type', ['text', 'audio']);
export const roles = pgTable('roles', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 255 }).notNull().unique(),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const organizations = pgTable('organizations', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// ─── BetterAuth Core Tables ──────────────────────────────────────────────────

export const authUser = pgTable('auth_user', {
  id: varchar('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: varchar('image', { length: 255 }),
  twoFactorEnabled: boolean('two_factor_enabled').default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const authSession = pgTable('auth_session', {
  id: varchar('id', { length: 36 }).primaryKey(),
  expiresAt: timestamp('expires_at').notNull(),
  token: varchar('token', { length: 255 }).notNull().unique(),
  ipAddress: varchar('ip_address', { length: 255 }),
  userAgent: varchar('user_agent'),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => authUser.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  // Durably flags mobile sessions at sign-in time.
  // Avoids per-request UA re-parsing for rolling logic.
  isMobile: boolean('is_mobile').notNull().default(false),
  activeOrgId: integer('active_org_id').references(() => organizations.id),
});

export const authAccount = pgTable('auth_account', {
  id: varchar('id', { length: 36 }).primaryKey(),
  accountId: varchar('account_id', { length: 255 }).notNull(),
  providerId: varchar('provider_id', { length: 255 }).notNull(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => authUser.id, { onDelete: 'cascade' }),
  accessToken: varchar('access_token'),
  refreshToken: varchar('refresh_token'),
  idToken: varchar('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at'),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
  scope: varchar('scope', { length: 255 }),
  password: varchar('password', { length: 255 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const authVerification = pgTable('auth_verification', {
  id: varchar('id', { length: 36 }).primaryKey(),
  identifier: varchar('identifier', { length: 255 }).notNull(),
  value: varchar('value', { length: 255 }).notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const authAuditLog = pgTable(
  'auth_audit_log',
  {
    id: serial('id').primaryKey(),
    userId: varchar('user_id', { length: 36 }).references(() => authUser.id, {
      onDelete: 'set null',
    }),
    event: varchar('event', { length: 100 }).notNull(),
    ipAddress: varchar('ip_address', { length: 255 }),
    userAgent: varchar('user_agent'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_audit_log_user').on(table.userId),
    index('idx_audit_log_event').on(table.event),
    index('idx_audit_log_created').on(table.createdAt),
  ]
);

// ─── App Domain Tables ───────────────────────────────────────────────────────

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  authUserId: varchar('auth_user_id', { length: 36 }).references(() => authUser.id, {
    onDelete: 'set null',
  }),
  username: varchar('username', { length: 100 }).notNull().unique(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  firstName: varchar('first_name', { length: 100 }),
  lastName: varchar('last_name', { length: 100 }),

  status: userStatusEnum('status').notNull().default('invited'),
  lastActiveOrgId: integer('last_active_org_id').references(() => organizations.id),
  createdBy: integer('created_by').references((): AnyPgColumn => users.id),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// Shared commit-ordered revision allocator (migration 0038). Catalogue writes
// must use next_catalogue_watermark(), never explicit client timestamps.
export const catalogue_watermark = pgTable(
  'catalogue_watermark',
  {
    id: boolean('id').primaryKey().default(true),
    updatedAt: timestamp('updated_at').notNull(),
  },
  (table) => [check('catalogue_watermark_singleton', sql`${table.id} = true`)]
);

export const languages = pgTable('languages', {
  id: serial('id').primaryKey(),
  langName: varchar('lang_name', { length: 255 }).notNull(),
  langNameLocalized: varchar('lang_name_localized', { length: 255 }),
  langCodeIso6393: varchar('lang_code_iso_639_3', { length: 3 }).unique(),
  scriptDirection: scriptDirectionEnum('script_direction').default('ltr'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .default(sql`next_catalogue_watermark()`)
    .$onUpdate(() => sql`next_catalogue_watermark()`),
});

// ─── Pericope Tables ─────────────────────────────────────────────────────────

export const pericope_sets = pgTable('pericope_sets', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 50 }).notNull().unique(), // 'FCBH' | 'FIA'
  description: varchar('description', { length: 500 }),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// ─────────────────────────────────────────────────────────────────────────────

export const resourceProviderEnum = pgEnum('resource_provider', ['dbl', 'aquifer', 'youversion']);
export const bible_provider_resources = pgTable(
  'bible_provider_resources',
  {
    id: serial('id').primaryKey(),
    provider: resourceProviderEnum('provider').notNull(),
    externalId: varchar('external_id', { length: 255 }).notNull(),
    ttsLicenseStatus: ttsLicenseStatusEnum('tts_license_status').notNull().default('unknown'),
    licenseNotice: text('license_notice'),
    // Optional label for human diagnostics and curation; never identity or policy.
    displayName: text('display_name'),
  },
  (table) => [
    uniqueIndex('idx_bible_provider_resources_identity').on(table.provider, table.externalId),
  ]
);

export const bibles = pgTable(
  'bibles',
  {
    id: serial('id').primaryKey(),
    languageId: integer('language_id')
      .notNull()
      .references(() => languages.id),
    name: varchar('name', { length: 255 }).notNull().unique(),
    abbreviation: varchar('abbreviation', { length: 50 }).notNull().unique(),
    provider: bibleProviderEnum('provider').notNull().default('dbl'),
    externalId: varchar('external_id', { length: 255 }),
    hasAudio: boolean('has_audio').notNull().default(false),
    audioResourceId: integer('audio_resource_id').references(() => bible_provider_resources.id, {
      onDelete: 'restrict',
    }),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .default(sql`next_catalogue_watermark()`)
      .$onUpdate(() => sql`next_catalogue_watermark()`),
  },
  (table) => [
    // DBL identity: a given provider + externalId pair maps to exactly one row.
    // Partial: only rows with a non-null externalId are covered (seed data has none).
    uniqueIndex('idx_bibles_provider_external_id')
      .on(table.provider, table.externalId)
      .where(sql`${table.externalId} IS NOT NULL`),
  ]
);

export const projects = pgTable('projects', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  sourceLanguage: integer('source_language')
    .notNull()
    .references(() => languages.id),
  targetLanguage: integer('target_language')
    .notNull()
    .references(() => languages.id),
  organization: integer('organization')
    .notNull()
    .references(() => organizations.id),
  isActive: boolean('is_active').default(true),
  status: projectAssignmentStatusEnum('status').notNull().default('not_assigned'),
  createdBy: integer('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
  metadata: jsonb('metadata').$type<Json>().notNull().default({}),
  sourceBibleId: integer('source_bible_id').references(() => bibles.id),
  // Nullable — existing projects have no pericope set; new projects may select one
  pericopeSetId: integer('pericope_set_id').references(() => pericope_sets.id),
  lastActivityAt: timestamp('last_activity_at'),
});

export const project_workflow_stages = pgTable(
  'project_workflow_stages',
  {
    id: serial('id').primaryKey(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    defaultName: varchar('default_name', { length: 50 }).notNull(),
    displayName: varchar('display_name', { length: 30 }).notNull(),
    position: integer('position').notNull(),
    isFixed: boolean('is_fixed').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('uq_workflow_default_name').on(table.projectId, table.defaultName),
    uniqueIndex('uq_workflow_position').on(table.projectId, table.position),
  ]
);

export const books = pgTable('books', {
  id: serial('id').primaryKey(),
  code: varchar('code', { length: 50 }).notNull().unique(),
  eng_display_name: varchar('eng_display_name', { length: 255 }).notNull(),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .default(sql`next_catalogue_watermark()`)
    .$onUpdate(() => sql`next_catalogue_watermark()`),
});

export const pericope_verses = pgTable(
  'pericope_verses',
  {
    id: serial('id').primaryKey(),
    pericopeSetId: integer('pericope_set_id')
      .notNull()
      .references(() => pericope_sets.id, { onDelete: 'cascade' }),
    bookId: integer('book_id')
      .notNull()
      .references(() => books.id),
    chapterNumber: integer('chapter_number').notNull(),
    verseNumber: integer('verse_number').notNull(),
    section: integer('section'), // fcbh_section only; NULL for FIA
    pericopeNumber: varchar('pericope_number', { length: 20 }).notNull(), // '1', '4a', '4b'
    pericopeTitle: varchar('pericope_title', { length: 500 }), // fia_pericope_title; NULL for FCBH
  },
  (table) => [
    // verse lookup: given (set, book, chapter) find a verse's pericope
    // unique: a verse can only belong to one pericope within a set
    uniqueIndex('idx_pericope_verses_set_book_chapter_verse').on(
      table.pericopeSetId,
      table.bookId,
      table.chapterNumber,
      table.verseNumber
    ),
    // range lookup: given (set, book, pericope_number) fetch all verses in that pericope
    index('idx_pericope_verses_set_book_pericope').on(
      table.pericopeSetId,
      table.bookId,
      table.pericopeNumber,
      table.chapterNumber,
      table.verseNumber
    ),
  ]
);

/**
 * Junction table linking Bibles to their constituent Books.
 *
 * A composite unique index on (bible_id, book_id) prevents duplicate
 * associations and enables the ingestion pipeline's `onConflictDoNothing()`
 * to correctly detect existing links during re-sync.
 */
export const bible_books = pgTable(
  'bible_books',
  {
    bibleId: integer('bible_id')
      .notNull()
      .references(() => bibles.id),
    bookId: integer('book_id')
      .notNull()
      .references(() => books.id),
    // Set only after the full source book is ingested, never from partial verse presence.
    textIngestedAt: timestamp('text_ingested_at'),
    hasAudio: boolean('has_audio').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [uniqueIndex('idx_bible_books_bible_book').on(table.bibleId, table.bookId)]
);

export const project_units = pgTable('project_units', {
  id: serial('id').primaryKey(),
  projectId: integer('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull().default(''),
  type: milestoneTypeEnum('type').notNull().default('text'),
  connectivityProfile: varchar('connectivity_profile', { length: 255 }),
  status: projectStatusEnum('status').notNull().default('not_started'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const project_unit_bible_books = pgTable(
  'project_unit_bible_books',
  {
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    bibleId: integer('bible_id')
      .notNull()
      .references(() => bibles.id),
    bookId: integer('book_id')
      .notNull()
      .references(() => books.id),
    // Book-level USFM fields a translator authors once per book (#263; fluent-web#398).
    // Null falls back to the book's display name in the export, as before.
    runningHeader: varchar('running_header'),
    bookTitle: varchar('book_title'),
    // Table-of-contents fields edited by the project-metadata dialog (fluent-web#398):
    // \toc1 long name, \toc2 short name, \toc3 abbreviation. Unlike \h and \mt these
    // have no display-name fallback — a null or blank value omits the line from the
    // export entirely. Each one fills only its own line; \h and \mt come from the two
    // columns above whatever the table of contents holds.
    tocLongName: varchar('toc_long_name'),
    tocShortName: varchar('toc_short_name'),
    tocAbbreviation: varchar('toc_abbreviation'),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp('deleted_at'),
  },
  (table) => [
    primaryKey({ columns: [table.projectUnitId, table.bookId] }),
    // Target for chapter_assignments composite FK (#295). Redundant with the PK
    // for uniqueness, but Postgres/PGlite need a UNIQUE CONSTRAINT on exactly
    // these columns — a uniqueIndex alone is not accepted as an FK target.
    unique('uq_project_unit_bible_books_unit_book_bible').on(
      table.projectUnitId,
      table.bookId,
      table.bibleId
    ),
  ]
);

/**
 * Disposable, content-addressed Assistant completions. The key is the sole lookup identity;
 * epoch and contract are operational cleanup tags rather than alternate identity fields.
 */
export const assistant_artifacts = pgTable(
  'assistant_artifacts',
  {
    cacheKey: char('cache_key', { length: 64 }).primaryKey(),
    markdown: text('markdown').notNull(),
    cacheEpoch: varchar('cache_epoch', { length: 64 }).notNull(),
    outputContractVersion: varchar('output_contract_version', { length: 64 }).notNull(),
    completedAt: timestamp('completed_at').notNull().defaultNow(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => [index('idx_assistant_artifacts_expiry').on(table.expiresAt)]
);

export const bible_texts = pgTable(
  'bible_texts',
  {
    id: serial('id').primaryKey(),
    bibleId: integer('bible_id')
      .notNull()
      .references(() => bibles.id),
    bookId: integer('book_id')
      .notNull()
      .references(() => books.id),
    chapterNumber: integer('chapter_number').notNull(),
    verseNumber: integer('verse_number').notNull(),
    text: varchar('text').notNull(),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('idx_bible_texts_bible_book_chapter').on(
      table.bibleId,
      table.bookId,
      table.chapterNumber
    ),
    uniqueIndex('idx_bible_texts_bible_book_chapter_verse').on(
      table.bibleId,
      table.bookId,
      table.chapterNumber,
      table.verseNumber
    ),
  ]
);

// ─── Verse structural markers (#263; fluent-web#314) ─────────────────────────
// The paragraph-level markers a verse may open with. An allowlist rather than a
// pattern: the export emits a stored value verbatim as `\<marker>`, so anything
// outside this set — a verse or chapter marker (`v`, `c`), an identification
// marker (`id`, `h`, `mt`) or an unknown identifier — would put a structurally
// invalid line into the USFM. This is the whole USFM 3.x body-text set, so every
// paragraph the editor can legitimately author round-trips; introduction markers
// (`ip`, `io1`, …) are absent because they precede \c 1 and cannot open inside a
// verse.
export const USFM_SEMANTIC_DIVISION_MARKERS = ['sd', 'sd1', 'sd2', 'sd3', 'sd4'] as const;

// prettier-ignore
export const USFM_PARAGRAPH_MARKERS = [
  // Prose
  'p', 'm', 'po', 'pr', 'cls', 'pmo', 'pm', 'pmc', 'pmr', 'pi', 'pi1', 'pi2', 'pi3',
  'mi', 'nb', 'pc', 'ph', 'ph1', 'ph2', 'ph3', 'b',
  // Poetry
  'q', 'q1', 'q2', 'q3', 'q4', 'qr', 'qc', 'qa', 'qm', 'qm1', 'qm2', 'qm3', 'qd',
  // Lists
  'lh', 'li', 'li1', 'li2', 'li3', 'li4', 'lf', 'lim', 'lim1', 'lim2', 'lim3', 'lim4',
  // Headings and titles, which open a paragraph of their own before the verse
  's', 's1', 's2', 's3', 's4', 'sr', 'r', 'd', 'sp', ...USFM_SEMANTIC_DIVISION_MARKERS,
  'ms', 'ms1', 'ms2', 'ms3', 'mr', 'cd', 'cl',
  // Tables and explicit page breaks
  'tr', 'pb',
] as const;

// USJ paragraph context carried per verse row. `paragraphs` lists where new
// paragraphs open inside this verse's content: offset 0 means the verse itself
// opens a paragraph; a mid-text offset splits the verse across two paragraphs.
// A `p` at offset 0 may come before a second offset-0 entry: an empty \p right
// before the verse's own line, such as a poetry line (fluent-web#530).
// Null/absent = legacy row = no structure known; the USFM export then falls
// back to a single \p per chapter, exactly as before this column existed.
/**
 * Markers that open a heading block: a paragraph of their own, carrying their own words, sitting
 * before the verse that follows. A strict subset of USFM_PARAGRAPH_MARKERS — body-text markers are
 * excluded so a caller cannot store the verse's own prose as a heading and lose it from the row.
 */
export const USFM_HEADING_MARKERS = [
  's',
  's1',
  's2',
  's3',
  's4',
  'sr',
  'r',
  'd',
  'sp',
  ...USFM_SEMANTIC_DIVISION_MARKERS,
  'ms',
  'ms1',
  'ms2',
  'ms3',
  'mr',
  'cd',
  'cl',
] as const;

const usfmSemanticDivisionMarkerSet = new Set<string>(USFM_SEMANTIC_DIVISION_MARKERS);

/**
 * One heading block emitted before the verse. `text` is the heading's own words, which no
 * paragraph record can hold: a paragraph entry is a marker plus an offset into the *verse's*
 * text, and a heading belongs to no verse (fluent-web#397).
 */
export const verseHeadingTextSchema = z
  .string()
  .trim()
  .min(1)
  // The value is written straight into the USFM stream, so it can carry neither a marker
  // escape nor a line break.
  .max(300)
  .regex(/^[^\\\n\r\u2028\u2029]+$/, 'must not contain backslashes or line breaks');

export const verseHeadingSchema = z
  .object({
    marker: z.enum(USFM_HEADING_MARKERS),
    text: verseHeadingTextSchema,
  })
  .refine(({ marker }) => !usfmSemanticDivisionMarkerSet.has(marker), {
    path: ['marker'],
    message: 'semantic division markers cannot carry heading text',
  });

/** The most paragraph entries one verse row may store. */
export const MAX_VERSE_PARAGRAPHS = 20;

export const verseMarkersSchema = z
  .object({
    /** Heading blocks emitted before this verse, in order. */
    headings: z.array(verseHeadingSchema).min(1).max(4).optional(),
    paragraphs: z
      .array(
        z.object({
          // Allowlisted USFM paragraph marker (p, m, q1, pi2, …), so a stored
          // value can neither smuggle USFM syntax into the export nor stand in
          // for a structural marker the export has to own.
          marker: z.enum(USFM_PARAGRAPH_MARKERS),
          // Character offset into the verse's content where the paragraph opens.
          offset: z.number().int().min(0),
        })
      )
      .min(1)
      .max(MAX_VERSE_PARAGRAPHS)
      .optional()
      .superRefine((paragraphs, ctx) => {
        if (!paragraphs) return;
        for (let i = 1; i < paragraphs.length; i++) {
          // The one shared offset: an empty \p right before the line the verse opens, written
          // `\p` then `\q1 \v 3` (a paragraph that starts with a poetry line, fluent-web#530).
          const pBeforeVerseLine =
            i === 1 &&
            paragraphs[0].marker === 'p' &&
            paragraphs[0].offset === 0 &&
            paragraphs[1].marker !== 'p' &&
            paragraphs[1].offset === 0;
          if (paragraphs[i].offset <= paragraphs[i - 1].offset && !pBeforeVerseLine) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                'paragraph offsets must be strictly increasing, except a p at offset 0 right before the line the verse opens',
            });
            break;
          }
        }
      }),
  })
  .refine((markers) => markers.headings !== undefined || markers.paragraphs !== undefined, {
    message: 'markers must carry headings, paragraphs, or both; use null for no structure',
  })
  .nullable();

export type VerseMarkers = z.infer<typeof verseMarkersSchema>;

export const translated_verses = pgTable(
  'translated_verses',
  {
    id: serial('id').primaryKey(),
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    content: varchar('content').notNull(),
    // Structural context for this verse (#263). Nullable: legacy rows carry none.
    markers: jsonb('markers').$type<z.infer<typeof verseMarkersSchema>>(),
    bibleTextId: integer('bible_text_id')
      .notNull()
      .references(() => bible_texts.id),
    assignedUserId: integer('assigned_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex('uq_translated_verse_per_bible_text').on(table.projectUnitId, table.bibleTextId),
  ]
);

/**
 * Every object this API writes to cloud storage, so a row can always be traced
 * back to bytes that need reclaiming.
 *
 * Postgres cannot delete an object in a bucket, so cascades alone can never keep
 * storage clean: dropping a project unit cascades its recordings away and would
 * silently strand their audio. Rows here are therefore NOT cascade-deleted —
 * when the owning recording disappears, this row survives as the marker the
 * reclaim sweep uses to delete the object and stamp deletedAt.
 *
 * Chosen over a DB trigger writing a tombstone queue (reviewer call on PR #224):
 * triggers are invisible from application code, which rots without a dedicated
 * DBA.
 */
export const storage_objects = pgTable(
  'storage_objects',
  {
    id: serial('id').primaryKey(),
    bucket: varchar('bucket').notNull(),
    key: varchar('key').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    /** Set once the object has actually been removed from the bucket. */
    deletedAt: timestamp('deleted_at'),
  },
  (table) => [
    uniqueIndex('uq_storage_object_bucket_key').on(table.bucket, table.key),
    index('idx_storage_objects_unreclaimed').on(table.deletedAt),
  ]
);

/**
 * One row per recorded unit (project unit + bible text). Active-take blob
 * metadata stays denormalized here for the happy path; conflict history and
 * non-active takes live on verse_audio_takes.
 */
export const verse_audio_recordings = pgTable(
  'verse_audio_recordings',
  {
    id: serial('id').primaryKey(),
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    bibleTextId: integer('bible_text_id')
      .notNull()
      .references(() => bible_texts.id),
    uploadedBy: integer('uploaded_by')
      .notNull()
      .references(() => users.id),
    // Deliberately no cascade: the storage row must outlive the recording so the
    // sweep can still find and delete the object it points at.
    storageObjectId: integer('storage_object_id').references(() => storage_objects.id),
    contentType: varchar('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    durationSeconds: real('duration_seconds'),
    /** Monotonic token clients send as baseVersionToken on upload. */
    versionToken: integer('version_token').notNull().default(1),
    conflictStatus: verseAudioConflictStatusEnum('conflict_status').notNull().default('clean'),
    /**
     * Coverage of the active take (denormalized). Per-take shape lives on
     * verse_audio_takes so conflicted non-active takes keep their own range.
     */
    granularity: verseAudioGranularityEnum('granularity').notNull().default('verse'),
    startChapter: integer('start_chapter'),
    startVerse: integer('start_verse'),
    endChapter: integer('end_chapter'),
    endVerse: integer('end_verse'),
    /** Canonical take while clean; during conflict still points at the prior active take. */
    // eslint-disable-next-line ts/no-use-before-define -- circular FK with verse_audio_takes.recordingId
    activeTakeId: integer('active_take_id').references((): AnyPgColumn => verse_audio_takes.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex('uq_verse_audio_per_bible_text').on(table.projectUnitId, table.bibleTextId),
    index('idx_verse_audio_recordings_project_unit').on(table.projectUnitId),
  ]
);

/**
 * Individual audio takes for a recorded unit. Multiple rows per unit when
 * offline sync diverges (conflict) or after successive re-recordings.
 *
 * Storage objects are deliberately not cascade-deleted: the reclaim sweep uses
 * the surviving storage_objects row to delete bucket bytes.
 */
export const verse_audio_takes = pgTable(
  'verse_audio_takes',
  {
    id: serial('id').primaryKey(),
    recordingId: integer('recording_id')
      .notNull()
      .references(() => verse_audio_recordings.id, { onDelete: 'cascade' }),
    uploadedBy: integer('uploaded_by')
      .notNull()
      .references(() => users.id),
    storageObjectId: integer('storage_object_id').references(() => storage_objects.id),
    contentType: varchar('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    durationSeconds: real('duration_seconds'),
    /** SHA-256 hex of the audio bytes — suppresses false conflicts on retry. */
    contentHash: varchar('content_hash', { length: 64 }).notNull(),
    /** Take coverage — retained when a conflicting take has a different verse/range shape. */
    granularity: verseAudioGranularityEnum('granularity').notNull().default('verse'),
    startChapter: integer('start_chapter'),
    startVerse: integer('start_verse'),
    endChapter: integer('end_chapter'),
    endVerse: integer('end_verse'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index('idx_verse_audio_takes_recording').on(table.recordingId),
    uniqueIndex('uq_verse_audio_take_content_hash').on(table.recordingId, table.contentHash),
  ]
);

export const chapter_assignments = pgTable(
  'chapter_assignments',
  {
    id: serial('id').primaryKey(),
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    bibleId: integer('bible_id')
      .notNull()
      .references(() => bibles.id),
    bookId: integer('book_id')
      .notNull()
      .references(() => books.id),
    chapterNumber: integer('chapter_number').notNull(),
    assignedUserId: integer('assigned_user_id').references(() => users.id),
    peerCheckerId: integer('peer_checker_id').references(() => users.id),
    status: varchar('chapter_status', { length: 50 }).notNull().default('not_started'),
    hasClaimConflict: boolean('has_claim_conflict').default(false).notNull(),
    claimConflictUserId: integer('claim_conflict_user_id').references(() => users.id),
    isAiEnabled: boolean('is_ai_enabled').default(false).notNull(),
    submittedTime: timestamp('submitted_time'),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('uq_chapter_assignment_per_chapter').on(
      table.projectUnitId,
      table.bibleId,
      table.bookId,
      table.chapterNumber
    ),
    // Assignments must reference the unit's book↔bible link (#295). ON UPDATE
    // CASCADE keeps moveBookToMilestone's assignment reparent a no-op.
    foreignKey({
      name: 'fk_chapter_assignments_bible_book_link',
      columns: [table.projectUnitId, table.bookId, table.bibleId],
      foreignColumns: [
        project_unit_bible_books.projectUnitId,
        project_unit_bible_books.bookId,
        project_unit_bible_books.bibleId,
      ],
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
    index('idx_chapter_assignments_assigned_user').on(table.assignedUserId),
    index('idx_chapter_assignments_peer_checker_status').on(table.peerCheckerId, table.status),
    index('idx_chapter_assignments_project_unit').on(table.projectUnitId),
  ]
);

/**
 * A USFM file imported to create a book in a project unit, kept verbatim (#419). This is the
 * passthrough store: every tag in the file survives here whether or not Fluent renders it, which
 * a parsed form cannot promise (usfm-grammar drops the text after an unknown \z tag, for one).
 * The editable rows in translated_verses are derived from it, and only once the source bible's
 * text exists to attach them to; until then materialized_at stays null and the text-ingestion
 * worker finishes the job.
 */
export const project_unit_usfm_imports = pgTable(
  'project_unit_usfm_imports',
  {
    id: serial('id').primaryKey(),
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    bookId: integer('book_id')
      .notNull()
      .references(() => books.id),
    fileName: varchar('file_name', { length: 255 }).notNull(),
    usfm: text('usfm').notNull(),
    materializedAt: timestamp('materialized_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('uq_usfm_import_per_unit_book').on(table.projectUnitId, table.bookId)]
);

export const chapter_assignment_snapshots = pgTable(
  'chapter_assignment_snapshots',
  {
    id: serial('id').primaryKey(),
    chapterAssignmentId: integer('chapter_assignment_id')
      .notNull()
      .references(() => chapter_assignments.id, { onDelete: 'cascade' }),
    status: varchar('status', { length: 50 }).notNull(),
    assignedUserId: integer('assigned_user_id').references(() => users.id),
    content: json('content').$type<Json>().notNull(),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => [
    index('idx_ca_snapshots_assignment').on(table.chapterAssignmentId),
    index('idx_ca_snapshots_user').on(table.assignedUserId),
  ]
);

export const chapter_assignment_assigned_user_history = pgTable(
  'chapter_assignment_assigned_user_history',
  {
    id: serial('id').primaryKey(),
    chapterAssignmentId: integer('chapter_assignment_id')
      .notNull()
      .references(() => chapter_assignments.id, { onDelete: 'cascade' }),
    assignedUserId: integer('assigned_user_id')
      .notNull()
      .references(() => users.id),
    role: assignmentRoleEnum('role').notNull(),
    status: varchar('status', { length: 50 }).notNull(),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => [
    index('idx_ca_user_history_assignment').on(table.chapterAssignmentId),
    index('idx_ca_user_history_user').on(table.assignedUserId),
  ]
);

export const chapter_assignment_status_history = pgTable(
  'chapter_assignment_status_history',
  {
    id: serial('id').primaryKey(),
    chapterAssignmentId: integer('chapter_assignment_id')
      .notNull()
      .references(() => chapter_assignments.id, { onDelete: 'cascade' }),
    status: varchar('status', { length: 50 }).notNull(),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => [index('idx_ca_status_history_assignment').on(table.chapterAssignmentId)]
);

export const editorStateResourcesSchema = z
  .object({
    activeResource: z.string().min(1),
    bookCode: z.string().min(1),
    chapterNumber: z.number(),
    verseNumber: z.number(),
    languageCode: z.string().min(1),
    tabStatus: z.boolean(),
    // Keep the persisted key compatible with existing editor state.
    activeLeftTab: z.enum(['resources', 'checks', 'comments', 'assistant']).optional(),
    // Per-occurrence ignore rules for repeated-word findings, keyed by
    // "{snt_id}|{repeated_word}|{ordinal}" (see fluent-web useResolvedFindings).
    checkOccurrenceRules: z.record(z.string(), z.enum(['suppress', 'surface'])).optional(),
  })
  .nullable();

// ─── User-global settings (Fluent preference store; W2/W7) ───────────────────
// One row per user, a single Zod-typed JSONB blob. `.catch({})` so unknown/old
// shapes parse as empty rather than throwing (W8). Surfaced via GET/PUT /self/settings.
//
// Write path is an **atomic partial merge** (API #434): `PUT /self/settings`
// shallow-merges provided keys into the stored blob via a single JSONB upsert
// (`||` + `jsonb_strip_nulls`). Absent keys stay untouched; an explicit `null`
// value deletes only that key; `PUT { settings: {} }` is a no-op. Same-key
// conflicts are last successfully server-saved write (no ETags / wall-clock).
// Concurrent different-key writers must not use a naive JS read/merge/write.
//
// Because this is a plain `z.object`, unknown top-level keys are **stripped** on
// write — adding a new setting key still requires editing THIS schema (and
// keeping the merge semantics above).
// The bare object shape (no `.catch`). This is also the OpenAPI-facing schema:
// the `.catch({})` wrapper below produces a `ZodCatch` node that
// @asteasolutions/zod-to-openapi (under @hono/zod-openapi) cannot render — it
// throws "Unknown zod object type" while building the spec, which 500s `/doc`.
// The `.catch` only changes behaviour on INVALID input (see `userSettingsSchema`);
// it adds/removes no fields, so the documented shape is identical either way.
// Anything exposed on the OpenAPI surface must therefore embed THIS schema, not
// the `.catch` variant. (Guarded by src/routes/doc.route.test.ts.)
export const userSettingsDisplayModeSchema = z.enum(['verse', 'pericope']);

// Shared so read/write schemas cannot drift on the verdict enum (FA-R1).
export const checkIgnoredWordPairsSchema = z.record(z.string(), z.enum(['suppress', 'surface']));

export const userSettingsObjectSchema = z.object({
  // Global "Ignore Everywhere" rules, keyed by the NFC-normalized repeated-word
  // pair string (e.g. "the the"); applies across all of the user's projects.
  checkIgnoredWordPairs: checkIgnoredWordPairsSchema.optional(),
  // Mobile drafting unit preference (client defaults missing → verse). Stored
  // only when set; normalized responses omit a deleted key (no null echo).
  displayMode: userSettingsDisplayModeSchema.optional(),
});

// Read/storage schema: `.catch({})` so unknown/old shapes parse as empty rather
// than throwing (W8). Use this when reading rows back from the DB. NOTE: this is
// a `ZodCatch` — keep it OFF the OpenAPI surface (see the note on
// `userSettingsObjectSchema` above); expose the plain object shape there instead.
export const userSettingsSchema = userSettingsObjectSchema.catch({});

// Strict write schema (no `.catch`): a malformed *incoming* PUT body is rejected
// (surfaced as a 422 VALIDATION_ERROR — a well-formed request whose contents fail
// schema validation; see self-settings.service.upsertSettings) instead of being
// silently swallowed. Explicit `null` deletes only `displayMode` (#434); clear
// suppressions with `{ checkIgnoredWordPairs: {} }` — `null` there is 422.
// Absent keys are not in the patch.
export const userSettingsWriteSchema = z.object({
  checkIgnoredWordPairs: checkIgnoredWordPairsSchema.optional(),
  displayMode: userSettingsDisplayModeSchema.nullable().optional(),
});

export const user_chapter_assignment_editor_state = pgTable(
  'user_chapter_assignment_editor_state',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    chapterAssignmentId: integer('chapter_assignment_id')
      .notNull()
      .references(() => chapter_assignments.id, { onDelete: 'cascade' }),
    resources: jsonb('resources').$type<z.infer<typeof editorStateResourcesSchema>>(),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('uq_user_chapter_assignment_editor_state').on(
      table.userId,
      table.chapterAssignmentId
    ),
  ]
);

export const user_settings = pgTable('user_settings', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  settings: jsonb('settings').$type<z.infer<typeof userSettingsSchema>>(),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const permissions = pgTable('permissions', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  description: varchar('description', { length: 255 }),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const role_permissions = pgTable(
  'role_permissions',
  {
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permissionId: integer('permission_id')
      .notNull()
      .references(() => permissions.id, { onDelete: 'cascade' }),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.roleId, table.permissionId] })]
);

export const user_roles = pgTable(
  'user_roles',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    orgId: integer('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
    projectId: integer('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id),
    createdBy: integer('created_by').references((): AnyPgColumn => users.id),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('uq_user_role_grant').on(
      table.userId,
      sql`COALESCE(${table.orgId}, -1)`,
      sql`COALESCE(${table.projectId}, -1)`,
      table.roleId
    ),
    index('idx_user_roles_user').on(table.userId),
    index('idx_user_roles_org').on(table.orgId),
    index('idx_user_roles_project').on(table.projectId),
  ]
);

export const active_chapter_editors = pgTable(
  'active_chapter_editors',
  {
    chapterAssignmentId: integer('chapter_assignment_id')
      .notNull()
      .references(() => chapter_assignments.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at').defaultNow().notNull(),
    lastHeartbeat: timestamp('last_heartbeat').defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.chapterAssignmentId, table.userId] }),
    index('idx_active_editors_chapter').on(table.chapterAssignmentId),
  ]
);

export const ai_suggestions = pgTable(
  'ai_suggestions',
  {
    id: serial('id').primaryKey(),
    bibleTextId: integer('bible_text_id')
      .notNull()
      .references(() => bible_texts.id, { onDelete: 'cascade' }),
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade' }),
    suggestedText: text('suggested_text').notNull(),
    modelInfo: varchar('model_info', { length: 100 }),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => [
    index('idx_ai_suggestions_bible_text').on(table.bibleTextId),
    uniqueIndex('uq_ai_suggestions_per_text_unit').on(table.bibleTextId, table.projectUnitId),
  ]
);

export const ai_suggestion_usage_log = pgTable(
  'ai_suggestion_usage_log',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bibleTextId: integer('bible_text_id')
      .notNull()
      .references(() => bible_texts.id, { onDelete: 'cascade' }),
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade' }),
    wasUsed: boolean('was_used').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_ai_usage_user').on(table.userId),
    index('idx_ai_usage_project_unit').on(table.projectUnitId),
    uniqueIndex('uq_ai_usage_user_text').on(table.userId, table.bibleTextId, table.projectUnitId),
  ]
);

// Suggestions never modify translated_verses or its authored markers. The set
// identity keeps cached titles separate when a project changes pericope sets.
export const ai_pericope_suggestions = pgTable(
  'ai_pericope_suggestions',
  {
    id: serial('id').primaryKey(),
    projectUnitId: integer('project_unit_id')
      .notNull()
      .references(() => project_units.id, { onDelete: 'cascade' }),
    bibleId: integer('bible_id')
      .notNull()
      .references(() => bibles.id),
    bibleTextId: integer('bible_text_id')
      .notNull()
      .references(() => bible_texts.id, { onDelete: 'cascade' }),
    pericopeSetId: integer('pericope_set_id')
      .notNull()
      .references(() => pericope_sets.id, { onDelete: 'cascade' }),
    bookId: integer('book_id')
      .notNull()
      .references(() => books.id),
    chapterNumber: integer('chapter_number').notNull(),
    pericopeNumber: varchar('pericope_number', { length: 100 }).notNull(),
    suggestedText: varchar('suggested_text', { length: 300 }).notNull(),
    modelInfo: varchar('model_info', { length: 100 }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_ai_pericope_suggestion').on(
      table.projectUnitId,
      table.bibleId,
      table.pericopeSetId,
      table.bookId,
      table.chapterNumber,
      table.pericopeNumber
    ),
  ]
);

export const ai_pericope_suggestion_usage = pgTable(
  'ai_pericope_suggestion_usage',
  {
    id: serial('id').primaryKey(),
    suggestionId: integer('suggestion_id')
      .notNull()
      .references(() => ai_pericope_suggestions.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    wasUsed: boolean('was_used').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('uq_ai_pericope_usage_user').on(table.suggestionId, table.userId)]
);

export const comment_threads = pgTable(
  'comment_threads',
  {
    id: serial('id').primaryKey(),
    chapterAssignmentId: integer('chapter_assignment_id')
      .notNull()
      .references(() => chapter_assignments.id, { onDelete: 'cascade' }),
    workflowStage: varchar('workflow_stage', { length: 50 }).notNull(),
    targetType: commentTargetTypeEnum('target_type').notNull(),
    bibleTextId: integer('bible_text_id').references(() => bible_texts.id),
    pericopeSetId: integer('pericope_set_id').references(() => pericope_sets.id),
    pericopeNumber: varchar('pericope_number', { length: 50 }),
    startChapterNumber: integer('start_chapter_number').notNull(),
    startVerseNumber: integer('start_verse_number').notNull(),
    endChapterNumber: integer('end_chapter_number').notNull(),
    endVerseNumber: integer('end_verse_number').notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: integer('resolved_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      'chk_comment_thread_target',
      sql`(${table.targetType} = 'verse' AND ${table.bibleTextId} IS NOT NULL AND ${table.pericopeSetId} IS NULL AND ${table.pericopeNumber} IS NULL) OR (${table.targetType} = 'pericope' AND ${table.pericopeSetId} IS NOT NULL AND ${table.pericopeNumber} IS NOT NULL AND ${table.bibleTextId} IS NULL)`
    ),
    check(
      'chk_comment_thread_range',
      sql`${table.startChapterNumber} > 0 AND ${table.startVerseNumber} > 0 AND ${table.endVerseNumber} > 0
        AND (${table.startChapterNumber}, ${table.startVerseNumber}) <= (${table.endChapterNumber}, ${table.endVerseNumber})
        AND (${table.targetType} <> 'verse' OR
          (${table.startChapterNumber} = ${table.endChapterNumber} AND ${table.startVerseNumber} = ${table.endVerseNumber}))`
    ),
    check(
      'chk_comment_resolution',
      sql`(${table.resolvedAt} IS NULL) = (${table.resolvedBy} IS NULL)`
    ),
    index('idx_comment_threads_assignment_stage').on(
      table.chapterAssignmentId,
      table.workflowStage,
      table.resolvedAt
    ),
    index('idx_comment_threads_bible_text')
      .on(table.bibleTextId)
      .where(sql`${table.bibleTextId} IS NOT NULL`),
  ]
);

export const comments = pgTable(
  'comments',
  {
    id: serial('id').primaryKey(),
    threadId: integer('thread_id')
      .notNull()
      .references(() => comment_threads.id, { onDelete: 'cascade' }),
    isTopLevel: boolean('is_top_level').notNull().default(false),
    authorId: integer('author_id')
      .notNull()
      .references(() => users.id),
    authorRole: commentAuthorRoleEnum('author_role').notNull(),
    mediaType: commentMediaTypeEnum('media_type').notNull().default('text'),
    body: text('body'),
    storageObjectId: integer('storage_object_id').references(() => storage_objects.id),
    contentType: varchar('content_type'),
    sizeBytes: integer('size_bytes'),
    durationSeconds: real('duration_seconds'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_comments_one_top_level_per_thread')
      .on(table.threadId)
      .where(sql`${table.isTopLevel} = true`),
    check(
      'chk_comment_media_payload',
      sql`(${table.mediaType} = 'text' AND ${table.body} IS NOT NULL AND ${table.body} ~ '[^[:space:]]'
        AND ${table.storageObjectId} IS NULL AND ${table.contentType} IS NULL
        AND ${table.sizeBytes} IS NULL AND ${table.durationSeconds} IS NULL)
        OR (${table.mediaType} = 'audio' AND ${table.storageObjectId} IS NOT NULL AND ${table.body} IS NULL
        AND ${table.contentType} IS NOT NULL AND ${table.sizeBytes} IS NOT NULL AND ${table.sizeBytes} > 0
        AND (${table.durationSeconds} IS NULL OR ${table.durationSeconds} > 0))`
    ),
    index('idx_comments_thread_created').on(table.threadId, table.createdAt, table.id),
    index('idx_comments_storage_object')
      .on(table.storageObjectId)
      .where(sql`${table.storageObjectId} IS NOT NULL`),
  ]
);

const { createInsertSchema, createSelectSchema } = createSchemaFactory({
  zodInstance: z,
});

export const selectUsersSchema = createSelectSchema(users);
export const selectRolesSchema = createSelectSchema(roles);
export const selectOrganizationsSchema = createSelectSchema(organizations);
export const selectLanguagesSchema = createSelectSchema(languages);
export const selectProjectsSchema = createSelectSchema(projects);
export const selectBiblesSchema = createSelectSchema(bibles);
export const selectBooksSchema = createSelectSchema(books);
export const selectBibleBooksSchema = createSelectSchema(bible_books);
export const selectProjectUnitsSchema = createSelectSchema(project_units);
export const selectProjectWorkflowStagesSchema = createSelectSchema(project_workflow_stages);
export const selectProjectUnitBibleBooksSchema = createSelectSchema(project_unit_bible_books);
export const selectBibleTextsSchema = createSelectSchema(bible_texts);
export const selectTranslatedVersesSchema = createSelectSchema(translated_verses);
export const selectChapterAssignmentsSchema = createSelectSchema(chapter_assignments);
export const selectChapterAssignmentSnapshotsSchema = createSelectSchema(
  chapter_assignment_snapshots
);
export const selectChapterAssignmentAssignedUserHistorySchema = createSelectSchema(
  chapter_assignment_assigned_user_history
);
export const selectChapterAssignmentStatusHistorySchema = createSelectSchema(
  chapter_assignment_status_history
);
export const selectUserChapterAssignmentEditorStateSchema = createSelectSchema(
  user_chapter_assignment_editor_state
);
export const selectUserSettingsSchema = createSelectSchema(user_settings);
export const selectPermissionsSchema = createSelectSchema(permissions);
export const selectRolePermissionsSchema = createSelectSchema(role_permissions);
export const selectActiveChapterEditorsSchema = createSelectSchema(active_chapter_editors);
export const selectUserRolesSchema = createSelectSchema(user_roles);
export const selectAiSuggestionsSchema = createSelectSchema(ai_suggestions);
export const selectAiSuggestionUsageLogSchema = createSelectSchema(ai_suggestion_usage_log);

export const insertUsersSchema = createInsertSchema(users, {
  username: (schema) => schema.min(1).max(100),
  email: (schema) => schema.email().max(255),
  firstName: (schema) => schema.max(100).optional(),
  lastName: (schema) => schema.max(100).optional(),
  status: z.enum(['invited', 'verified', 'inactive']).default('invited'),
})
  .required({
    username: true,
    email: true,
  })
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
  });

export const insertRolesSchema = createInsertSchema(roles, {
  name: (schema) => schema.min(1).max(255),
}).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertOrganizationsSchema = createInsertSchema(organizations, {
  name: (schema) => schema.min(1).max(100),
})
  .required({ name: true })
  .omit({ id: true, createdAt: true, updatedAt: true });

export const insertLanguagesSchema = createInsertSchema(languages, {
  langName: (schema) => schema.max(100).optional(),
  langNameLocalized: (schema) => schema.max(100).optional(),
  langCodeIso6393: (schema) => schema.max(3).optional(),
  scriptDirection: z.enum(['ltr', 'rtl']).default('ltr'),
}).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertProjectsSchema = createInsertSchema(projects, {
  name: (schema) => schema.min(1).max(255),
  sourceLanguage: (schema) => schema.int(),
  targetLanguage: (schema) => schema.int(),
  organization: (schema) => schema.int(),
  isActive: (schema) => schema.default(true),
  status: z.enum(['active', 'not_assigned']).default('not_assigned'),
})
  .required({
    name: true,
    sourceLanguage: true,
    targetLanguage: true,
    organization: true,
  })
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
    lastActivityAt: true,
  });

export const insertProjectUnitsSchema = createInsertSchema(project_units, {
  projectId: (schema) => schema.int(),
  name: (schema) => schema.min(1).max(255),
  type: z.enum(['text', 'audio']).default('text'),
  status: z.enum(['not_started', 'in_progress', 'completed']).default('not_started'),
})
  .required({
    projectId: true,
    name: true,
    status: true,
  })
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
  });

export const insertProjectWorkflowStagesSchema = createInsertSchema(project_workflow_stages, {
  projectId: (schema) => schema.int(),
  defaultName: (schema) => schema.min(1).max(50),
  displayName: (schema) => schema.min(1).max(30),
  position: (schema) => schema.int(),
  isFixed: (schema) => schema.default(false),
})
  .required({
    projectId: true,
    defaultName: true,
    displayName: true,
    position: true,
  })
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
  });

export const insertProjectUnitBibleBooksSchema = createInsertSchema(project_unit_bible_books, {
  projectUnitId: (schema) => schema.int(),
  bibleId: (schema) => schema.int(),
  bookId: (schema) => schema.int(),
})
  .required({
    projectUnitId: true,
    bibleId: true,
    bookId: true,
  })
  .omit({
    createdAt: true,
    updatedAt: true,
  });

export const insertBiblesSchema = createInsertSchema(bibles, {
  languageId: (schema) => schema.int(),
  name: (schema) => schema.min(1).max(255),
  abbreviation: (schema) => schema.min(1).max(50),
})
  .required({
    languageId: true,
    name: true,
    abbreviation: true,
  })
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
  });

export const insertBibleBooksSchema = createInsertSchema(bible_books)
  .required({
    bibleId: true,
    bookId: true,
  })
  .omit({
    textIngestedAt: true,
    createdAt: true,
    updatedAt: true,
  });

export const insertBibleTextsSchema = createInsertSchema(bible_texts, {
  bibleId: (schema) => schema.int(),
  bookId: (schema) => schema.int(),
  chapterNumber: (schema) => schema.int().min(1),
  verseNumber: (schema) => schema.int().min(1),
  text: (schema) => schema.min(1),
})
  .required({
    bibleId: true,
    bookId: true,
    chapterNumber: true,
    verseNumber: true,
    text: true,
  })
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
  });

// Base object kept separate: the patch schema needs `.partial()`, which the
// refined insert schema (a ZodEffects) no longer exposes.
const insertTranslatedVersesBaseSchema = createInsertSchema(translated_verses, {
  projectUnitId: (schema) => schema.int(),
  content: (schema) => schema.min(0),
  bibleTextId: (schema) => schema.int(),
  assignedUserId: (schema) => schema.int().optional(),
  markers: () => verseMarkersSchema.optional(),
})
  .required({
    projectUnitId: true,
    content: true,
    bibleTextId: true,
  })
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
  });

export const insertTranslatedVersesSchema = insertTranslatedVersesBaseSchema.superRefine(
  (row, ctx) => {
    // A paragraph can only open inside the verse's own text. Offset 0 is always
    // fine (the verse opens a paragraph, even while still empty).
    for (const paragraph of row.markers?.paragraphs ?? []) {
      if (paragraph.offset !== 0 && paragraph.offset >= row.content.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['markers', 'paragraphs'],
          message: 'paragraph offset lies beyond the verse content',
        });
        break;
      }
    }
  }
);

export const insertChapterAssignmentsSchema = createInsertSchema(chapter_assignments, {
  projectUnitId: (schema) => schema.int(),
  bibleId: (schema) => schema.int(),
  bookId: (schema) => schema.int(),
  chapterNumber: (schema) => schema.int().min(1),
  assignedUserId: (schema) => schema.int(),
  peerCheckerId: (schema) => schema.int(),
})
  .required({
    projectUnitId: true,
    bibleId: true,
    bookId: true,
    chapterNumber: true,
    assignedUserId: true,
    peerCheckerId: true,
  })
  .omit({
    id: true,
    status: true,
    createdAt: true,
    updatedAt: true,
  });

export const insertChapterAssignmentSnapshotsSchema = createInsertSchema(
  chapter_assignment_snapshots,
  {
    chapterAssignmentId: (schema) => schema.int(),
    assignedUserId: (schema) => schema.int().optional(),
  }
)
  .required({
    chapterAssignmentId: true,
    status: true,
    content: true,
  })
  .omit({
    id: true,
    createdAt: true,
  });

export const insertChapterAssignmentAssignedUserHistorySchema = createInsertSchema(
  chapter_assignment_assigned_user_history,
  {
    chapterAssignmentId: (schema) => schema.int(),
    assignedUserId: (schema) => schema.int(),
    role: z.enum(['drafter', 'peer_checker']),
  }
)
  .required({
    chapterAssignmentId: true,
    assignedUserId: true,
    role: true,
    status: true,
  })
  .omit({
    id: true,
    createdAt: true,
  });

export const insertChapterAssignmentStatusHistorySchema = createInsertSchema(
  chapter_assignment_status_history,
  {
    chapterAssignmentId: (schema) => schema.int(),
  }
)
  .required({
    chapterAssignmentId: true,
    status: true,
  })
  .omit({
    id: true,
    createdAt: true,
  });

export const insertUserChapterAssignmentEditorStateSchema = createInsertSchema(
  user_chapter_assignment_editor_state,
  {
    userId: (schema) => schema.int(),
    chapterAssignmentId: (schema) => schema.int(),
    resources: () => editorStateResourcesSchema,
  }
)
  .required({
    userId: true,
    chapterAssignmentId: true,
  })
  .omit({
    createdAt: true,
    updatedAt: true,
  });

export const insertUserSettingsSchema = createInsertSchema(user_settings, {
  userId: (schema) => schema.int(),
  settings: () => userSettingsSchema,
})
  .required({
    userId: true,
  })
  .omit({
    createdAt: true,
    updatedAt: true,
  });
export const insertPermissionsSchema = createInsertSchema(permissions, {
  name: (schema) => schema.min(1).max(100),
  description: (schema) => schema.max(255).optional(),
}).omit({ id: true, createdAt: true, updatedAt: true });

export const insertRolePermissionsSchema = createInsertSchema(role_permissions, {
  roleId: (schema) => schema.int(),
  permissionId: (schema) => schema.int(),
})
  .required({ roleId: true, permissionId: true })
  .omit({ updatedAt: true });

export const insertUserRolesSchema = createInsertSchema(user_roles, {
  userId: (schema) => schema.int(),
  orgId: (schema) => schema.int().optional(),
  projectId: (schema) => schema.int().optional(),
  roleId: (schema) => schema.int(),
})
  .required({ userId: true, roleId: true })
  .omit({ id: true, createdAt: true, updatedAt: true });

export const insertAiSuggestionsSchema = createInsertSchema(ai_suggestions, {
  bibleTextId: (schema) => schema.int(),
  projectUnitId: (schema) => schema.int(),
  suggestedText: (schema) => schema.min(1),
})
  .required({ bibleTextId: true, projectUnitId: true, suggestedText: true })
  .omit({ id: true, createdAt: true });

export const insertAiSuggestionUsageLogSchema = createInsertSchema(ai_suggestion_usage_log, {
  userId: (schema) => schema.int(),
  bibleTextId: (schema) => schema.int(),
  projectUnitId: (schema) => schema.int(),
})
  .required({ userId: true, bibleTextId: true, projectUnitId: true, wasUsed: true })
  .omit({ id: true, createdAt: true });

export const insertActiveChapterEditorsSchema = createInsertSchema(active_chapter_editors, {
  chapterAssignmentId: (schema) => schema.int(),
  userId: (schema) => schema.int(),
})
  .required({
    chapterAssignmentId: true,
    userId: true,
  })
  .omit({
    startedAt: true,
    lastHeartbeat: true,
  });
export const patchUsersSchema = insertUsersSchema.partial();
export const patchRolesSchema = insertRolesSchema.partial();
export const patchOrganizationsSchema = insertOrganizationsSchema.partial();
export const patchLanguagesSchema = insertLanguagesSchema.partial();
export const patchProjectsSchema = insertProjectsSchema.partial();
export const patchBiblesSchema = insertBiblesSchema.partial();
export const patchBibleBooksSchema = insertBibleBooksSchema.partial();
export const patchProjectUnitsSchema = insertProjectUnitsSchema.partial();
export const patchProjectWorkflowStagesSchema = insertProjectWorkflowStagesSchema.partial();
export const patchProjectUnitBibleBooksSchema = insertProjectUnitBibleBooksSchema.partial();
export const patchBibleTextsSchema = insertBibleTextsSchema.partial();
export const patchTranslatedVersesSchema = insertTranslatedVersesBaseSchema.partial();
export const patchChapterAssignmentsSchema = insertChapterAssignmentsSchema.partial();
export const patchChapterAssignmentSnapshotsSchema =
  insertChapterAssignmentSnapshotsSchema.partial();
export const patchChapterAssignmentAssignedUserHistorySchema =
  insertChapterAssignmentAssignedUserHistorySchema.partial();
export const patchChapterAssignmentStatusHistorySchema =
  insertChapterAssignmentStatusHistorySchema.partial();
export const patchUserChapterAssignmentEditorStateSchema =
  insertUserChapterAssignmentEditorStateSchema.partial();
export const patchPermissionsSchema = insertPermissionsSchema.partial();
export const patchRolePermissionsSchema = insertRolePermissionsSchema.partial();
export const patchUserRolesSchema = insertUserRolesSchema.partial();
export const patchAiSuggestionsSchema = insertAiSuggestionsSchema.partial();
export const patchAiSuggestionUsageLogSchema = insertAiSuggestionUsageLogSchema.partial();

export const patchProjectsClientSchema = patchProjectsSchema.omit({
  organization: true,
  createdBy: true,
  sourceBibleId: true,
});

export const patchUsersClientSchema = patchUsersSchema;

export type ProjectWorkflowStage = z.infer<typeof selectProjectWorkflowStagesSchema>;
export type InsertProjectWorkflowStage = z.infer<typeof insertProjectWorkflowStagesSchema>;
