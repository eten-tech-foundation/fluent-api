import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AquiferResourceDetails,
  AquiferResourceSearchItem,
} from '@/lib/services/aquifer/aquifer.types';

import { getResource, searchAllResources } from '@/lib/services/aquifer/aquifer.client';
import { err, ErrorCode, ok } from '@/lib/types';

import { createManifestResourceFetcher } from './translation-resources.manifest-summary';
import { getPrepareOfflineManifest } from './translation-resources.service';
import { searchEnumeration } from './translation-resources.test-fixtures';

vi.mock('@/lib/services/aquifer/aquifer.client', () => ({
  getResource: vi.fn(),
  searchAllResources: vi.fn(),
}));

function makeSearchHit(
  id: number,
  mediaType: 'Text' | 'Image' | 'Audio',
  overrides: Partial<AquiferResourceSearchItem> = {}
): AquiferResourceSearchItem {
  return {
    id,
    name: `Resource ${id}`,
    localizedName: `Resource ${id}`,
    mediaType,
    languageCode: 'eng',
    grouping: {
      type: mediaType === 'Text' ? 'Guide' : 'Images',
      name: mediaType === 'Text' ? 'Translation Notes' : 'Reference Images',
      collectionCode: mediaType === 'Text' ? 'UWTranslationNotes' : 'AquiferImages',
    },
    ...overrides,
  };
}

function makeMixedDetails(id: number): AquiferResourceDetails {
  return {
    id,
    referenceId: id,
    name: `Resource ${id}`,
    localizedName: `Resource ${id}`,
    content: {
      url: `https://cdn.example/media/${id}.png`,
      size: 2048,
      tiptap: { type: 'doc', content: [{ type: 'paragraph', text: `Body ${id}` }] },
    },
    grouping: {
      type: 'Guide',
      name: 'Mixed',
      mediaType: 'Text',
      collectionCode: 'UWTranslationNotes',
      licenseInfo: { title: `License ${id}` },
    },
  };
}

describe('translation-resources manifest deferred media & mixed-order handling (#537)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    'does not traverse parsed content for media during text-only hydration (includeContent=%s)',
    async (includeContent) => {
      let nestedReads = 0;
      const serializedPayload = {
        tiptap: { type: 'doc', content: [{ type: 'paragraph', text: 'Text-only note' }] },
      };
      const guardedContent = {
        toJSON() {
          return serializedPayload;
        },
        get nested(): never {
          nestedReads += 1;
          throw new Error('text-only hydration must not traverse parsed content for media');
        },
      };

      const details: AquiferResourceDetails = {
        id: 901,
        referenceId: 901,
        name: 'Text Only',
        localizedName: 'Text Only',
        content: guardedContent as unknown as AquiferResourceDetails['content'],
        grouping: {
          type: 'Guide',
          name: 'Translation Notes',
          mediaType: 'Text',
          collectionCode: 'UWTranslationNotes',
          licenseInfo: { title: 'CC BY-SA 4.0' },
        },
      };

      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceCollectionCode === 'UWTranslationNotes') {
          return searchEnumeration([makeSearchHit(901, 'Text'), makeSearchHit(901, 'Text')]);
        }
        return searchEnumeration([]);
      });
      vi.mocked(getResource).mockResolvedValue(ok(details));

      const manifest = await getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent,
      });

      expect(manifest.ok).toBe(true);
      if (!manifest.ok) return;

      const expectedJson = JSON.stringify(serializedPayload);
      const expectedBytes = new TextEncoder().encode(expectedJson).byteLength;

      expect(nestedReads).toBe(0);
      expect(getResource).toHaveBeenCalledTimes(1);
      expect(manifest.data.items).toHaveLength(2);
      for (const item of manifest.data.items) {
        expect(item).toMatchObject({
          id: 'aquifer-901-text',
          kind: 'text',
          bytesTotal: expectedBytes,
          sourceUrl: undefined,
          fileExt: 'json',
          licenseInfo: { title: 'CC BY-SA 4.0' },
        });
        if (includeContent) {
          expect(item.serializedContent).toBe(expectedJson);
        } else {
          expect(item).not.toHaveProperty('serializedContent');
        }
      }
    }
  );

  it.each([false, true])(
    'handles text-first then media order with one media fallback and no repeated fallbacks (includeContent=%s)',
    async (includeContent) => {
      const details = makeMixedDetails(902);
      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceCollectionCode === 'UWTranslationNotes') {
          return searchEnumeration([makeSearchHit(902, 'Text', { localizedName: 'First Text' })]);
        }
        if (params.resourceCollectionCode === 'UWTranslationWords') {
          return searchEnumeration([makeSearchHit(902, 'Text', { localizedName: 'Cached Text' })]);
        }
        if (params.resourceCollectionCode === 'UWTranslationQuestions') {
          return searchEnumeration([
            makeSearchHit(902, 'Image', { localizedName: 'Fallback Media' }),
          ]);
        }
        if (params.resourceType === 'Images') {
          return searchEnumeration([
            makeSearchHit(902, 'Audio', { localizedName: 'Cached Audio' }),
            makeSearchHit(902, 'Text', { localizedName: 'Later Cached Text' }),
          ]);
        }
        return searchEnumeration([]);
      });
      vi.mocked(getResource).mockResolvedValue(ok(details));

      const manifest = await getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent,
      });

      expect(manifest.ok).toBe(true);
      if (!manifest.ok) return;

      // 1 text fetch (TN, reused by TW and final Text) + 1 media fallback (TQ, reused by Images Audio).
      expect(getResource).toHaveBeenCalledTimes(2);
      expect(manifest.data.items).toHaveLength(5);

      const expectedJson = JSON.stringify(details.content);
      const expectedBytes = new TextEncoder().encode(expectedJson).byteLength;

      expect(manifest.data.items[0]).toMatchObject({
        kind: 'text',
        bytesTotal: expectedBytes,
        ...(includeContent ? { serializedContent: expectedJson } : {}),
      });
      expect(manifest.data.items[1]).toMatchObject({ kind: 'text', bytesTotal: expectedBytes });
      expect(manifest.data.items[2]).toMatchObject({
        kind: 'image',
        bytesTotal: 2048,
        sourceUrl: 'https://cdn.example/media/902.png',
        fileExt: 'png',
      });
      expect(manifest.data.items[3]).toMatchObject({
        kind: 'audio',
        bytesTotal: 2048,
        sourceUrl: 'https://cdn.example/media/902.png',
        fileExt: 'png',
      });
      expect(manifest.data.items[4]).toMatchObject({ kind: 'text', bytesTotal: expectedBytes });
    }
  );

  it('shares one media fallback across concurrent media rows after a settled text-only lookup', async () => {
    const details = makeMixedDetails(903);
    vi.mocked(searchAllResources).mockImplementation(async (params) => {
      if (params.resourceCollectionCode === 'UWTranslationNotes') {
        return searchEnumeration([makeSearchHit(903, 'Text')]);
      }
      if (params.resourceType === 'Images') {
        return searchEnumeration([
          makeSearchHit(903, 'Image'),
          makeSearchHit(903, 'Audio'),
          makeSearchHit(903, 'Image'),
        ]);
      }
      return searchEnumeration([]);
    });
    vi.mocked(getResource)
      .mockResolvedValueOnce(ok(details))
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        return ok(details);
      });

    const manifest = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });

    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    expect(getResource).toHaveBeenCalledTimes(2);
    expect(manifest.data.items).toHaveLength(4);
    expect(manifest.data.items.slice(1).every((item) => item.bytesTotal === 2048)).toBe(true);
  });

  it.each([
    ['text-then-media', ['Text', 'Image'] as const],
    ['media-then-text', ['Image', 'Text'] as const],
  ])(
    'shares one in-flight detail fetch for concurrent same-config mixed rows (%s)',
    async (_label, order) => {
      const details = makeMixedDetails(904);
      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceCollectionCode === 'UWTranslationNotes') {
          return searchEnumeration([makeSearchHit(904, order[0]), makeSearchHit(904, order[1])]);
        }
        return searchEnumeration([]);
      });
      vi.mocked(getResource).mockImplementation(async () => {
        await Promise.resolve();
        return ok(details);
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

      expect(getResource).toHaveBeenCalledTimes(1);
      expect(manifest.data.items).toHaveLength(2);
      const textItem = manifest.data.items.find((item) => item.kind === 'text');
      const imageItem = manifest.data.items.find((item) => item.kind === 'image');
      expect(textItem?.serializedContent).toBe(JSON.stringify(details.content));
      expect(imageItem?.sourceUrl).toBe('https://cdn.example/media/904.png');
      expect(imageItem?.bytesTotal).toBe(2048);
    }
  );

  it.each([
    ['media-then-text', ['Image', 'Text'] as const],
    ['text-then-media', ['Text', 'Image'] as const],
  ])(
    'does not issue extra failed upstream lookups on concurrent mixed-type failure (%s)',
    async (_label, order) => {
      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceCollectionCode === 'UWTranslationNotes') {
          return searchEnumeration([
            makeSearchHit(905, order[0]),
            makeSearchHit(905, order[1]),
            makeSearchHit(905, order[0]),
          ]);
        }
        return searchEnumeration([]);
      });
      vi.mocked(getResource).mockImplementation(async () => {
        await Promise.resolve();
        return err(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      });

      const manifest = await getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent: false,
      });

      expect(manifest.ok).toBe(false);
      if (manifest.ok) return;
      expect(manifest.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(getResource).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['media-then-text', ['Image', 'Text'] as const],
    ['text-then-media', ['Text', 'Image'] as const],
  ])(
    'reuses settled upstream failure without extra lookup when opposite kind starts after failure settles (%s)',
    async (_label, order) => {
      // Fill HYDRATE_CONCURRENCY (5) slots: slot 0 fails on id 906, slot 1 succeeds fast on id 907
      // and grabs slot 5 (the opposite kind for id 906) in the same turn.
      let resolve906!: (value: ReturnType<typeof err>) => void;
      let resolve907!: (value: ReturnType<typeof ok<AquiferResourceDetails>>) => void;

      const pending906 = new Promise<ReturnType<typeof err>>((resolve) => {
        resolve906 = resolve;
      });
      const pending907 = new Promise<ReturnType<typeof ok<AquiferResourceDetails>>>((resolve) => {
        resolve907 = resolve;
      });

      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceCollectionCode === 'UWTranslationNotes') {
          return searchEnumeration([
            makeSearchHit(906, order[0]),
            makeSearchHit(907, 'Text'),
            makeSearchHit(908, 'Text'),
            makeSearchHit(909, 'Text'),
            makeSearchHit(910, 'Text'),
            makeSearchHit(906, order[1]),
          ]);
        }
        return searchEnumeration([]);
      });

      const callsById = new Map<number, number>();
      vi.mocked(getResource).mockImplementation(async (id) => {
        callsById.set(id, (callsById.get(id) ?? 0) + 1);
        if (id === 906) return pending906;
        if (id === 907) return pending907;
        return ok(makeMixedDetails(id));
      });

      const manifestPromise = getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent: false,
      });

      // Settle 906 failure first, then immediately settle 907 in the same turn.
      resolve906(err(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE));
      resolve907(ok(makeMixedDetails(907)));

      const manifest = await manifestPromise;

      expect(manifest.ok).toBe(false);
      if (manifest.ok) return;
      expect(manifest.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(callsById.get(906)).toBe(1);
    }
  );

  it.each([['media-then-text', false, true] as const, ['text-then-media', true, false] as const])(
    'reuses settled upstream failure in createManifestResourceFetcher without extra lookup (%s)',
    async (_label, firstNeedsText, secondNeedsText) => {
      const fetchDetails = vi.fn(async () => err(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE));
      const fetchSummary = createManifestResourceFetcher(fetchDetails, false);

      const first = await fetchSummary(999, firstNeedsText);
      const second = await fetchSummary(999, secondNeedsText);

      expect(first.ok).toBe(false);
      expect(second.ok).toBe(false);
      if (!first.ok && !second.ok) {
        expect(first.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
        expect(second.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      }
      expect(fetchDetails).toHaveBeenCalledTimes(1);
    }
  );
});
