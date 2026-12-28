import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AQUIFER_MAX_SEARCH_PAGES,
  clearAquiferResourceInFlight,
} from '@/lib/services/aquifer/aquifer.client';
import { ErrorCode } from '@/lib/types';

import { getPrepareOfflineManifest } from './translation-resources.service';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSearchHit(id: number, name: string, collectionCode = 'UWTranslationWords') {
  return {
    id,
    name,
    localizedName: name,
    mediaType: 'Text' as const,
    languageCode: 'eng',
    grouping: {
      type: 'Dictionary' as const,
      name: 'Translation Words',
      collectionTitle: 'Translation Words',
      collectionCode,
    },
  };
}

function makeResourceDetails(id: number, name: string, text: string) {
  return {
    id,
    referenceId: id,
    name,
    localizedName: name,
    content: [{ tiptap: { type: 'doc', content: [{ type: 'paragraph', text }] } }],
    grouping: {
      type: 'Dictionary',
      name: 'Translation Words',
      mediaType: 'Text',
      collectionCode: 'UWTranslationWords',
      licenseInfo: { title: `License for ${name}` },
    },
    language: { id: 1, code: 'eng', displayName: 'English', scriptDirection: 'LTR' },
  };
}

function parseDetailId(url: string): number | undefined {
  const match = /\/resources\/(\d+)$/.exec(url);
  return match ? Number(match[1]) : undefined;
}

describe('translation-resources manifest Aquifer detail deduplication (#536)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAquiferResourceInFlight();
  });

  afterEach(() => {
    clearAquiferResourceInFlight();
  });

  it('coalesces detail fetches across concurrent overlapping chapters while preserving per-chapter items and distinct resources', async () => {
    const detailCalls = new Map<number, number>();
    const hitsByChapter: Record<number, ReturnType<typeof makeSearchHit>[]> = {
      1: [makeSearchHit(101, 'Faith'), makeSearchHit(102, 'Grace')],
      2: [makeSearchHit(101, 'Faith'), makeSearchHit(103, 'Mercy')],
    };
    const detailsById: Record<number, ReturnType<typeof makeResourceDetails>> = {
      101: makeResourceDetails(101, 'Faith', 'Shared faith body'),
      102: makeResourceDetails(102, 'Grace', 'Chapter 1 grace body'),
      103: makeResourceDetails(103, 'Mercy', 'Chapter 2 mercy body with longer content'),
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/resources/search')) {
        const collection = url.searchParams.get('ResourceCollectionCode');
        const chapter = Number(url.searchParams.get('StartChapter'));
        const items = collection === 'UWTranslationWords' ? (hitsByChapter[chapter] ?? []) : [];
        return jsonResponse({
          totalItemCount: items.length,
          returnedItemCount: items.length,
          offset: 0,
          items,
        });
      }
      const id = parseDetailId(url.pathname);
      if (id !== undefined && detailsById[id]) {
        detailCalls.set(id, (detailCalls.get(id) ?? 0) + 1);
        return jsonResponse(detailsById[id]);
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    });

    const [ch1, ch2] = await Promise.all([
      getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent: false,
      }),
      getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 2,
        endChapter: 2,
        includeContent: false,
      }),
    ]);

    expect(ch1.ok).toBe(true);
    expect(ch2.ok).toBe(true);
    if (!ch1.ok || !ch2.ok) return;

    // Shared resource 101 was coalesced across concurrent overlapping chapters;
    // distinct resources 102 and 103 were each fetched once.
    expect(detailCalls.get(101)).toBe(1);
    expect(detailCalls.get(102)).toBe(1);
    expect(detailCalls.get(103)).toBe(1);

    // Per-chapter metadata, bytes, and license attribution are preserved.
    expect(ch1.data.items.map((item) => item.aquiferContentId)).toEqual([101, 102]);
    expect(ch2.data.items.map((item) => item.aquiferContentId)).toEqual([101, 103]);
    expect(ch1.data.items.every((item) => item.startChapter === 1 && item.endChapter === 1)).toBe(
      true
    );
    expect(ch2.data.items.every((item) => item.startChapter === 2 && item.endChapter === 2)).toBe(
      true
    );
    expect(ch1.data.items.every((item) => item.serializedContent === undefined)).toBe(true);
    expect(ch2.data.items.every((item) => item.serializedContent === undefined)).toBe(true);
    expect(ch1.data.totalBytes).toBe(
      ch1.data.items.reduce((sum, item) => sum + item.bytesTotal, 0)
    );
    expect(ch2.data.totalBytes).toBe(
      ch2.data.items.reduce((sum, item) => sum + item.bytesTotal, 0)
    );
    expect(ch1.data.items[0]?.bytesTotal).toBe(ch2.data.items[0]?.bytesTotal);
    expect(ch1.data.items[1]?.bytesTotal).not.toBe(ch2.data.items[1]?.bytesTotal);
    expect(ch1.data.items[1]?.licenseInfo).toEqual({ title: 'License for Grace' });
    expect(ch2.data.items[1]?.licenseInfo).toEqual({ title: 'License for Mercy' });
  });

  it('deduplicates repeated content ids within a single manifest across hits and configs', async () => {
    const detailCalls = new Map<number, number>();
    const detailsById: Record<number, ReturnType<typeof makeResourceDetails>> = {
      101: makeResourceDetails(101, 'Faith', 'Repeated faith body'),
      102: makeResourceDetails(102, 'Grace', 'Distinct grace body'),
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/resources/search')) {
        const collection = url.searchParams.get('ResourceCollectionCode');
        // Repeat id 101 multiple times within TN (beyond HYDRATE_CONCURRENCY=5) and again in TW.
        const items =
          collection === 'UWTranslationNotes'
            ? [
                makeSearchHit(101, 'Faith', 'UWTranslationNotes'),
                makeSearchHit(102, 'Grace', 'UWTranslationNotes'),
                ...Array.from({ length: 8 }, () =>
                  makeSearchHit(101, 'Faith', 'UWTranslationNotes')
                ),
              ]
            : collection === 'UWTranslationWords'
              ? [makeSearchHit(101, 'Faith', 'UWTranslationWords')]
              : [];
        return jsonResponse({
          totalItemCount: items.length,
          returnedItemCount: items.length,
          offset: 0,
          items,
        });
      }
      const id = parseDetailId(url.pathname);
      if (id !== undefined && detailsById[id]) {
        detailCalls.set(id, (detailCalls.get(id) ?? 0) + 1);
        return jsonResponse(detailsById[id]);
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    });

    const manifest = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: true,
    });

    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;

    expect(manifest.data.items).toHaveLength(11);
    expect(detailCalls.get(101)).toBe(1);
    expect(detailCalls.get(102)).toBe(1);
  });

  it('re-fetches details on sequential metadata-to-download and surfaces fresh upstream denial then recovery', async () => {
    let searchCalls = 0;
    let detailAttempts = 0;
    const details101 = makeResourceDetails(101, 'Faith', 'Full faith TipTap payload');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/resources/search')) {
        searchCalls += 1;
        const collection = url.searchParams.get('ResourceCollectionCode');
        const items = collection === 'UWTranslationWords' ? [makeSearchHit(101, 'Faith')] : [];
        return jsonResponse({
          totalItemCount: items.length,
          returnedItemCount: items.length,
          offset: 0,
          items,
        });
      }
      const id = parseDetailId(url.pathname);
      if (id === 101) {
        detailAttempts += 1;
        if (detailAttempts === 2) {
          return jsonResponse({ message: 'Forbidden' }, 403);
        }
        return jsonResponse(details101);
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    });

    const metadata = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });
    expect(metadata.ok).toBe(true);
    if (!metadata.ok) return;
    expect(metadata.data.items[0]?.serializedContent).toBeUndefined();

    // Sequential follow-up hits upstream again: a fresh denial is surfaced rather than masked.
    const deniedDownload = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: true,
    });
    expect(deniedDownload.ok).toBe(false);
    if (!deniedDownload.ok) {
      expect(deniedDownload.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(deniedDownload.error.message).toContain('HTTP 403');
    }

    // Once upstream recovers, the next Download request succeeds with matching byte totals.
    const recoveredDownload = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: true,
    });
    expect(recoveredDownload.ok).toBe(true);
    if (!recoveredDownload.ok) return;

    // 5 configs for metadata + 2 configs before TW detail 403 short-circuits + 5 for recovered download.
    expect(searchCalls).toBe(12);
    expect(detailAttempts).toBe(3);
    expect(recoveredDownload.data.items[0]?.serializedContent).toBe(
      JSON.stringify(details101.content)
    );
    expect(metadata.data.items[0]?.bytesTotal).toBe(recoveredDownload.data.items[0]?.bytesTotal);
    expect(metadata.data.totalBytes).toBe(recoveredDownload.data.totalBytes);
  });

  it('fails closed on HTTP 429 without caching the error and recovers on retry', async () => {
    let detailAttempts = 0;
    const details101 = makeResourceDetails(101, 'Faith', 'Recovered faith body');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/resources/search')) {
        const collection = url.searchParams.get('ResourceCollectionCode');
        const items = collection === 'UWTranslationWords' ? [makeSearchHit(101, 'Faith')] : [];
        return jsonResponse({
          totalItemCount: items.length,
          returnedItemCount: items.length,
          offset: 0,
          items,
        });
      }
      if (parseDetailId(url.pathname) === 101) {
        detailAttempts += 1;
        if (detailAttempts === 1) {
          return jsonResponse({ message: 'Too Many Requests' }, 429);
        }
        return jsonResponse(details101);
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    });

    const first = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(first.error.message).toContain('HTTP 429');
    }

    const retried = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.data.items).toHaveLength(1);
    expect(detailAttempts).toBe(2);
  });

  it('stops pointless repeated upstream attempts within one already-failed manifest without caching failures across requests', async () => {
    const detailCalls = new Map<number, number>();
    let shouldFail101 = true;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/resources/search')) {
        const collection = url.searchParams.get('ResourceCollectionCode');
        // Repeat failing id 101 beyond HYDRATE_CONCURRENCY=5, followed by trailing distinct ids.
        const items =
          collection === 'UWTranslationNotes'
            ? [
                ...Array.from({ length: 8 }, () =>
                  makeSearchHit(101, 'Faith', 'UWTranslationNotes')
                ),
                makeSearchHit(102, 'Grace', 'UWTranslationNotes'),
                makeSearchHit(103, 'Mercy', 'UWTranslationNotes'),
              ]
            : [];
        return jsonResponse({
          totalItemCount: items.length,
          returnedItemCount: items.length,
          offset: 0,
          items,
        });
      }
      const id = parseDetailId(url.pathname);
      if (id !== undefined) {
        detailCalls.set(id, (detailCalls.get(id) ?? 0) + 1);
        if (id === 101 && shouldFail101) {
          return jsonResponse({ message: 'Too Many Requests' }, 429);
        }
        return jsonResponse(makeResourceDetails(id, `Item ${id}`, `Body ${id}`));
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    });

    const failed = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(failed.error.message).toContain('HTTP 429');
    }
    // Failed id 101 was attempted once (not repeated for later hits) and trailing items were not started.
    expect(detailCalls.get(101)).toBe(1);
    expect(detailCalls.get(102)).toBeUndefined();
    expect(detailCalls.get(103)).toBeUndefined();

    // Next request is unaffected by the prior failure and recovers cleanly.
    shouldFail101 = false;
    const recovered = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.data.items).toHaveLength(10);
    expect(detailCalls.get(101)).toBe(2);
    expect(detailCalls.get(102)).toBe(1);
    expect(detailCalls.get(103)).toBe(1);
  });

  it('preserves fail-closed truncated manifests without caching manifest state while deduplicating repeated ids per manifest', async () => {
    const details101 = makeResourceDetails(101, 'Faith', 'Body');
    let isTruncated = true;
    let tnSearchPageCalls = 0;
    let totalSearchCalls = 0;
    let detailCalls = 0;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/resources/search')) {
        totalSearchCalls += 1;
        const collection = url.searchParams.get('ResourceCollectionCode');
        if (collection === 'UWTranslationNotes') {
          tnSearchPageCalls += 1;
          const offset = Number(url.searchParams.get('Offset') ?? '0');
          if (isTruncated) {
            return jsonResponse({
              totalItemCount: AQUIFER_MAX_SEARCH_PAGES * 100 + 1,
              returnedItemCount: 100,
              offset,
              items: Array.from({ length: 100 }, () =>
                makeSearchHit(101, 'Faith', 'UWTranslationNotes')
              ),
            });
          }
          return jsonResponse({
            totalItemCount: 1,
            returnedItemCount: 1,
            offset: 0,
            items: [makeSearchHit(101, 'Faith', 'UWTranslationNotes')],
          });
        }
        return jsonResponse({
          totalItemCount: 0,
          returnedItemCount: 0,
          offset: 0,
          items: [],
        });
      }
      if (parseDetailId(url.pathname) === 101) {
        detailCalls += 1;
        return jsonResponse(details101);
      }
      throw new Error(`Unexpected upstream URL: ${url.toString()}`);
    });

    const manifestParams = {
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
    };

    const firstManifest = await getPrepareOfflineManifest(manifestParams);
    expect(firstManifest.ok).toBe(true);
    if (!firstManifest.ok) return;
    expect(firstManifest.data.truncated).toBe(true);
    expect(tnSearchPageCalls).toBe(AQUIFER_MAX_SEARCH_PAGES);
    expect(totalSearchCalls).toBe(AQUIFER_MAX_SEARCH_PAGES + 4);
    // All 2,000 repeated hits for id 101 within the first manifest collapsed into 1 detail fetch.
    expect(detailCalls).toBe(1);

    // Second sequential manifest runs fresh search and fresh detail fetch (no settled cross-request cache).
    isTruncated = false;
    const secondManifest = await getPrepareOfflineManifest(manifestParams);
    expect(secondManifest.ok).toBe(true);
    if (!secondManifest.ok) return;
    expect(secondManifest.data.truncated).toBe(false);
    expect(secondManifest.data.items).toHaveLength(1);
    expect(secondManifest.data.items[0]?.aquiferContentId).toBe(101);
    expect(tnSearchPageCalls).toBe(AQUIFER_MAX_SEARCH_PAGES + 1);
    expect(totalSearchCalls).toBe(AQUIFER_MAX_SEARCH_PAGES + 9);
    expect(detailCalls).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(totalSearchCalls + detailCalls);
  });
});
