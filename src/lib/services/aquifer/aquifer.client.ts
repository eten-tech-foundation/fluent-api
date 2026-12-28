import { createHash } from 'node:crypto';

import type { Result } from '@/lib/types';

import env from '@/env';
import { logger } from '@/lib/logger';
import { ErrorCode, ErrorMessages } from '@/lib/types';

import type {
  AquiferAssociationResponse,
  AquiferAvailableResourcesParams,
  AquiferBible,
  AquiferBibleTextResponse,
  AquiferLanguage,
  AquiferLanguageResourceCount,
  AquiferResourceCollection,
  AquiferResourceDetails,
  AquiferResourceSearchEnumeration,
  AquiferResourceSearchResponse,
  AquiferSearchResourcesParams,
} from './aquifer.types';

import { createInFlightResourceCoalescer } from './aquifer-in-flight';
import {
  aquiferAssociationResponseSchema,
  aquiferBibleSchema,
  aquiferBibleTextResponseSchema,
  aquiferLanguageResourceCountSchema,
  aquiferLanguageSchema,
  aquiferResourceCollectionSchema,
  aquiferResourceDetailsSchema,
  aquiferResourceSearchResponseSchema,
} from './aquifer.types';

const DEFAULT_TIMEOUT_MS = 30_000;
/** Hard cap on search pagination to avoid unbounded Aquifer fan-out. */
export const AQUIFER_MAX_SEARCH_PAGES = 20;
/** Cap on upstream body text echoed into logs. */
const MAX_LOGGED_BODY_CHARS = 300;
/** Cap on zod issues echoed into logs. */
const MAX_LOGGED_SCHEMA_ISSUES = 3;

const resourceDetailsCoalescer = createInFlightResourceCoalescer<AquiferResourceDetails>();

/** Clear tracked in-flight Aquifer resource detail requests (used by tests). */
export function clearAquiferResourceInFlight(): void {
  resourceDetailsCoalescer.clear();
}

/** Secret-bearing fields an upstream might echo back into an error body. */
const SECRET_FIELD_PATTERN =
  /("?(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|secret|password|authorization)"?\s*[:=]\s*)("?)([^"',}\s]+)\2/gi;

/**
 * Strip credentials from anything we echo out of an upstream response. Bodies
 * are third-party text: a length cap alone would not stop a secret from landing
 * in logs. Applied centrally so every Aquifer error detail is covered.
 */
function redactSecrets(text: string): string {
  let out = text.replace(SECRET_FIELD_PATTERN, '$1$2[redacted]$2');
  out = out.replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]');
  const key = env.AQUIFER_API_KEY?.trim();
  if (key && key.length >= 8) {
    out = out.split(key).join('[redacted]');
  }
  return out;
}

function aquiferError(code: ErrorCode, detail?: string): Extract<Result<never>, { ok: false }> {
  const base = ErrorMessages[code];
  return {
    ok: false,
    error: { code, message: detail ? `${base}: ${redactSecrets(detail)}` : base },
  };
}

interface ValidatedAquiferConfig {
  apiKey: string;
  baseUrl: string;
}

function aquiferGetFailure(target: string, detail: string): Extract<Result<never>, { ok: false }> {
  return aquiferError(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE, `GET ${target} — ${detail}`);
}

export function isAquiferConfigured(): boolean {
  return Boolean(env.AQUIFER_API_KEY?.trim());
}

function buildUrl(path: string, query?: URLSearchParams, baseUrl = env.AQUIFER_API_URL): string {
  const base = baseUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const qs = query && query.toString() ? `?${query.toString()}` : '';
  return `${base}${normalizedPath}${qs}`;
}

function buildResourceInFlightKey(path: string, config: ValidatedAquiferConfig): string {
  const normalizedUrl = new URL(buildUrl(path, undefined, config.baseUrl)).href;
  const keyDigest = createHash('sha256').update(config.apiKey).digest('hex');
  return `${normalizedUrl}\0${keyDigest}`;
}

function appendParams(
  params: URLSearchParams,
  entries: Record<string, string | number | undefined>
): void {
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && value !== '') {
      params.append(key, String(value));
    }
  }
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Upstream bodies carry the real reason ("Invalid API key", serializer errors). */
function bodySnippet(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '<empty body>';
  return trimmed.length > MAX_LOGGED_BODY_CHARS
    ? `${trimmed.slice(0, MAX_LOGGED_BODY_CHARS)}…[truncated]`
    : trimmed;
}

/** First few zod issues, so schema drift names the offending field. */
function schemaIssueSummary(error: unknown): string {
  const issues = (error as { issues?: Array<{ path?: unknown[]; message?: string }> } | undefined)
    ?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return 'no issue detail';
  const shown = issues
    .slice(0, MAX_LOGGED_SCHEMA_ISSUES)
    .map((i) => `${(i.path ?? []).join('.') || '<root>'}: ${i.message ?? 'invalid'}`)
    .join('; ');
  const extra =
    issues.length > MAX_LOGGED_SCHEMA_ISSUES
      ? ` (+${issues.length - MAX_LOGGED_SCHEMA_ISSUES} more)`
      : '';
  return `${shown}${extra}`;
}

function validateAquiferConfig(target: string): Result<ValidatedAquiferConfig> {
  const apiKey = env.AQUIFER_API_KEY;
  if (!isAquiferConfigured() || !apiKey) {
    return aquiferGetFailure(target, 'AQUIFER_API_KEY is not configured');
  }

  try {
    if (new URL(env.AQUIFER_API_URL).protocol !== 'https:') {
      return aquiferGetFailure(target, 'AQUIFER_API_URL must use HTTPS');
    }
  } catch {
    return aquiferGetFailure(target, 'AQUIFER_API_URL is not a valid URL');
  }

  return { ok: true, data: { apiKey, baseUrl: env.AQUIFER_API_URL } };
}

async function aquiferGetValidated<T>(
  path: string,
  schema: {
    safeParse: (data: unknown) => { success: true; data: T } | { success: false; error?: unknown };
  },
  config: ValidatedAquiferConfig,
  query?: URLSearchParams,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  notFoundCode?: ErrorCode
): Promise<Result<T>> {
  const target = query && query.toString() ? `${path}?${query.toString()}` : path;
  const fail = (detail: string) => aquiferGetFailure(target, detail);

  const url = buildUrl(path, query, config.baseUrl);
  const controller = new AbortController();
  const startedAt = Date.now();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let rawBody: string;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      // No Content-Type: these are bodyless GETs, and declaring application/json
      // makes Aquifer's deserializer reject the empty body with HTTP 400.
      headers: {
        'api-key': config.apiKey,
      },
      signal: controller.signal,
    });
    rawBody = await response.text();
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    const isAbort = error instanceof Error && error.name === 'AbortError';
    if (isAbort) {
      return fail(`request timed out after ${timeoutMs}ms (elapsed ${elapsedMs}ms)`);
    }
    const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return fail(`Aquifer unreachable after ${elapsedMs}ms (${cause})`);
  } finally {
    clearTimeout(timeoutId);
  }

  const elapsedMs = Date.now() - startedAt;

  if (!response.ok) {
    if (response.status === 404 && notFoundCode) {
      // The not-found error carries no upstream detail to the route, so log it here.
      logger.warn({
        message: `Aquifer returned HTTP 404 for GET ${target}; answering ${notFoundCode}`,
        context: { path, status: response.status, body: redactSecrets(bodySnippet(rawBody)) },
      });
      return aquiferError(notFoundCode);
    }
    return fail(
      `Aquifer returned HTTP ${response.status} ${response.statusText} in ${elapsedMs}ms; ` +
        `upstream body: ${bodySnippet(rawBody)}`
    );
  }

  const parsed = rawBody.trim() ? safeJsonParse(rawBody) : {};
  if (parsed === undefined) {
    return fail(
      `HTTP ${response.status} but body was not valid JSON ` +
        `(content-type: ${response.headers.get('content-type') ?? 'none'}, ` +
        `${rawBody.length} chars): ${bodySnippet(rawBody)}`
    );
  }

  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    return fail(
      `HTTP ${response.status} response payload failed schema validation ` +
        `(content-type: ${response.headers.get('content-type') ?? 'none'}, ` +
        `${rawBody.length} chars) — ${schemaIssueSummary(validated.error)}; ` +
        `body: ${bodySnippet(rawBody)}`
    );
  }

  return { ok: true, data: validated.data };
}

async function aquiferGet<T>(
  path: string,
  schema: {
    safeParse: (data: unknown) => { success: true; data: T } | { success: false; error?: unknown };
  },
  query?: URLSearchParams,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  notFoundCode?: ErrorCode
): Promise<Result<T>> {
  const target = query && query.toString() ? `${path}?${query.toString()}` : path;
  const config = validateAquiferConfig(target);
  if (!config.ok) return config;

  return aquiferGetValidated(path, schema, config.data, query, timeoutMs, notFoundCode);
}

/**
 * Search Aquifer resources by scripture range + language + collection/type.
 * Mirrors fluent-mobile / fluent-web Aquifer clients (BookCode, StartChapter, …).
 */
export async function searchResources(
  params: AquiferSearchResourcesParams
): Promise<Result<AquiferResourceSearchResponse>> {
  const query = new URLSearchParams();
  appendParams(query, {
    BookCode: params.bookCode,
    StartChapter: params.startChapter,
    EndChapter: params.endChapter,
    LanguageCode: params.languageCode,
    StartVerse: params.startVerse,
    EndVerse: params.endVerse,
    ResourceType: params.resourceType,
    ResourceCollectionCode: params.resourceCollectionCode,
    Limit: params.limit ?? 100,
    Offset: params.offset,
  });

  return aquiferGet('/resources/search', aquiferResourceSearchResponseSchema, query);
}

/**
 * Fetch a single Aquifer resource by content id (TipTap body or media URLs).
 * Coalesces concurrent in-flight requests scoped by content id, normalized
 * upstream URL, and API key without caching settled results across later
 * requests, so fresh upstream refusals are never masked by a prior success.
 */
export async function getResource(contentId: number): Promise<Result<AquiferResourceDetails>> {
  const path = `/resources/${contentId}`;
  const config = validateAquiferConfig(path);
  if (!config.ok) return config;

  const inFlightKey = buildResourceInFlightKey(path, config.data);
  return resourceDetailsCoalescer.getOrFetch(inFlightKey, () =>
    aquiferGetValidated(path, aquiferResourceDetailsSchema, config.data)
  );
}

/**
 * Paginate search until all items for the range are collected (or Aquifer errors).
 * Stops early on short/empty page or total count reached. When the
 * AQUIFER_MAX_SEARCH_PAGES ceiling is hit without that provider proof, `complete`
 * is false so callers cannot treat the partial set as exhaustive.
 *
 * Count-vs-page disagreement (e.g. totalItemCount=500 but a short/empty page)
 * resolves to complete=true: we trust the page signal over the advertised total.
 */
export async function searchAllResources(
  params: Omit<AquiferSearchResourcesParams, 'limit' | 'offset'>
): Promise<Result<AquiferResourceSearchEnumeration>> {
  const allItems: AquiferResourceSearchResponse['items'] = [];
  let offset = 0;
  const limit = 100;
  let complete = false;

  for (let pageIndex = 0; pageIndex < AQUIFER_MAX_SEARCH_PAGES; pageIndex += 1) {
    const page = await searchResources({ ...params, limit, offset });
    if (!page.ok) return page;

    allItems.push(...page.data.items);
    // Empty page is subsumed by `< limit` (0 < 100); keep one short-page check.
    if (allItems.length >= page.data.totalItemCount || page.data.items.length < limit) {
      complete = true;
      break;
    }
    offset += limit;
  }

  return { ok: true, data: { items: allItems, complete } };
}

/**
 * List Aquifer Bibles for a language code (used to resolve source-audio assets).
 */
export async function getBibles(languageCode?: string): Promise<Result<AquiferBible[]>> {
  const query = languageCode ? new URLSearchParams({ languageCode }) : undefined;
  const result = await aquiferGet(
    '/bibles',
    {
      safeParse: (data: unknown): { success: true; data: AquiferBible[] } | { success: false } => {
        if (!Array.isArray(data)) return { success: false };
        const items: AquiferBible[] = [];
        for (const entry of data) {
          const parsed = aquiferBibleSchema.safeParse(entry);
          if (!parsed.success) {
            logger.warn({
              message: 'Skipping unparseable Aquifer bible catalogue entry',
              context: {
                languageCode,
                issues: parsed.error.issues.slice(0, MAX_LOGGED_SCHEMA_ISSUES),
              },
            });
            continue;
          }
          items.push(parsed.data);
        }
        return { success: true, data: items };
      },
    },
    query
  );
  return result;
}

/**
 * Fetch Bible text (optionally with chapter audio) for a scripture range.
 * Mirrors fluent-mobile AquiferAPI.getBibleText.
 *
 * Aquifer answers 404 when the Bible has no text for the requested book. With `notFoundCode`
 * that 404 comes back as that code; without it, it is an AQUIFER_SERVICE_UNAVAILABLE like any
 * other non-2xx answer.
 */
export async function getBibleText(
  params: {
    aquiferBibleId: number;
    bookCode: string;
    startChapter: number;
    endChapter: number;
    includeAudio?: boolean;
  },
  options?: { notFoundCode?: ErrorCode }
): Promise<Result<AquiferBibleTextResponse>> {
  const query = new URLSearchParams({
    BookCode: params.bookCode,
    StartChapter: String(params.startChapter),
    EndChapter: String(params.endChapter),
  });
  if (params.includeAudio !== false) {
    query.set('shouldReturnAudioData', 'true');
  }

  return aquiferGet(
    `/bibles/${params.aquiferBibleId}/texts`,
    aquiferBibleTextResponseSchema,
    query,
    DEFAULT_TIMEOUT_MS,
    options?.notFoundCode
  );
}

/**
 * List all languages supported by Aquifer.
 */
export async function getLanguages(): Promise<Result<AquiferLanguage[]>> {
  return aquiferGet('/languages', {
    safeParse: (data: unknown): { success: true; data: AquiferLanguage[] } | { success: false } => {
      if (!Array.isArray(data)) return { success: false };
      const items: AquiferLanguage[] = [];
      for (const entry of data) {
        const parsed = aquiferLanguageSchema.safeParse(entry);
        if (parsed.success) {
          items.push(parsed.data);
        } else {
          logger.warn({
            message: 'Skipping unparseable Aquifer language entry',
            context: { issues: parsed.error.issues.slice(0, MAX_LOGGED_SCHEMA_ISSUES) },
          });
        }
      }
      return { success: true, data: items };
    },
  });
}

/**
 * Fetch a resource collection by collection code.
 */
export async function getResourceCollection(
  code: string
): Promise<Result<AquiferResourceCollection>> {
  return aquiferGet(`/resources/collections/${code}`, aquiferResourceCollectionSchema);
}

/**
 * Fetch available resources count grouped by language for a scripture range.
 */
export async function getAvailableResources(
  params: AquiferAvailableResourcesParams
): Promise<Result<AquiferLanguageResourceCount[]>> {
  const query = new URLSearchParams();
  appendParams(query, {
    bookcode: params.bookCode,
    StartChapter: params.startChapter,
    EndChapter: params.endChapter,
    StartVerse: params.startVerse,
    EndVerse: params.endVerse,
  });

  return aquiferGet(
    '/languages/available-resources',
    {
      safeParse: (
        data: unknown
      ): { success: true; data: AquiferLanguageResourceCount[] } | { success: false } => {
        if (!Array.isArray(data)) return { success: false };
        const items: AquiferLanguageResourceCount[] = [];
        for (const entry of data) {
          const parsed = aquiferLanguageResourceCountSchema.safeParse(entry);
          if (parsed.success) {
            items.push(parsed.data);
          } else {
            logger.warn({
              message: 'Skipping unparseable Aquifer available-resources entry',
              context: { issues: parsed.error.issues.slice(0, MAX_LOGGED_SCHEMA_ISSUES) },
            });
          }
        }
        return { success: true, data: items };
      },
    },
    query
  );
}

/**
 * Fetch resource associations for a parent resource ID.
 */
export async function getResourceAssociations(
  parentResourceId: number
): Promise<Result<AquiferAssociationResponse>> {
  return aquiferGet(
    `/resources/${parentResourceId}/associations`,
    aquiferAssociationResponseSchema
  );
}
