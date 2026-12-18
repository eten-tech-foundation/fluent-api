import type {
  AquiferResourceDetails,
  AquiferResourceMediaType,
  AquiferResourceSearchItem,
  AquiferResourceType,
} from '@/lib/services/aquifer/aquifer.types';
import type { Result } from '@/lib/types';

import { logger } from '@/lib/logger';
import { getResource, searchAllResources } from '@/lib/services/aquifer/aquifer.client';
import { ok } from '@/lib/types';

import type {
  PrepareOfflineManifestItem,
  PrepareOfflineManifestResponse,
  TranslationImagesResponse,
  TranslationNotesResponse,
  TranslationQuestionsResponse,
} from './translation-resources.types';

export const AQUIFER_RESOURCE_COLLECTIONS = {
  translationNotes: 'UWTranslationNotes',
  translationWords: 'UWTranslationWords',
  translationQuestions: 'UWTranslationQuestions',
} as const;

/** Parallel getResource calls when hydrating search hits. */
const HYDRATE_CONCURRENCY = 5;
/**
 * Aquifer end-verse window for chapter-range searches. Chapters never exceed
 * this verse count; mirrors fluent-mobile Prepare Offline (1–200).
 */
const CHAPTER_RANGE_END_VERSE = 200;

interface ResourceSearchConfig {
  tier: 1 | 2 | 3;
  resourceName: string;
  required: boolean;
  collectionCode?: string;
  resourceType?: AquiferResourceType;
}

/**
 * Same catalog mobile Prepare Offline already searches via Aquifer directly
 * (see fluent-mobile prepareOfflineResourceManifest.ts) — excluding Bible text
 * which remains a Fluent/DBL concern.
 */
const MANIFEST_SEARCH_CONFIGS: ResourceSearchConfig[] = [
  {
    tier: 2,
    resourceName: 'Translation Notes',
    required: true,
    collectionCode: AQUIFER_RESOURCE_COLLECTIONS.translationNotes,
  },
  {
    tier: 2,
    resourceName: 'Translation Words',
    required: false,
    collectionCode: AQUIFER_RESOURCE_COLLECTIONS.translationWords,
  },
  {
    tier: 2,
    resourceName: 'Translation Questions',
    required: false,
    collectionCode: AQUIFER_RESOURCE_COLLECTIONS.translationQuestions,
  },
  {
    tier: 3,
    resourceName: 'Bible Commentary',
    required: false,
    resourceType: 'StudyNotes',
  },
  {
    tier: 3,
    resourceName: 'Reference Images',
    required: false,
    resourceType: 'Images',
  },
];

interface VerseRef {
  bookCode: string;
  chapter: number;
  verse: number;
  languageCode: string;
}

interface VerseRangeRef {
  bookCode: string;
  chapter: number;
  startVerse: number;
  endVerse: number;
  languageCode: string;
}

interface ChapterRange {
  bookCode: string;
  startChapter: number;
  endChapter: number;
}

/** Preserve first-seen order; Aquifer may repeat content ids across verse associations. */
function dedupeSearchHitsById(items: AquiferResourceSearchItem[]): AquiferResourceSearchItem[] {
  const seen = new Set<number>();
  const unique: AquiferResourceSearchItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface ExtractedAquiferAsset {
  url: string;
  size?: number;
  thumbnailUrl?: string;
  caption?: string;
  attribution?: string;
}

function ownString(record: Record<string, unknown>, fieldName: string): string | undefined {
  const value = record[fieldName];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Own-record url/href + optional media metadata; do not mix nested siblings. */
function readAssetFromRecord(record: Record<string, unknown>): ExtractedAquiferAsset | undefined {
  const url = ownString(record, 'url') ?? ownString(record, 'href');
  if (!url) return undefined;
  const size = typeof record.size === 'number' ? record.size : undefined;
  const thumbnailUrl = ownString(record, 'thumbnailUrl');
  const caption = ownString(record, 'caption');
  const attribution = ownString(record, 'attribution');
  return {
    url,
    ...(size !== undefined ? { size } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(caption ? { caption } : {}),
    ...(attribution ? { attribution } : {}),
  };
}

function extractAquiferAsset(value: unknown): ExtractedAquiferAsset | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = extractAquiferAsset(child);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const own = readAssetFromRecord(value);
  if (own) return own;
  for (const child of Object.values(value)) {
    const found = extractAquiferAsset(child);
    if (found) return found;
  }
  return undefined;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function jsonByteLength(value: unknown): { json: string | undefined; bytes: number } {
  const json = JSON.stringify(value);
  return { json, bytes: json === undefined ? 0 : utf8ByteLength(json) };
}

function fileExtFromUrl(url: string, fallback: string): string {
  const clean = url.split('?')[0] ?? url;
  const ext = clean.split('.').pop()?.toLowerCase();
  return ext && /^[a-z0-9]+$/.test(ext) ? ext : fallback;
}

function kindForMediaType(mediaType: AquiferResourceMediaType): PrepareOfflineManifestItem['kind'] {
  if (mediaType === 'Audio') return 'audio';
  if (mediaType === 'Image') return 'image';
  return 'text';
}

function mediaFallbackExt(mediaType: AquiferResourceMediaType): string {
  if (mediaType === 'Audio') return 'mp3';
  if (mediaType === 'Image') return 'jpg';
  return 'json';
}

/**
 * Map items with a fixed concurrency pool. Individual mapper failures are
 * skipped so one bad Aquifer content id cannot drop the rest of the section.
 * If every item fails, the first failure is returned so the route can 502
 * instead of looking like an empty collection. Offline manifests require every
 * item, so their mapper opts into returning the first failure even after successes.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<Result<R>>,
  failurePolicy: 'skip' | 'fail' = 'skip'
): Promise<Result<R[]>> {
  if (items.length === 0) return ok([]);

  const slots: Array<Result<R> | undefined> = Array.from({ length: items.length });
  let nextIndex = 0;
  let aborted = false;

  async function worker(): Promise<void> {
    while (true) {
      if (aborted) return;
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      const result = await mapper(items[current]!);
      slots[current] = result;
      if (!result.ok && failurePolicy === 'fail') {
        aborted = true;
        return;
      }
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const successes: R[] = [];
  let firstFailure: Extract<Result<never>, { ok: false }> | undefined;
  for (const slot of slots) {
    if (!slot) continue;
    if (slot.ok) successes.push(slot.data);
    else firstFailure ??= slot;
  }

  if (firstFailure && (failurePolicy === 'fail' || successes.length === 0)) return firstFailure;
  return ok(successes);
}

async function hydrateTextItems(
  searchItems: AquiferResourceSearchItem[]
): Promise<Result<TranslationNotesResponse['items']>> {
  return mapWithConcurrency(searchItems, HYDRATE_CONCURRENCY, async (hit) => {
    const details = await getResource(hit.id);
    if (!details.ok) return details;
    return ok({
      id: hit.id,
      name: hit.name,
      localizedName: hit.localizedName,
      content: details.data.content,
      // CC BY-SA attribution obligation: keep the notice from the actual API item.
      ...(details.data.grouping.licenseInfo !== undefined
        ? { licenseInfo: details.data.grouping.licenseInfo }
        : {}),
    });
  });
}

/**
 * Treat a single verse as an inclusive one-verse range so single-verse routes
 * share the same Aquifer search + dedupe path as pericope ranges.
 */
function asSingleVerseRange(ref: VerseRef): VerseRangeRef {
  return {
    bookCode: ref.bookCode,
    chapter: ref.chapter,
    startVerse: ref.verse,
    endVerse: ref.verse,
    languageCode: ref.languageCode,
  };
}

/**
 * One same-chapter Aquifer collection search for `[startVerse, endVerse]`.
 * Dedupes by content id before hydrate so overlapping verse associations are not
 * fetched twice. Propagates Aquifer failures (empty search → `ok([])`).
 */
async function searchVerseRangeCollection(
  ref: VerseRangeRef,
  resourceCollectionCode: string
): Promise<Result<AquiferResourceSearchItem[]>> {
  const search = await searchAllResources({
    bookCode: ref.bookCode,
    startChapter: ref.chapter,
    endChapter: ref.chapter,
    startVerse: ref.startVerse,
    endVerse: ref.endVerse,
    languageCode: ref.languageCode,
    resourceCollectionCode,
  });
  if (!search.ok) return search;
  if (!search.data.complete) {
    logger.warn({
      message: 'Aquifer verse-range search hit page ceiling; returning partial items',
      context: {
        resourceCollectionCode,
        bookCode: ref.bookCode,
        chapter: ref.chapter,
        startVerse: ref.startVerse,
        endVerse: ref.endVerse,
        languageCode: ref.languageCode,
        collectedCount: search.data.items.length,
      },
    });
  }
  return ok(dedupeSearchHitsById(search.data.items));
}

/**
 * Shared TN/TQ range loader: search+dedupe then TipTap hydrate.
 * Empty Aquifer hits → `{ items: [] }`; total hydrate failure → upstream error (502).
 */
async function getTextResourcesForRange(
  ref: VerseRangeRef,
  resourceCollectionCode: string
): Promise<Result<TranslationNotesResponse>> {
  const search = await searchVerseRangeCollection(ref, resourceCollectionCode);
  if (!search.ok) return search;
  const hydrated = await hydrateTextItems(search.data);
  if (!hydrated.ok) return hydrated;
  return ok({ items: hydrated.data });
}

/**
 * Same-chapter TN range for mobile pericope units.
 * One Aquifer search, content-id dedupe; empty `items` when none (not an error).
 */
export async function getTranslationNotesForRange(
  ref: VerseRangeRef
): Promise<Result<TranslationNotesResponse>> {
  return getTextResourcesForRange(ref, AQUIFER_RESOURCE_COLLECTIONS.translationNotes);
}

/**
 * Same-chapter TQ range — TipTap preserved (Q/A split stays client-side).
 * Empty `items` when none; Aquifer failures stay section-scoped.
 */
export async function getTranslationQuestionsForRange(
  ref: VerseRangeRef
): Promise<Result<TranslationQuestionsResponse>> {
  return getTextResourcesForRange(ref, AQUIFER_RESOURCE_COLLECTIONS.translationQuestions);
}

/**
 * Same-chapter Images range — one Images search, dedupe, then asset URL hydrate.
 * Skips hits without a resolvable url/href; empty `items` when none.
 */
export async function getTranslationImagesForRange(
  ref: VerseRangeRef
): Promise<Result<TranslationImagesResponse>> {
  const search = await searchAllResources({
    bookCode: ref.bookCode,
    startChapter: ref.chapter,
    endChapter: ref.chapter,
    startVerse: ref.startVerse,
    endVerse: ref.endVerse,
    languageCode: ref.languageCode,
    resourceType: 'Images',
  });
  if (!search.ok) return search;
  if (!search.data.complete) {
    logger.warn({
      message: 'Aquifer images verse-range search hit page ceiling; returning partial items',
      context: {
        resourceType: 'Images',
        bookCode: ref.bookCode,
        chapter: ref.chapter,
        startVerse: ref.startVerse,
        endVerse: ref.endVerse,
        languageCode: ref.languageCode,
        collectedCount: search.data.items.length,
      },
    });
  }

  const uniqueHits = dedupeSearchHitsById(search.data.items);
  const hydrated = await mapWithConcurrency(uniqueHits, HYDRATE_CONCURRENCY, async (hit) => {
    const details = await getResource(hit.id);
    if (!details.ok) return details;
    return ok({ hit, details: details.data });
  });
  if (!hydrated.ok) return hydrated;

  const items: TranslationImagesResponse['items'] = [];
  for (const { hit, details } of hydrated.data) {
    const asset = extractAquiferAsset(details.content);
    if (!asset) continue;
    items.push({
      id: hit.id,
      title: hit.localizedName || hit.name,
      localizedName: hit.localizedName || hit.name,
      url: asset.url,
      ...(asset.thumbnailUrl ? { thumbnailUrl: asset.thumbnailUrl } : {}),
      ...(asset.caption ? { caption: asset.caption } : {}),
      ...(asset.attribution ? { attribution: asset.attribution } : {}),
      size: asset.size,
      ...(details.grouping.licenseInfo !== undefined
        ? { licenseInfo: details.grouping.licenseInfo }
        : {}),
    });
  }
  return ok({ items });
}

/** Single-verse TN — empty `items` when Aquifer has none. */
export async function getTranslationNotes(
  ref: VerseRef
): Promise<Result<TranslationNotesResponse>> {
  return getTranslationNotesForRange(asSingleVerseRange(ref));
}

/** Single-verse TQ — TipTap preserved (Q/A split is UI-side). */
export async function getTranslationQuestions(
  ref: VerseRef
): Promise<Result<TranslationQuestionsResponse>> {
  return getTranslationQuestionsForRange(asSingleVerseRange(ref));
}

/** Single-verse Images — hydrates details for URL / size. */
export async function getTranslationImages(
  ref: VerseRef
): Promise<Result<TranslationImagesResponse>> {
  return getTranslationImagesForRange(asSingleVerseRange(ref));
}

/**
 * Compact per-manifest summary derived from an Aquifer details payload so
 * request-scoped deduplication does not retain parsed `details.content` graphs
 * across later manifest configs (nor serialized text bodies on metadata-only
 * requests). Both text metrics and media asset fields are extracted once so a
 * content id reused across different search-row kinds needs no second fetch.
 */
interface ManifestResourceSummary {
  textBytes: number;
  serializedContent?: string;
  assetUrl?: string;
  assetSize?: number;
  licenseInfo?: AquiferResourceDetails['grouping']['licenseInfo'];
}

function summarizeManifestResource(
  details: AquiferResourceDetails,
  includeContent: boolean
): ManifestResourceSummary {
  const { json, bytes } = jsonByteLength(details.content);
  const asset = extractAquiferAsset(details.content);
  return {
    textBytes: bytes,
    ...(includeContent && json !== undefined ? { serializedContent: json } : {}),
    ...(asset ? { assetUrl: asset.url } : {}),
    ...(asset?.size !== undefined ? { assetSize: asset.size } : {}),
    ...(details.grouping.licenseInfo !== undefined
      ? { licenseInfo: details.grouping.licenseInfo }
      : {}),
  };
}

function buildManifestItem(params: {
  config: ResourceSearchConfig;
  searchItem: AquiferResourceSearchItem;
  summary: ManifestResourceSummary;
  languageCode: string;
  range: ChapterRange;
  includeContent: boolean;
}): PrepareOfflineManifestItem {
  const { config, searchItem, summary, languageCode, range, includeContent } = params;
  const kind = kindForMediaType(searchItem.mediaType);
  const sourceUrl = kind === 'text' ? undefined : summary.assetUrl;
  const bytesTotal = kind === 'text' ? summary.textBytes : (summary.assetSize ?? 0);

  return {
    id: `aquifer-${searchItem.id}-${kind}`,
    tier: config.tier,
    kind,
    resourceName: config.resourceName,
    label: searchItem.localizedName || searchItem.name,
    required: config.required,
    removable: !config.required,
    bytesTotal,
    sourceUrl,
    fileExt: sourceUrl ? fileExtFromUrl(sourceUrl, mediaFallbackExt(searchItem.mediaType)) : 'json',
    aquiferContentId: searchItem.id,
    languageCode,
    bookCode: range.bookCode,
    startChapter: range.startChapter,
    endChapter: range.endChapter,
    collectionCode: config.collectionCode ?? searchItem.grouping.collectionCode,
    resourceType: config.resourceType ?? searchItem.grouping.type,
    ...(includeContent && kind === 'text' && summary.serializedContent !== undefined
      ? { serializedContent: summary.serializedContent }
      : {}),
    // The offline consumer owes attribution too, even when content bodies are omitted.
    ...(summary.licenseInfo !== undefined ? { licenseInfo: summary.licenseInfo } : {}),
  };
}

/**
 * Full Prepare Offline resource manifest for a book chapter range.
 * Includes TN, TW, TQ, StudyNotes, and Images (mobile Aquifer offline catalog).
 */
export async function getPrepareOfflineManifest(params: {
  projectId: number;
  languageCode: string;
  bookCode: string;
  startChapter: number;
  endChapter: number;
  includeContent?: boolean;
}): Promise<Result<PrepareOfflineManifestResponse>> {
  const {
    projectId,
    languageCode,
    bookCode,
    startChapter,
    endChapter,
    includeContent = false,
  } = params;
  const range: ChapterRange = { bookCode, startChapter, endChapter };
  const items: PrepareOfflineManifestItem[] = [];
  let truncated = false;
  // Request-scoped reuse of derived manifest summaries within this single call.
  // Aquifer search results can repeat the same content id across verse hits
  // (beyond HYDRATE_CONCURRENCY) and across sequential MANIFEST_SEARCH_CONFIGS;
  // the client-level in-flight coalescer only shares concurrent requests, so
  // keeping settled compact summaries in this local Map avoids re-fetching the
  // same id later in the same manifest (and avoids re-attempting a failed id
  // within an already-failed request) without retaining parsed Aquifer content
  // graphs or caching anything across requests.
  const manifestResourcesById = new Map<number, Promise<Result<ManifestResourceSummary>>>();

  const fetchManifestResource = (contentId: number): Promise<Result<ManifestResourceSummary>> => {
    const existing = manifestResourcesById.get(contentId);
    if (existing) return existing;

    const pending = getResource(contentId).then((details) => {
      if (!details.ok) return details;
      return ok(summarizeManifestResource(details.data, includeContent));
    });
    manifestResourcesById.set(contentId, pending);
    return pending;
  };

  for (const config of MANIFEST_SEARCH_CONFIGS) {
    const search = await searchAllResources({
      bookCode,
      startChapter,
      endChapter,
      startVerse: 1,
      endVerse: CHAPTER_RANGE_END_VERSE,
      languageCode,
      resourceCollectionCode: config.collectionCode,
      resourceType: config.resourceType,
    });
    if (!search.ok) return search;

    // Bounded Aquifer enumeration already collected every page it could. Only mark
    // truncated when provider metadata could not prove the set is complete (page
    // ceiling). Do not re-slice a successful enumeration — mobile rejects truncated.
    if (!search.data.complete) {
      truncated = true;
      logger.warn({
        message: 'Aquifer prepare-offline search hit page ceiling; marking manifest truncated',
        context: {
          resourceCollectionCode: config.collectionCode,
          resourceType: config.resourceType,
          resourceName: config.resourceName,
          bookCode,
          startChapter,
          endChapter,
          languageCode,
          collectedCount: search.data.items.length,
        },
      });
    }

    const hydrated = await mapWithConcurrency(
      search.data.items,
      HYDRATE_CONCURRENCY,
      async (searchItem) => {
        const summary = await fetchManifestResource(searchItem.id);
        if (!summary.ok) return summary;
        return ok(
          buildManifestItem({
            config,
            searchItem,
            summary: summary.data,
            languageCode,
            range,
            includeContent,
          })
        );
      },
      'fail'
    );
    if (!hydrated.ok) return hydrated;

    for (const item of hydrated.data) {
      items.push(item);
    }
  }

  const totalBytes = items.reduce((sum, item) => sum + item.bytesTotal, 0);

  return ok({
    projectId,
    sourceLanguageCode: languageCode,
    items,
    totalBytes,
    truncated,
  });
}
