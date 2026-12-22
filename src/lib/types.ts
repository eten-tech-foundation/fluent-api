import type { OpenAPIHono, RouteConfig, RouteHandler } from '@hono/zod-openapi';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import type { Schema } from 'hono';
import type { PinoLogger } from 'hono-pino';

import type * as schema from '@/db/schema';
import type { Permission } from '@/lib/permissions';

// ─── App user (session context) ───────────────────────────────────────────────

export interface User {
  id: number;
  email: string;
  status: 'invited' | 'verified' | 'inactive';
  grants: Grant[];
  [key: string]: any;
}

// ─── Hono bindings ────────────────────────────────────────────────────────────

export interface AppBindings {
  Variables: {
    logger: PinoLogger;
    user?: User;
    session?: any; // BetterAuth session
    requestId: string;
    activeOrgId?: number | null;
  };
}

// eslint-disable-next-line ts/no-empty-object-type
export type AppOpenAPI<S extends Schema = {}> = OpenAPIHono<AppBindings, S>;

// @deprecated — uses AppBindings (base type). Route handlers should use
// the server's inferred types from AppEnv (server/context.types) instead.
export type AppRouteHandler<R extends RouteConfig> = RouteHandler<R, AppBindings>;

// ─── Error codes ──────────────────────────────────────────────────────────────

export const ErrorCode = {
  // Generic
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  CONFLICT: 'CONFLICT',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  // Resource not found — one per domain entity so routes can do
  // `code === ErrorCode.BIBLE_NOT_FOUND` instead of message string matching
  PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
  PROJECT_HAS_MILESTONES: 'PROJECT_HAS_MILESTONES',
  PROJECT_UNIT_NOT_FOUND: 'PROJECT_UNIT_NOT_FOUND',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  USER_NOT_IN_PROJECT: 'USER_NOT_IN_PROJECT',
  CHAPTER_ASSIGNMENT_NOT_FOUND: 'CHAPTER_ASSIGNMENT_NOT_FOUND',
  BIBLE_NOT_FOUND: 'BIBLE_NOT_FOUND',
  BOOK_NOT_FOUND: 'BOOK_NOT_FOUND',
  BIBLE_BOOK_NOT_FOUND: 'BIBLE_BOOK_NOT_FOUND',
  TRANSLATED_VERSE_NOT_FOUND: 'TRANSLATED_VERSE_NOT_FOUND',
  VERSE_AUDIO_NOT_FOUND: 'VERSE_AUDIO_NOT_FOUND',
  VERSE_AUDIO_TAKE_NOT_FOUND: 'VERSE_AUDIO_TAKE_NOT_FOUND',
  VERSE_AUDIO_VERSION_CONFLICT: 'VERSE_AUDIO_VERSION_CONFLICT',
  VERSE_AUDIO_NOT_IN_CONFLICT: 'VERSE_AUDIO_NOT_IN_CONFLICT',
  // Conflict / duplicate
  USERNAME_CONFLICT: 'USERNAME_CONFLICT',
  EMAIL_CONFLICT: 'EMAIL_CONFLICT',
  DISPLAY_NAME_CONFLICT: 'DISPLAY_NAME_CONFLICT',
  ACCESS_USER_NOT_REMOVABLE: 'ACCESS_USER_NOT_REMOVABLE',
  ACCESS_USER_FIELDS_LOCKED: 'ACCESS_USER_FIELDS_LOCKED',
  ACCESS_USER_HAS_NO_PASSWORD: 'ACCESS_USER_HAS_NO_PASSWORD',
  DUPLICATE: 'DUPLICATE',
  USER_ALREADY_IN_PROJECT: 'USER_ALREADY_IN_PROJECT',
  // Business rule violations
  INVALID_STATUS_TRANSITION: 'INVALID_STATUS_TRANSITION',
  CHAPTER_ASSIGNMENT_NOT_RESETTABLE: 'CHAPTER_ASSIGNMENT_NOT_RESETTABLE',
  USER_NOT_IN_ORGANIZATION: 'USER_NOT_IN_ORGANIZATION',
  USER_HAS_ASSIGNED_CONTENT: 'USER_HAS_ASSIGNED_CONTENT',
  CHAPTER_LIMIT_EXCEEDED: 'CHAPTER_LIMIT_EXCEEDED',
  // Workflow stage errors
  WORKFLOW_STAGE_NOT_FOUND: 'WORKFLOW_STAGE_NOT_FOUND',
  WORKFLOW_STAGE_LIMIT_REACHED: 'WORKFLOW_STAGE_LIMIT_REACHED',
  WORKFLOW_STAGE_DUPLICATE_NAME: 'WORKFLOW_STAGE_DUPLICATE_NAME',
  WORKFLOW_STAGE_FIXED: 'WORKFLOW_STAGE_FIXED',
  WORKFLOW_STAGE_LOCKED: 'WORKFLOW_STAGE_LOCKED',
  WORKFLOW_STAGE_INVALID_LIST: 'WORKFLOW_STAGE_INVALID_LIST',
  WORKFLOW_STAGE_COMPLETE_NOT_FOUND: 'WORKFLOW_STAGE_COMPLETE_NOT_FOUND',
  WORKFLOW_NOT_CONFIGURED: 'WORKFLOW_NOT_CONFIGURED',
  WORKFLOW_PROJECT_NOT_FOUND: 'WORKFLOW_PROJECT_NOT_FOUND',
  INVALID_REFERENCE: 'INVALID_REFERENCE',
  INVALID_BIBLE_BOOKS: 'INVALID_BIBLE_BOOKS',
  USFM_INVALID: 'USFM_INVALID',
  USFM_BOOK_MISMATCH: 'USFM_BOOK_MISMATCH',
  USFM_BOOK_MISSING: 'USFM_BOOK_MISSING',
  USFM_BOOK_EXISTS: 'USFM_BOOK_EXISTS',
  USFM_BOOK_NOT_IN_SOURCE: 'USFM_BOOK_NOT_IN_SOURCE',
  UNSUPPORTED_AUDIO_TYPE: 'UNSUPPORTED_AUDIO_TYPE',
  EMPTY_AUDIO_FILE: 'EMPTY_AUDIO_FILE',
  // External service errors
  AUTH_ERROR: 'AUTH_ERROR',
  EMAIL_SERVICE_ERROR: 'EMAIL_SERVICE_ERROR',
  // AI-tools (fluent-ai) integration errors — both map to HTTP 502 (see §10.1)
  AI_SERVICE_UNAVAILABLE: 'AI_SERVICE_UNAVAILABLE',
  AI_TOOL_EXECUTION_FAILED: 'AI_TOOL_EXECUTION_FAILED',
  // Aquifer (translation resources) upstream errors → HTTP 502
  AQUIFER_SERVICE_UNAVAILABLE: 'AQUIFER_SERVICE_UNAVAILABLE',
  // YouVersion (Bible text for the Reference column) upstream errors → HTTP 502
  YOUVERSION_SERVICE_UNAVAILABLE: 'YOUVERSION_SERVICE_UNAVAILABLE',
  // DBL upstream errors
  DBL_SERVICE_UNAVAILABLE: 'DBL_SERVICE_UNAVAILABLE',
  DBL_NOT_CONFIGURED: 'DBL_NOT_CONFIGURED',
  DBL_AUDIO_CHAPTER_NOT_FOUND: 'DBL_AUDIO_CHAPTER_NOT_FOUND',
  // Access Links (Project-Level Users)
  INVALID_ACCESS_LINK: 'INVALID_ACCESS_LINK',
  ACCESS_LINKS_NOT_CONFIGURED: 'ACCESS_LINKS_NOT_CONFIGURED',
  ACCESS_USER_NOT_FOUND: 'ACCESS_USER_NOT_FOUND',
  ACCESS_USER_REVOKED: 'ACCESS_USER_REVOKED',
  ACCESS_USER_NOT_REVOKED: 'ACCESS_USER_NOT_REVOKED',
  ACCESS_USER_ROLE_NOT_ALLOWED: 'ACCESS_USER_ROLE_NOT_ALLOWED',
  // Feature domain errors
  LANGUAGE_NOT_FOUND: 'LANGUAGE_NOT_FOUND',
  PERICOPE_SET_NOT_FOUND: 'PERICOPE_SET_NOT_FOUND',
} as const;

// eslint-disable-next-line ts/no-redeclare
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

// ─── Error messages — single source of truth ─────────────────────────────────

export const ErrorMessages: Record<ErrorCode, string> = {
  INTERNAL_ERROR: 'An unexpected error occurred',
  NOT_FOUND: 'Resource not found',
  VALIDATION_ERROR: 'Validation failed',
  CONFLICT: 'Resource already exists',
  UNAUTHORIZED: 'Authentication required',
  FORBIDDEN: 'You do not have permission to perform this action',
  PROJECT_NOT_FOUND: 'Project not found',
  PROJECT_HAS_MILESTONES: 'Project cannot be deleted because it contains milestones',
  PROJECT_UNIT_NOT_FOUND: 'Project unit not found',
  USER_NOT_FOUND: 'User not found',
  USER_NOT_IN_PROJECT: 'User not found in project',
  CHAPTER_ASSIGNMENT_NOT_FOUND: 'Chapter assignment not found',
  BIBLE_NOT_FOUND: 'Bible not found',
  BOOK_NOT_FOUND: 'Book not found',
  BIBLE_BOOK_NOT_FOUND: 'Bible book not found',
  TRANSLATED_VERSE_NOT_FOUND: 'Translated verse not found',
  VERSE_AUDIO_NOT_FOUND: 'Verse audio recording not found',
  VERSE_AUDIO_TAKE_NOT_FOUND: 'Verse audio take not found',
  VERSE_AUDIO_VERSION_CONFLICT:
    'Verse audio changed concurrently; use currentVersionToken from this response as baseVersionToken and retry',
  UNSUPPORTED_AUDIO_TYPE: 'Unsupported audio content type',
  VERSE_AUDIO_NOT_IN_CONFLICT:
    "Verse audio is not in conflict; resolve is a no-op unless conflictStatus is 'conflict'",
  EMPTY_AUDIO_FILE: 'Audio file is empty',
  USERNAME_CONFLICT: 'Username is already taken',
  EMAIL_CONFLICT: 'Email is already in use',
  DISPLAY_NAME_CONFLICT: 'Display name is already taken in this project',
  ACCESS_USER_NOT_REMOVABLE:
    'A Project-Level User cannot be removed or deleted. Revoke their access instead',
  ACCESS_USER_FIELDS_LOCKED:
    'The email, username, name and status of a Project-Level User cannot be changed here',
  ACCESS_USER_HAS_NO_PASSWORD: 'A Project-Level User has no password',
  DUPLICATE: 'Resource already exists',
  USER_ALREADY_IN_PROJECT: 'User is already assigned to this project',
  INVALID_STATUS_TRANSITION: 'Invalid status transition',
  CHAPTER_ASSIGNMENT_NOT_RESETTABLE: 'Chapter assignment cannot be reset from its current status',
  USER_NOT_IN_ORGANIZATION: 'User does not belong to this organization',
  USER_HAS_ASSIGNED_CONTENT: 'User has content assigned and cannot be removed',
  CHAPTER_LIMIT_EXCEEDED: 'Chapter assignment limit exceeded',
  INVALID_REFERENCE: 'Invalid reference',
  INVALID_BIBLE_BOOKS: 'One or more requested books do not belong to the specified Bible',
  USFM_INVALID: 'File is not valid USFM',
  USFM_BOOK_MISMATCH: 'USFM book code is invalid or does not match the uploaded file',
  USFM_BOOK_MISSING: 'Missing book data',
  USFM_BOOK_EXISTS: 'A book in this import already exists in the project',
  USFM_BOOK_NOT_IN_SOURCE: "A book in this import is not in the project's Source Bible",
  AUTH_ERROR: 'Authentication service error',
  EMAIL_SERVICE_ERROR: 'Email service error',
  AI_SERVICE_UNAVAILABLE: 'AI service is unavailable',
  AI_TOOL_EXECUTION_FAILED: 'AI tool execution failed',
  AQUIFER_SERVICE_UNAVAILABLE: 'Aquifer service is unavailable',
  YOUVERSION_SERVICE_UNAVAILABLE: 'YouVersion service is unavailable',
  DBL_SERVICE_UNAVAILABLE: 'DBL API is unavailable',
  DBL_NOT_CONFIGURED: 'DBL API key is not configured',
  DBL_AUDIO_CHAPTER_NOT_FOUND: 'DBL audio chapter not found',
  INVALID_ACCESS_LINK: 'Invalid access link',
  ACCESS_LINKS_NOT_CONFIGURED: 'Access links are not configured',
  ACCESS_USER_NOT_FOUND: 'Project-Level User not found in this project',
  ACCESS_USER_REVOKED: 'This Project-Level User is revoked. Restore them first',
  ACCESS_USER_NOT_REVOKED: 'This Project-Level User is not revoked',
  ACCESS_USER_ROLE_NOT_ALLOWED:
    'A Project-Level User can only be a Translator or Observer, in the project they were created in',
  LANGUAGE_NOT_FOUND: 'Language not found',
  PERICOPE_SET_NOT_FOUND: 'Pericope set not found',
  // Workflow stage errors
  WORKFLOW_STAGE_NOT_FOUND: 'Workflow stage not found',
  WORKFLOW_STAGE_LIMIT_REACHED: 'Maximum number of configurable workflow stages reached',
  WORKFLOW_STAGE_DUPLICATE_NAME: 'A stage with this name already exists',
  WORKFLOW_STAGE_FIXED: 'Cannot modify a fixed workflow stage',
  WORKFLOW_STAGE_LOCKED: 'Cannot modify a locked workflow stage',
  WORKFLOW_STAGE_INVALID_LIST: 'Invalid stage list: all stages must be included exactly once',
  WORKFLOW_STAGE_COMPLETE_NOT_FOUND: 'Complete stage not found in workflow',
  WORKFLOW_NOT_CONFIGURED: 'Workflow stages not configured for this project',
  WORKFLOW_PROJECT_NOT_FOUND: 'Project not found',
};

// ─── HTTP status map ──────────────────────────────────────────────────────────

export const ErrorHttpStatus: Record<ErrorCode, number> = {
  INTERNAL_ERROR: 500,
  AUTH_ERROR: 500,
  EMAIL_SERVICE_ERROR: 500,
  // AI-tools upstream failures surface as 502 Bad Gateway (see §10.1)
  AI_SERVICE_UNAVAILABLE: 502,
  AI_TOOL_EXECUTION_FAILED: 502,
  AQUIFER_SERVICE_UNAVAILABLE: 502,
  YOUVERSION_SERVICE_UNAVAILABLE: 502,
  DBL_SERVICE_UNAVAILABLE: 502,
  DBL_NOT_CONFIGURED: 503,
  DBL_AUDIO_CHAPTER_NOT_FOUND: 404,
  INVALID_ACCESS_LINK: 401,
  ACCESS_LINKS_NOT_CONFIGURED: 503,
  ACCESS_USER_NOT_FOUND: 404,
  ACCESS_USER_REVOKED: 409,
  ACCESS_USER_NOT_REVOKED: 409,
  ACCESS_USER_ROLE_NOT_ALLOWED: 409,
  LANGUAGE_NOT_FOUND: 404,
  PERICOPE_SET_NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  CONFLICT: 409,
  USERNAME_CONFLICT: 409,
  EMAIL_CONFLICT: 409,
  DISPLAY_NAME_CONFLICT: 409,
  ACCESS_USER_NOT_REMOVABLE: 409,
  ACCESS_USER_FIELDS_LOCKED: 400,
  ACCESS_USER_HAS_NO_PASSWORD: 400,
  DUPLICATE: 409,
  USER_ALREADY_IN_PROJECT: 409,
  VALIDATION_ERROR: 422,
  INVALID_STATUS_TRANSITION: 400,
  CHAPTER_ASSIGNMENT_NOT_RESETTABLE: 409,
  USER_NOT_IN_ORGANIZATION: 400,
  USER_HAS_ASSIGNED_CONTENT: 400,
  CHAPTER_LIMIT_EXCEEDED: 400,
  INVALID_REFERENCE: 400,
  INVALID_BIBLE_BOOKS: 400,
  USFM_INVALID: 400,
  USFM_BOOK_MISMATCH: 400,
  USFM_BOOK_MISSING: 400,
  USFM_BOOK_EXISTS: 409,
  USFM_BOOK_NOT_IN_SOURCE: 409,
  PROJECT_HAS_MILESTONES: 409,
  NOT_FOUND: 404,
  PROJECT_NOT_FOUND: 404,
  PROJECT_UNIT_NOT_FOUND: 404,
  USER_NOT_FOUND: 404,
  USER_NOT_IN_PROJECT: 404,
  CHAPTER_ASSIGNMENT_NOT_FOUND: 404,
  BIBLE_NOT_FOUND: 404,
  BOOK_NOT_FOUND: 404,
  BIBLE_BOOK_NOT_FOUND: 404,
  TRANSLATED_VERSE_NOT_FOUND: 404,
  VERSE_AUDIO_NOT_FOUND: 404,
  VERSE_AUDIO_TAKE_NOT_FOUND: 404,
  VERSE_AUDIO_VERSION_CONFLICT: 409,
  VERSE_AUDIO_NOT_IN_CONFLICT: 400,
  UNSUPPORTED_AUDIO_TYPE: 400,
  EMPTY_AUDIO_FILE: 400,
  // Workflow stage errors
  WORKFLOW_STAGE_NOT_FOUND: 404,
  WORKFLOW_STAGE_LIMIT_REACHED: 409,
  WORKFLOW_STAGE_DUPLICATE_NAME: 409,
  WORKFLOW_STAGE_FIXED: 400,
  WORKFLOW_STAGE_LOCKED: 409,
  WORKFLOW_STAGE_INVALID_LIST: 400,
  WORKFLOW_STAGE_COMPLETE_NOT_FOUND: 500,
  WORKFLOW_NOT_CONFIGURED: 404,
  WORKFLOW_PROJECT_NOT_FOUND: 404,
};

export interface AppError {
  message: string;
  code: ErrorCode;
}

/** One authorization grant, flattened to its effective permissions. */
export interface Grant {
  orgId: number | null;
  projectId: number | null;
  permissions: ReadonlySet<Permission>;
}

/** The scope an action is evaluated against. */
export interface AuthScope {
  orgId?: number | null;
  projectId?: number | null;
}

/**
 * Shared identity for authorization policies across all domains.
 */
export interface AppPolicyUser {
  id: number;
  grants: Grant[];
}

// ─── Result type + factories ──────────────────────────────────────────────────

export type Result<T, E = AppError> = { ok: true; data: T } | { ok: false; error: E };

export const ok = <T>(data: T): Extract<Result<T>, { ok: true }> => ({ ok: true, data });

export const err = (code: ErrorCode): Extract<Result<never>, { ok: false }> => ({
  ok: false,
  error: { message: ErrorMessages[code], code },
});

// Falls back to 500 for legacy handlers that don't use err() yet.
export const getHttpStatus = (error: AppError): number =>
  ErrorHttpStatus[error.code ?? ErrorCode.INTERNAL_ERROR];

// ─── Email service ────────────────────────────────────────────────────────────

export interface InvitationEmailData {
  email: string;
  ticketUrl: string;
  firstName?: string;
  lastName?: string;
}

export interface EmailServiceResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

// ─── Database ─────────────────────────────────────────────────────────────────

export type DbTransaction = PgTransaction<
  PgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

// USJ Types

// Root Interface

export interface USJDocument {
  type: 'USJ';

  version: string;

  content: USJNode[];
}

// Union of all possible Node types

export type USJNode = BookNode | ChapterNode | ParaNode | VerseNode | CharNode;

// 1. Book Node (Metadata)

export interface BookNode {
  type: 'book';

  marker: 'id';

  code: string; // e.g., "GEN"

  content?: never[]; // Usually empty for 'id' markers
}

// 2. Chapter Node (Milestone - typically has no content array)

export interface ChapterNode {
  type: 'chapter';

  marker: 'c';

  number: string;

  sid?: string; // e.g., "GEN 5"
}

// 3. Paragraph Node (Container - holds verses and text)

export interface ParaNode {
  type: 'para';

  marker: 'h' | 'mt' | 'p' | 'q' | string; // headers, main titles, paragraphs, poetry

  // Other nodes or raw text strings. usfm-grammar leaves it out of a paragraph that has nothing
  // in it, such as a blank line (\b).
  content?: (USJNode | string)[];
}

// 4. Verse Node (Milestone - marks the start of a verse)

export interface VerseNode {
  type: 'verse';

  marker: 'v';

  number: string;

  sid?: string; // e.g., "GEN 5:1"
}

// 5. Character/Style Node (Optional, for words in bold, italic, etc.)

export interface CharNode {
  type: 'char';

  marker: string;

  content: (USJNode | string)[];
}
