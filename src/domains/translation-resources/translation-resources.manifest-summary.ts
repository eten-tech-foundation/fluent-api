import type {
  AquiferResourceDetails,
  AquiferResourceMediaType,
  AquiferResourceSearchItem,
  AquiferResourceType,
} from '@/lib/services/aquifer/aquifer.types';
import type { Result } from '@/lib/types';

import { ErrorCode, ErrorMessages, ok } from '@/lib/types';

import type { PrepareOfflineManifestItem } from './translation-resources.types';

export interface ResourceSearchConfig {
  tier: 1 | 2 | 3;
  resourceName: string;
  required: boolean;
  collectionCode?: string;
  resourceType?: AquiferResourceType;
}

export interface ChapterRange {
  bookCode: string;
  startChapter: number;
  endChapter: number;
}

interface ExtractedAquiferAsset {
  url: string;
  size?: number;
  thumbnailUrl?: string;
  caption?: string;
  attribution?: string;
}

/**
 * Compact per-manifest summary derived from an Aquifer details payload so
 * request-scoped deduplication does not retain parsed `details.content` graphs
 * across later manifest configs (nor serialized text bodies on metadata-only
 * requests). Media metadata is always extracted first; text serialization is
 * computed only when a text row genuinely needs `bytesTotal` / `serializedContent`.
 */
export interface ManifestResourceSummary {
  textBytes?: number;
  serializedContent?: string;
  assetUrl?: string;
  assetSize?: number;
  licenseInfo?: AquiferResourceDetails['grouping']['licenseInfo'];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

/**
 * Iterative, cycle-safe pre-order DFS for the first record carrying `url`/`href`.
 * Uses an explicit heap stack so deeply nested Aquifer content cannot overflow
 * the JS call stack, while preserving exact baseline document-order precedence
 * across multiple valid assets.
 */
export function extractAquiferAsset(value: unknown): ExtractedAquiferAsset | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  if (isRecord(value)) {
    const rootAsset = readAssetFromRecord(value);
    if (rootAsset) return rootAsset;
  }

  const seen = new Set<object>();
  const stack: object[] = [value];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        const child: unknown = current[index];
        if (child !== null && typeof child === 'object' && !seen.has(child)) {
          stack.push(child);
        }
      }
      continue;
    }

    if (!isRecord(current)) continue;

    if (current !== value) {
      const own = readAssetFromRecord(current);
      if (own) return own;
    }

    const keys = Object.keys(current);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      if (key === undefined) continue;
      const child = current[key];
      if (child !== null && typeof child === 'object' && !seen.has(child)) {
        stack.push(child);
      }
    }
  }

  return undefined;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function tryJsonByteLength(
  value: unknown,
  contentId: number
): Result<{ json: string | undefined; bytes: number }> {
  try {
    const json = JSON.stringify(value);
    return ok({ json, bytes: json === undefined ? 0 : utf8ByteLength(json) });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: {
        code: ErrorCode.AQUIFER_SERVICE_UNAVAILABLE,
        message: `${ErrorMessages[ErrorCode.AQUIFER_SERVICE_UNAVAILABLE]}: Failed to serialize Aquifer resource ${contentId} content (${reason})`,
      },
    };
  }
}

function fileExtFromUrl(url: string, fallback: string): string {
  const clean = url.split('?')[0] ?? url;
  const ext = clean.split('.').pop()?.toLowerCase();
  return ext && /^[a-z0-9]+$/.test(ext) ? ext : fallback;
}

export function kindForMediaType(
  mediaType: AquiferResourceMediaType
): PrepareOfflineManifestItem['kind'] {
  if (mediaType === 'Audio') return 'audio';
  if (mediaType === 'Image') return 'image';
  return 'text';
}

function mediaFallbackExt(mediaType: AquiferResourceMediaType): string {
  if (mediaType === 'Audio') return 'mp3';
  if (mediaType === 'Image') return 'jpg';
  return 'json';
}

export function summarizeManifestResource(
  details: AquiferResourceDetails,
  options: { includeText: boolean; includeContent: boolean }
): Result<ManifestResourceSummary> {
  // Always extract media metadata before any text serialization so media-only
  // items never depend on serializing unrelated content fields.
  const asset = extractAquiferAsset(details.content);
  const baseSummary: ManifestResourceSummary = {
    ...(asset ? { assetUrl: asset.url } : {}),
    ...(asset?.size !== undefined ? { assetSize: asset.size } : {}),
    ...(details.grouping.licenseInfo !== undefined
      ? { licenseInfo: details.grouping.licenseInfo }
      : {}),
  };

  if (!options.includeText) {
    return ok(baseSummary);
  }

  const serialized = tryJsonByteLength(details.content, details.id);
  if (!serialized.ok) return serialized;

  return ok({
    ...baseSummary,
    textBytes: serialized.data.bytes,
    ...(options.includeContent && serialized.data.json !== undefined
      ? { serializedContent: serialized.data.json }
      : {}),
  });
}

export function buildManifestItem(params: {
  config: ResourceSearchConfig;
  searchItem: AquiferResourceSearchItem;
  kind: PrepareOfflineManifestItem['kind'];
  summary: ManifestResourceSummary;
  languageCode: string;
  range: ChapterRange;
  includeContent: boolean;
}): PrepareOfflineManifestItem {
  const { config, searchItem, kind, summary, languageCode, range, includeContent } = params;
  const sourceUrl = kind === 'text' ? undefined : summary.assetUrl;
  const bytesTotal = kind === 'text' ? (summary.textBytes ?? 0) : (summary.assetSize ?? 0);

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
