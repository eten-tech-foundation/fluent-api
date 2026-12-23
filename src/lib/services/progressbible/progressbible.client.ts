import type { Result } from '@/lib/types';

import env from '@/env';
import { logger } from '@/lib/logger';
import { ErrorCode, ErrorMessages } from '@/lib/types';

import type {
  ProgressBibleOrganization,
  ProgressBibleOrganizationList,
} from './progressbible.types';

import { bodySnippet, redactSecrets } from '../upstream-text';
import {
  progressbibleOrganizationRowSchema,
  progressbibleTableResponseSchema,
} from './progressbible.types';

const DEFAULT_TIMEOUT_MS = 30_000;

/** DreamFactory view holding ProgressBible's authoritative organization list. */
export const PROGRESSBIBLE_ORGANIZATIONS_PATH = '/api/v2/fluent/_table/view_api_Organization_v1';

export function isProgressBibleConfigured(): boolean {
  return Boolean(env.PROGRESSBIBLE_API_KEY);
}

function unavailable(detail: string): Extract<Result<never>, { ok: false }> {
  const base = ErrorMessages[ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE];
  return {
    ok: false,
    error: {
      code: ErrorCode.PROGRESSBIBLE_SERVICE_UNAVAILABLE,
      message: `${base}: ${redactSecrets(detail, [env.PROGRESSBIBLE_API_KEY])}`,
    },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Fetches ProgressBible's full organization list (one request; the view is not paged).
 *
 * Rows that fail validation are skipped and logged at warn, so one bad row doesn't discard the
 * list. Every failure, including a missing key, an HTTP error, a timeout or an unexpected body,
 * is `PROGRESSBIBLE_SERVICE_UNAVAILABLE` with the key redacted from its detail.
 */
export async function getProgressBibleOrganizations(
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<Result<ProgressBibleOrganizationList>> {
  const target = `GET ${PROGRESSBIBLE_ORGANIZATIONS_PATH}`;
  if (!isProgressBibleConfigured()) {
    return unavailable(`${target}: PROGRESSBIBLE_API_KEY is not configured`);
  }

  let url: URL;
  try {
    url = new URL(PROGRESSBIBLE_ORGANIZATIONS_PATH, env.PROGRESSBIBLE_API_URL);
  } catch {
    return unavailable(`${target}: PROGRESSBIBLE_API_URL is not a valid URL`);
  }
  if (url.protocol !== 'https:') {
    return unavailable(`${target}: PROGRESSBIBLE_API_URL must use HTTPS`);
  }

  const startedAt = Date.now();
  let response: Response;
  let rawBody: string;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        [env.PROGRESSBIBLE_API_KEY_HEADER]: env.PROGRESSBIBLE_API_KEY!,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    rawBody = await response.text();
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return unavailable(`${target} timed out after ${timeoutMs}ms (elapsed ${elapsedMs}ms)`);
    }
    const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return unavailable(`${target}: ProgressBible unreachable after ${elapsedMs}ms (${cause})`);
  }

  if (!response.ok) {
    return unavailable(
      `${target} returned HTTP ${response.status} ${response.statusText}; ` +
        `upstream body: ${bodySnippet(rawBody)}`
    );
  }

  const envelope = progressbibleTableResponseSchema.safeParse(parseJson(rawBody));
  if (!envelope.success) {
    return unavailable(
      `${target} returned HTTP ${response.status} without a "resource" array: ${bodySnippet(rawBody)}`
    );
  }

  const organizations: ProgressBibleOrganization[] = [];
  let skippedInvalid = 0;
  envelope.data.resource.forEach((row, index) => {
    const parsed = progressbibleOrganizationRowSchema.safeParse(row);
    if (parsed.success) {
      organizations.push({ id: parsed.data.OrganizationId, name: parsed.data.OrganizationName });
      return;
    }
    skippedInvalid += 1;
    const issue = parsed.error.issues[0];
    logger.warn(
      {
        index,
        organizationId: (row as { OrganizationId?: unknown } | null)?.OrganizationId,
        field: issue?.path.join('.') || '<row>',
        issue: issue?.message,
      },
      'Skipping invalid ProgressBible organization row'
    );
  });

  return { ok: true, data: { organizations, skippedInvalid } };
}
